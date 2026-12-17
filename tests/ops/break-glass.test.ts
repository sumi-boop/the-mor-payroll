import { describe, expect, it, beforeEach, afterAll } from "vitest";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalRequest, confirmationFor, guardExecution, hmacHex, newRequest, validatePayload, type RequestFile } from "../../scripts/lib/break-glass";
import { resetDb, testPrisma as admin, batchPrisma, disconnectAll } from "../testDb";
import { seedDemo, type Demo } from "@/lib/talmo/demoData";
import { enrollTwoFactor } from "../talmo/twoFactorFixture";
import { clearApprovers, execute, makeApprover, mkRequest, registerApprover, sign } from "./breakGlassFixture";

const A = makeApprover("approver-a");
const B = makeApprover("approver-b");
const base = { companyId: "company-aaaa-1", targetUserId: "user-bbbb-0001", action: "reset_two_factor" as const, reason: "認証アプリの端末を紛失。本人確認は社内電話で実施", ticket: "INC-1001", operator: "ops-1" };
const flags = (req: RequestFile, over: Record<string, unknown> = {}) => ({
  execute: true, allowProduction: true, targetUser: req.payload.targetUserId, reason: req.payload.reason, ticket: req.payload.ticket, confirm: confirmationFor(req.payload.targetUserId), operator: "ops-1", ...over,
});

describe("break-glass の依頼・署名・実行条件(純粋関数)", () => {
  it("canonical request は全項目(法人・対象・操作・理由・チケット・実行者・nonce・期限)を含み、HMACは項目の改変で変わる", () => {
    const r = newRequest(base);
    const c = canonicalRequest(r.payload);
    for (const v of [base.companyId, base.targetUserId, base.action, base.reason, base.ticket, base.operator, r.payload.nonce, r.payload.expiresAt]) expect(c).toContain(v);
    const h = hmacHex(A.secretHex, r.payload);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    for (const patch of [{ targetUserId: "user-cccc-0002" }, { reason: "別の理由に差し替えた十分に長い文章" }, { ticket: "INC-9999" }, { action: "revoke_sessions" as const }, { operator: "ops-2" }, { companyId: "company-other" }, { nonce: "0".repeat(32) }, { expiresAt: "2099-01-01T00:00:00.000Z" }]) {
      expect(hmacHex(A.secretHex, { ...r.payload, ...patch }), JSON.stringify(patch)).not.toBe(h);
    }
    // Node標準のHMACと一致
    expect(h).toBe(createHmac("sha256", Buffer.from(A.secretHex, "hex")).update(c, "utf8").digest("hex"));
  });
  it("不正な依頼(短い理由・チケット無し・実行者の形式・過去/長すぎる期限)は拒否", () => {
    expect(() => newRequest({ ...base, reason: "短い" })).toThrow();
    expect(() => newRequest({ ...base, ticket: "" })).toThrow();
    expect(() => newRequest({ ...base, operator: "bad name!" })).toThrow();
    expect(validatePayload(newRequest(base, new Date("2020-01-01T00:00:00Z")).payload).length).toBeGreaterThan(0);
    const long = newRequest(base);
    long.payload.expiresAt = new Date(Date.now() + 3 * 86400_000).toISOString();
    expect(validatePayload(long.payload).length).toBeGreaterThan(0);
  });
  it("実行の条件: 実行者・対象ID・理由・チケット・確認文字列・本番フラグ・承認2名が必要。dry-run が既定", () => {
    const r = sign(newRequest(base), A, B);
    expect(guardExecution({ req: r, flags: flags(r), production: true })).toMatchObject({ ok: true, dryRun: false });
    expect(guardExecution({ req: r, flags: flags(r, { execute: false, confirm: undefined, allowProduction: false }), production: true })).toMatchObject({ ok: true, dryRun: true });
    for (const over of [{ targetUser: undefined }, { targetUser: "user-other-0009" }, { reason: undefined }, { reason: "違う理由の十分に長い文章です" }, { ticket: "INC-1" }, { ticket: undefined }, { confirm: "yes" }, { confirm: undefined }, { allowProduction: false }, { operator: undefined }, { operator: "ops-2" }]) {
      expect(guardExecution({ req: r, flags: flags(r, over), production: true }).ok, JSON.stringify(over)).toBe(false);
    }
    expect(guardExecution({ req: r, flags: flags(r, { allowProduction: false }), production: false }).ok).toBe(true);
    // 承認が1名、または同じ承認者の二重署名は不足
    expect(guardExecution({ req: sign(newRequest(base), A), flags: flags(r), production: false }).ok).toBe(false);
    expect(guardExecution({ req: sign(newRequest(base), A, A), flags: flags(r), production: false }).ok).toBe(false);
  });
});

describe("break-glass(DBが承認を検証する)", () => {
  let d: Demo;
  beforeEach(async () => {
    await resetDb();
    await clearApprovers();
    d = await seedDemo(admin);
  });
  afterAll(async () => {
    await clearApprovers();
    await disconnectAll();
  });
  const reqFor = (over: Record<string, unknown> = {}) => mkRequest({ companyId: d.companyA.id, targetUserId: d.users.payA.id, ...over });
  const has2fa = async (id: string) => (await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${id}`).length === 1;

  it("SQLのHMACはNodeの実装と一致する(標準ベクタ含む)", async () => {
    const r = reqFor();
    const rows = await admin.$queryRaw<{ h: string }[]>`SELECT encode(app_private.hmac_sha256(decode(${A.secretHex}, 'hex'), convert_to(${canonicalRequest(r.payload)}, 'UTF8')), 'hex') AS h`;
    expect(rows[0].h).toBe(hmacHex(A.secretHex, r.payload));
    const v = await admin.$queryRaw<{ h: string }[]>`SELECT encode(app_private.hmac_sha256(decode('4a656665', 'hex'), convert_to('what do ya want for nothing?', 'UTF8')), 'hex') AS h`;
    expect(v[0].h).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });

  it("承認者が未登録・1名のみのときは fail closed(正しい署名でも実行できない)", async () => {
    const u = d.users.payA;
    await enrollTwoFactor(u.id);
    const r = sign(reqFor(), A, B);
    await expect(execute(r)).rejects.toThrow(/approver/i);
    await registerApprover(A);
    await expect(execute(r)).rejects.toThrow(/approver/i);
    expect(await has2fa(u.id)).toBe(true);
    expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(0);
  });

  it("登録済みの2名が署名すると実行でき、2FA解除・sessionVersion/twoFactorVersion増加・証跡と監査が残る", async () => {
    const u = d.users.payA;
    await enrollTwoFactor(u.id);
    await registerApprover(A);
    await registerApprover(B);
    const before = await admin.user.findUniqueOrThrow({ where: { id: u.id } });
    await execute(sign(reqFor(), A, B));
    const after = await admin.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.twoFactorVersion).toBe(before.twoFactorVersion + 1);
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await has2fa(u.id)).toBe(false);
    const ev = await admin.$queryRaw<{ operator: string; fa: string; fb: string }[]>`SELECT operator, "approverAFingerprint" AS fa, "approverBFingerprint" AS fb FROM break_glass_events`;
    expect(ev).toHaveLength(1);
    expect(new Set([ev[0].fa, ev[0].fb])).toEqual(new Set([A.fingerprint, B.fingerprint]));
    expect(await admin.auditLog.count({ where: { action: "break_glass_reset_two_factor", companyId: u.companyId } })).toBe(1);
  });

  it("revoke_sessions は2FAを残したままセッションだけ失効する", async () => {
    const u = d.users.payA;
    await enrollTwoFactor(u.id);
    await registerApprover(A);
    await registerApprover(B);
    const before = await admin.user.findUniqueOrThrow({ where: { id: u.id } });
    await execute(sign(reqFor({ action: "revoke_sessions" }), A, B));
    const after = await admin.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await has2fa(u.id)).toBe(true);
  });

  describe("拒否条件(全て何も変更しない)", () => {
    const setup = async () => {
      const u = d.users.payA;
      await enrollTwoFactor(u.id);
      await registerApprover(A);
      await registerApprover(B);
      return u;
    };
    const untouched = async (id: string) => {
      expect(await has2fa(id)).toBe(true);
      expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(0);
      expect((await admin.user.findUniqueOrThrow({ where: { id } })).twoFactorVersion).toBe(0);
    };
    it("同一承認者の二重署名", async () => {
      const u = await setup();
      await expect(execute(sign(reqFor(), A, A))).rejects.toThrow();
      await untouched(u.id);
    });
    it("未登録の承認者(秘密を知っていても登録が無ければ不可)", async () => {
      const u = await setup();
      const C = makeApprover("approver-c");
      await expect(execute(sign(reqFor(), A, C))).rejects.toThrow();
      await untouched(u.id);
    });
    it("無効化された承認者", async () => {
      const u = await setup();
      await admin.$executeRaw`UPDATE app_private.break_glass_approver SET active = false WHERE id = ${B.id}`;
      await expect(execute(sign(reqFor(), A, B))).rejects.toThrow();
      await untouched(u.id);
    });
    it("署名不正(別の秘密・ランダム・空)", async () => {
      const u = await setup();
      const r = reqFor();
      const wrong = makeApprover(B.id); // 同じIDだが秘密が違う
      await expect(execute(sign(r, A, wrong))).rejects.toThrow();
      await expect(execute({ ...r, approvals: [{ approverId: A.id, signature: "0".repeat(64) }, { approverId: B.id, signature: "f".repeat(64) }] })).rejects.toThrow();
      await expect(execute({ ...r, approvals: [] })).rejects.toThrow();
      await untouched(u.id);
    });
    it("承認後に対象・操作・理由・チケット・実行者・nonce・期限を書き換えると署名が合わない", async () => {
      const u = await setup();
      const r = sign(reqFor(), A, B);
      for (const patch of [{ targetUserId: d.users.payB?.id ?? d.users.uEmp1.id }, { action: "revoke_sessions" as const }, { reason: "別の理由に差し替えた十分に長い文章" }, { ticket: "INC-9999" }, { operator: "ops-2" }, { nonce: "0".repeat(32) }, { expiresAt: new Date(Date.now() + 7200_000).toISOString() }]) {
        await expect(execute({ ...r, payload: { ...r.payload, ...patch } }), JSON.stringify(patch)).rejects.toThrow();
      }
      await untouched(u.id);
    });
    it("期限切れ・24時間超の期限・過去の依頼(署名が正しくても)", async () => {
      const u = await setup();
      await expect(execute(sign(mkRequest({ companyId: d.companyA.id, targetUserId: u.id }, new Date(Date.now() - 7200_000), 60), A, B))).rejects.toThrow();
      const far = reqFor();
      far.payload.expiresAt = new Date(Date.now() + 3 * 86400_000).toISOString();
      await expect(execute(sign(far, A, B))).rejects.toThrow();
      await untouched(u.id);
    });
    it("別法人の対象・存在しない対象", async () => {
      const u = await setup();
      await expect(execute(sign(mkRequest({ companyId: d.companyB.id, targetUserId: u.id }), A, B))).rejects.toThrow();
      await expect(execute(sign(mkRequest({ companyId: d.companyA.id, targetUserId: "no-such-user-0001" }), A, B))).rejects.toThrow();
      await untouched(u.id);
    });
    it("同じ依頼(nonce)の再実行(リプレイ)", async () => {
      const u = d.users.payA;
      await enrollTwoFactor(u.id);
      await registerApprover(A);
      await registerApprover(B);
      const r = sign(reqFor(), A, B);
      await execute(r);
      await enrollTwoFactor(u.id);
      await expect(execute(r)).rejects.toThrow();
      expect(await has2fa(u.id)).toBe(true);
      expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(1);
    });
  });

  it("talmo_batch は承認者の秘密表を読めず・書けず・変更関数を直接呼べず、同じ承認者を自分で作れない", async () => {
    const u = d.users.payA;
    await enrollTwoFactor(u.id);
    await registerApprover(A);
    await registerApprover(B);
    const sql = [
      `SELECT secret FROM app_private.break_glass_approver`,
      `SELECT id FROM app_private.break_glass_approver`,
      `INSERT INTO app_private.break_glass_approver (id, secret, fingerprint) VALUES ('evil-one', '\\x${"11".repeat(32)}', '${"1".repeat(64)}')`,
      `UPDATE app_private.break_glass_approver SET secret = '\\x${"22".repeat(32)}'`,
      `DELETE FROM app_private.break_glass_approver`,
      `SELECT app_private.hmac_sha256('\\x00'::bytea, '\\x00'::bytea)`,
      `SELECT app_private.break_glass_mutate('${d.companyA.id}','${u.id}','reset_two_factor','long enough reason','INC-1','ops-1','${"a".repeat(32)}','${"a".repeat(64)}','${"b".repeat(64)}', now())`,
    ];
    for (const s of sql) await expect(batchPrisma.$executeRawUnsafe(s), s).rejects.toThrow(/permission denied/);
    expect(await has2fa(u.id)).toBe(true);
    // 承認者の追加は管理ロールだけ。2名分の自作で偽造できない(登録がなければ fail closed)
    const evil1 = makeApprover("evil-one");
    const evil2 = makeApprover("evil-two");
    await clearApprovers();
    await expect(execute(sign(reqFor(), evil1, evil2))).rejects.toThrow();
    expect(await has2fa(u.id)).toBe(true);
  });

  it("証跡は追記専用(更新・削除できない)", async () => {
    await registerApprover(A);
    await registerApprover(B);
    await execute(sign(reqFor(), A, B));
    await expect(admin.$executeRaw`UPDATE break_glass_events SET reason = 'tampered reason value'`).rejects.toThrow();
    await expect(admin.$executeRaw`DELETE FROM break_glass_events`).rejects.toThrow();
  });
});

describe("break-glass CLI(実DB)", () => {
  let d: Demo;
  let dir: string;
  beforeEach(async () => {
    await resetDb();
    await clearApprovers();
    d = await seedDemo(admin);
    dir = mkdtempSync(path.join(tmpdir(), "talmo-bg-"));
  });
  afterAll(async () => {
    await clearApprovers();
    await disconnectAll();
  });
  const cli = (a: string[], env: Record<string, string> = {}) =>
    spawnSync("npx", ["tsx", "scripts/talmo-break-glass.ts", ...a], { encoding: "utf8", env: { ...process.env, ...env } });
  const adminEnv = () => ({ DATABASE_URL: process.env.TALMO_TEST_ADMIN_URL! });

  it("keygen → register-approver(管理ロール) → request → sign×2 → dry-run/--verify-db → execute。秘密・接続情報は出力されない", async () => {
    const u = d.users.payA;
    await enrollTwoFactor(u.id);
    const secrets: string[] = [];
    for (const id of ["approver-a", "approver-b"]) {
      const kg = cli(["keygen", "--out-dir", dir, "--approver-id", id]);
      expect(kg.status, kg.stderr).toBe(0);
      const f = path.join(dir, `${id}.break-glass.secret`);
      expect(statSync(f).mode & 0o077).toBe(0);
      const secret = readFileSync(f, "utf8").trim();
      secrets.push(secret);
      expect(kg.stdout).not.toContain(secret);
    }
    const reqFile = path.join(dir, "req.json");
    const rq = cli(["request", "--company-id", u.companyId, "--target-user", u.id, "--action", "reset_two_factor", "--reason", base.reason, "--ticket", "INC-1001", "--operator", "ops-1", "--out", reqFile]);
    expect(rq.status, rq.stderr).toBe(0);
    const exec = (extra: string[], env: Record<string, string> = {}) =>
      cli(["execute", "--request", reqFile, "--operator", "ops-1", "--target-user", u.id, "--reason", base.reason, "--ticket", "INC-1001", ...extra], { TALMO_BATCH_DATABASE_URL: process.env.TALMO_TEST_BATCH_URL!, ...env });
    const sg = (id: string) => cli(["sign", "--request", reqFile, "--approver-id", id, "--secret-file", path.join(dir, `${id}.break-glass.secret`)]);

    expect(exec([]).status).toBe(2); // 署名なし
    expect(sg("approver-a").status).toBe(0);
    expect(exec([]).status).toBe(2); // 1名だけ
    expect(sg("approver-b").status).toBe(0);

    // 承認者が未登録: DB検証で拒否(fail closed)
    const noReg = exec(["--verify-db"]);
    expect(noReg.status).toBe(1);
    expect(noReg.stderr).toContain("DBが実行を拒否しました");
    const noRegExec = exec(["--execute", "--confirm", `BREAK-GLASS ${u.id}`, "--allow-production"], { NODE_ENV: "production" });
    expect(noRegExec.status).toBe(1);
    expect(await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${u.id}`).toHaveLength(1);

    // 管理ロールで登録(dry-runは何も登録しない。talmo_batch では不可)
    const regArgs = (id: string) => ["register-approver", "--approver-id", id, "--secret-file", path.join(dir, `${id}.break-glass.secret`)];
    expect(cli(regArgs("approver-a"), adminEnv()).stdout).toContain("dry-run");
    expect(await admin.$queryRaw`SELECT 1 FROM app_private.break_glass_approver`).toHaveLength(0);
    const asBatch = cli([...regArgs("approver-a"), "--execute"], { DATABASE_URL: process.env.TALMO_TEST_BATCH_URL! });
    expect(asBatch.status).toBe(1);
    expect(asBatch.stderr).toContain("DB管理ロール");
    for (const id of ["approver-a", "approver-b"]) {
      const r = cli([...regArgs(id), "--execute"], adminEnv());
      expect(r.status, r.stderr).toBe(0);
    }
    const ls = cli(["list-approvers"], adminEnv());
    expect(ls.status, ls.stderr).toBe(0);
    expect(ls.stdout).toContain("有効な承認者: 2名");
    for (const s of secrets) expect(ls.stdout).not.toContain(s);

    // dry-run: DBに接続しない / --verify-db: DBが検証して巻き戻す
    const dry = exec([]);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("何も変更していません");
    const ver = exec(["--verify-db"]);
    expect(ver.status, ver.stderr).toBe(0);
    expect(ver.stdout).toContain("DBが承認を検証しました");
    expect(await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${u.id}`).toHaveLength(1);
    expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(0);
    // 確認文字列が無い・誤り・本番フラグなし → 拒否
    expect(exec(["--execute"]).status).toBe(2);
    expect(exec(["--execute", "--confirm", "BREAK-GLASS wrong"]).status).toBe(2);
    const prodNo = exec(["--execute", "--confirm", `BREAK-GLASS ${u.id}`], { NODE_ENV: "production" });
    expect(prodNo.status).toBe(2);
    expect(prodNo.stderr).toContain("--allow-production");
    expect(await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${u.id}`).toHaveLength(1);
    // 実行
    const done = exec(["--execute", "--confirm", `BREAK-GLASS ${u.id}`, "--allow-production"], { NODE_ENV: "production" });
    expect(done.status, done.stderr).toBe(0);
    expect(await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${u.id}`).toHaveLength(0);
    expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(1);
    expect(await admin.auditLog.count({ where: { action: "break_glass_reset_two_factor", companyId: u.companyId } })).toBe(1);
    // 再実行(リプレイ)は拒否
    const again = exec(["--execute", "--confirm", `BREAK-GLASS ${u.id}`, "--allow-production"], { NODE_ENV: "production" });
    expect(again.status).toBe(1);
    expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(1);
    // 出力に秘密・署名・接続情報が出ない
    const text = [done, again, ver, dry, ls].map((x) => x.stdout + x.stderr).join("\n");
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).not.toContain(process.env.TALMO_TEST_BATCH_URL!);
    expect(readdirSync(dir).sort()).toEqual(["approver-a.break-glass.secret", "approver-b.break-glass.secret", "req.json"]);
  }, 180_000);

  it("管理用ロール(postgres等)のURLでは実行できない(talmo_batch のみ)", async () => {
    const u = d.users.payA;
    const reqFile = path.join(dir, "req.json");
    writeFileSync(reqFile, JSON.stringify(sign(mkRequest({ companyId: u.companyId, targetUserId: u.id }), A, B)));
    const out = cli(["execute", "--request", reqFile, "--operator", "ops-1", "--target-user", u.id, "--reason", base.reason, "--ticket", "INC-1234", "--execute", "--confirm", `BREAK-GLASS ${u.id}`], { TALMO_BATCH_DATABASE_URL: process.env.TALMO_TEST_ADMIN_URL! });
    expect(out.status).not.toBe(0);
  }, 60_000);
});
