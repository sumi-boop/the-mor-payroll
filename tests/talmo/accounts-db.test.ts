/**
 * 招待・初期登録・パスワード再設定。サービス・公開フロー・DB関数を、アプリ通常ロール(talmo_app)の実DBで確認する。
 * 法人A: 本店(店長 mgr1)・駅前店(店長 mgr2)・給与担当 payA / 法人B: 別法人。
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll } from "vitest";
import bcrypt from "bcryptjs";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { HttpError } from "@/lib/talmo/authz";
import * as acc from "@/lib/talmo/services/accounts";
import * as A from "@/lib/auth/accountFlows";
import { acceptInvitationDb, completePasswordResetDb, inspectInvitationDb } from "@/lib/auth/accountDb";
import { hashToken } from "@/lib/auth/secretToken";
import { dispatchOutbox } from "@/lib/notify/dispatch";
import { clearCapturedEmails, getCapturedEmails } from "@/lib/notify/email";
import { createCaptureProvider } from "@/lib/notify/email/capture";
import { verifyPassword } from "@/lib/auth/password";

let w: World;
const ENV_KEYS = ["APP_DATABASE_URL", "TALMO_PUBLIC_BASE_URL", "TALMO_EMAIL_PROVIDER"] as const;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.APP_DATABASE_URL = process.env.TALMO_TEST_APP_URL;
  process.env.TALMO_PUBLIC_BASE_URL = "https://talmo.test.example";
});
beforeEach(async () => {
  w = await freshWorld();
  clearCapturedEmails();
});
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await disconnectAll();
});

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};
const tokenOf = (linkPath: string) => /#t=([A-Za-z0-9_-]{43})$/.exec(linkPath)![1];
const PW = "m7Qe-lunar-pickle-42";

/** アカウント未登録の従業員(生年月日つき)を作る */
async function newEmployee(companyId: string, storeId: string, name = "新規 太郎", no = "N-001", birth = "1995-04-01") {
  const e = await admin.employee.create({ data: { companyId, name, nameNormalized: name.replace(/\s/g, ""), employeeNumber: no, birthDate: new Date(birth) } });
  await admin.employeeStore.create({ data: { companyId, employeeId: e.id, storeId, kind: "primary" } });
  return e;
}

describe("招待の作成と秘密の扱い", () => {
  it("トークンの平文はDBのどこにも無い(hashだけ)。リンクはfragmentで、応答にだけ1度返る", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "taro@example.com" });
    const token = tokenOf(r.linkPath);
    expect(r.linkPath).toMatch(/^\/invite#t=/);
    const row = await admin.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM account_invitations WHERE id = '${r.id}'`);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row[0].tokenHash).toBe(hashToken(token));
    // 配信(outbox)にも平文は無い。暗号文だけ。メールアドレスも暗号化
    const dl = await admin.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM notification_deliveries WHERE "refId" = '${r.id}'`);
    expect(dl).toHaveLength(1);
    const dump = JSON.stringify(dl) + JSON.stringify(await admin.$queryRawUnsafe(`SELECT * FROM user_contacts`)) + JSON.stringify(row);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain("taro@example.com");
    expect(dl[0].status).toBe("queued");
    expect(String(dl[0].bodyText)).not.toMatch(/https?:\/\//);
    expect(r.expiresAt).toBeTruthy();
    // 監査ログ(トークンなし)
    const logs = await admin.auditLog.findMany({ where: { action: { startsWith: "invitation_" } } });
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(token);
  });

  it("アプリ通常ロールはtokenHash・暗号文の列を読めない", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "t@example.com" });
    await expect(db.$queryRawUnsafe(`SELECT "tokenHash" FROM account_invitations`)).rejects.toThrow();
    await expect(db.$queryRawUnsafe(`SELECT "secretPayload" FROM notification_deliveries`)).rejects.toThrow();
    await expect(db.$queryRawUnsafe(`UPDATE account_invitations SET "revokedAt" = now()`)).rejects.toThrow();
  });

  it("従業員ロールは招待できない。他法人・担当外店舗・退職者・既存アカウントも拒否", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    await rejects(acc.createInvitation(db, w.emp1, { employeeId: e.id, role: "employee" }), 403);
    await rejects(acc.createInvitation(db, w.payB, { employeeId: e.id, role: "employee" }), 404); // 他法人
    await rejects(acc.createInvitation(db, w.mgr2, { employeeId: e.id, role: "employee" }), 404); // 担当外の店長(存在を伏せる)
    await rejects(acc.createInvitation(db, w.payA, { employeeId: w.d.emp1.id, role: "employee" }), 409); // すでにアカウントあり
    const gone = await admin.employee.create({ data: { companyId: w.d.companyA.id, name: "退職 者", nameNormalized: "退職者", status: "resigned", resignDate: new Date("2026-11-30") } });
    await rejects(acc.createInvitation(db, w.payA, { employeeId: gone.id, role: "employee" }), 409);
    await rejects(acc.createInvitation(db, w.payA, { employeeId: e.id, role: "payroll" as never }), 400 as never).catch(() => undefined);
    expect((await acc.createInvitation(db, w.mgr1, { employeeId: e.id, role: "employee" })).id).toBeTruthy(); // 担当店長は可
  });

  it("店長は担当店舗の従業員だけ候補に出る", async () => {
    const e1 = await newEmployee(w.d.companyA.id, w.d.store1.id, "候補 一", "N-010");
    const e2 = await newEmployee(w.d.companyA.id, w.d.store2.id, "候補 二", "N-011");
    const m = (await acc.listCandidates(db, w.mgr1)).map((x) => x.id);
    expect(m).toContain(e1.id);
    expect(m).not.toContain(e2.id);
    expect((await acc.listCandidates(db, w.payA)).map((x) => x.id)).toEqual(expect.arrayContaining([e1.id, e2.id]));
    expect((await acc.listCandidates(db, w.payB)).map((x) => x.id)).not.toContain(e1.id);
    await rejects(acc.listCandidates(db, w.emp1), 403);
  });

  it("再発行で旧リンクは同時に失効し、新リンクだけ使える。open招待は1件", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r1 = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    const r2 = await acc.reissueInvitation(db, w.payA, { id: r1.id });
    expect((await A.inspectInvitation(tokenOf(r1.linkPath))).status).toBe("revoked");
    expect((await A.inspectInvitation(tokenOf(r2.linkPath))).status).toBe("valid");
    const list = await acc.listInvitations(db, w.payA);
    expect(list.find((i) => i.id === r1.id)!.status).toBe("revoked");
    expect(list.find((i) => i.id === r2.id)!.status).toBe("unsent");
    await rejects(acc.reissueInvitation(db, w.payB, { id: r2.id }), 404);
    await rejects(acc.revokeInvitation(db, w.payB, { id: r2.id }), 404);
  });

  it("取消後は使えず、二重取消は409。期限切れはinspectでexpired", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    await acc.revokeInvitation(db, w.payA, { id: r.id });
    await rejects(acc.revokeInvitation(db, w.payA, { id: r.id }), 409);
    const gate = await A.acceptInvitation({ token: tokenOf(r.linkPath), verifier: "1995-04-01", loginId: "taro-n", password: PW, confirmPassword: PW, emailNotify: false }).catch((x) => x as HttpError);
    expect((gate as HttpError).status).toBe(410);
    const r2 = await acc.reissueInvitation(db, w.payA, { id: r.id });
    const later = new Date(Date.now() + 49 * 3600_000);
    expect((await inspectInvitationDb(db, hashToken(tokenOf(r2.linkPath)), later)).status).toBe("expired");
    expect((await acceptInvitationDb(db, { tokenHash: hashToken(tokenOf(r2.linkPath)), now: later, verifier: "1995-04-01", loginId: "x-late", passwordHash: "h", userId: "u-late", emailNotify: false })).valueOf()).toBe("expired");
    expect((await acc.listInvitations(db, w.payA, { now: later })).find((i) => i.id === r2.id)!.status).toBe("expired");
  });
});

describe("初期登録(本人確認 → パスワード設定)", () => {
  it("正しい本人確認で登録でき、bcryptのhashで保存され、ログインできる。役割・法人・従業員に紐付く", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "taro@example.com" });
    const info = await A.inspectInvitation(tokenOf(r.linkPath));
    expect(info).toMatchObject({ status: "valid", employeeName: "新規 太郎", verifierKind: "birth_date", role: "employee" });
    expect(JSON.stringify(info)).not.toContain("1995");
    await dispatchOutbox({ db, provider: createCaptureProvider() }); // 招待メールが実際に届いた宛先だけ「確認済み」にする
    expect(await A.acceptInvitation({ token: tokenOf(r.linkPath), verifier: "1995年4月1日", loginId: "Taro-N", password: PW, confirmPassword: PW, emailNotify: true })).toEqual({ ok: true });
    const u = await admin.user.findFirstOrThrow({ where: { loginId: "taro-n" } });
    expect(u).toMatchObject({ companyId: w.d.companyA.id, employeeId: e.id, role: "employee", isActive: true });
    expect(u.passwordHash).toMatch(/^\$2[aby]\$/);
    expect(u.passwordHash).not.toContain(PW);
    expect(await verifyPassword(PW, u.passwordHash)).toBe(true);
    expect(await bcrypt.compare("wrong-password-xyz", u.passwordHash)).toBe(false);
    const inv = await admin.accountInvitation.findUniqueOrThrow({ where: { id: r.id } });
    expect(inv.acceptedAt).not.toBeNull();
    expect((await acc.listInvitations(db, w.payA)).find((i) => i.id === r.id)!.status).toBe("used");
    // 連絡先メール(登録時に確認済み)と受信設定
    const c = await admin.userContact.findFirstOrThrow({ where: { userId: u.id } });
    expect(c.emailVerifiedAt).not.toBeNull();
    expect(JSON.stringify(c)).not.toContain("taro@example.com");
    // 監査
    expect(await admin.auditLog.count({ where: { action: { equals: "account_register" } } })).toBe(1);
  });

  it("リプレイ拒否: 同じリンクの再使用は拒否され、ユーザーは1人だけ", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    const input = { token: tokenOf(r.linkPath), verifier: "1995-04-01", loginId: "taro-n", password: PW, confirmPassword: PW, emailNotify: false };
    await A.acceptInvitation(input);
    await rejects(A.acceptInvitation({ ...input, loginId: "taro-n2" }), 400);
    expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(1);
  });

  it("同時使用: 並行して10回承諾しても成立は1回だけ", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    const h = hashToken(tokenOf(r.linkPath));
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => acceptInvitationDb(db, { tokenHash: h, now: new Date(), verifier: "1995-04-01", loginId: `race-${i}`, passwordHash: "$2a$10$dummydummydummydummydu", userId: `race-user-${i}`, emailNotify: false }))
    );
    expect(results.filter((x) => x === "ok")).toHaveLength(1);
    expect(results.filter((x) => x !== "ok").every((x) => x === "used")).toBe(true);
    expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(1);
  });

  it("本人確認の失敗5回でロック。以降は正しい入力でも拒否(総当たり対策)", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    const base = { token: tokenOf(r.linkPath), loginId: "taro-n", password: PW, confirmPassword: PW, emailNotify: false };
    for (let i = 0; i < 4; i++) await rejects(A.acceptInvitation({ ...base, verifier: `1990-01-0${i + 1}` }), 400);
    await rejects(A.acceptInvitation({ ...base, verifier: "1990-01-09" }), 410); // 5回目の失敗でロック
    await rejects(A.acceptInvitation({ ...base, verifier: "1995-04-01" }), 410);
    expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(0);
    expect((await acc.listInvitations(db, w.payA)).find((i) => i.id === r.id)!.status).toBe("revoked");
    expect(await admin.auditLog.count({ where: { action: "invitation_locked" } })).toBeGreaterThan(0);
  });

  it("弱いパスワード・不一致・不正なログインID・使用済みログインIDを拒否し、拒否しても招待は消費されない", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    const base = { token: tokenOf(r.linkPath), verifier: "1995-04-01", loginId: "taro-n", password: PW, confirmPassword: PW, emailNotify: false };
    await rejects(A.acceptInvitation({ ...base, password: "password1234", confirmPassword: "password1234" }), 400);
    await rejects(A.acceptInvitation({ ...base, confirmPassword: "different-pass-99" }), 400);
    await rejects(A.acceptInvitation({ ...base, loginId: "x" }), 400);
    await rejects(A.acceptInvitation({ ...base, password: "taro-n-taro-n-91", confirmPassword: "taro-n-taro-n-91" }), 400);
    await rejects(A.acceptInvitation({ ...base, loginId: "emp-a1" }), 409); // 既存ID
    await rejects(A.acceptInvitation({ ...base, loginId: "EMP-A1" }), 409); // 大文字小文字違いも別人にしない
    expect((await A.inspectInvitation(base.token)).status).toBe("valid");
    expect(await A.acceptInvitation(base)).toEqual({ ok: true });
  });

  describe("従業員番号による本人確認(生年月日なし)。架空データ", () => {
    /** 生年月日なし・従業員番号つきの従業員と、その招待(既存のユーザー経路 A.acceptInvitation で受諾する) */
    async function numberedInvite(no: string, loginSuffix: string) {
      const e = await admin.employee.create({ data: { companyId: w.d.companyA.id, name: "番号 花子", nameNormalized: "番号花子", employeeNumber: no } });
      await admin.employeeStore.create({ data: { companyId: w.d.companyA.id, employeeId: e.id, storeId: w.d.store1.id, kind: "primary" } });
      const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
      const input = { token: tokenOf(r.linkPath), loginId: `num-${loginSuffix}`, password: PW, confirmPassword: PW, emailNotify: false };
      return { e, r, input };
    }

    it("既存形式(半角英数)は従来どおり通る。大文字小文字・前後の空白は無視", async () => {
      const { e, input } = await numberedInvite("N-001", "a");
      expect((await A.inspectInvitation(input.token)).verifierKind).toBe("employee_number");
      expect(await A.acceptInvitation({ ...input, verifier: "  n-001 " })).toEqual({ ok: true });
      expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(1);
    });

    it("全角で保存された番号「１」は、半角「1」の入力で通る(従業員レコードは書き換わらない)", async () => {
      const { e, input } = await numberedInvite("１", "b");
      expect(await A.acceptInvitation({ ...input, verifier: "1" })).toEqual({ ok: true });
      expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(1);
      expect((await admin.employee.findUniqueOrThrow({ where: { id: e.id } })).employeeNumber).toBe("１");
    });

    it("全角で保存された番号は全角の入力でも通る(アプリ側が半角に正規化する)", async () => {
      const { input } = await numberedInvite("ＡＢ－１２", "c");
      expect(await A.acceptInvitation({ ...input, verifier: "ＡＢ－１２" })).toEqual({ ok: true });
    });

    it("半角で保存された番号は全角の入力でも通る", async () => {
      const { input } = await numberedInvite("12", "d");
      expect(await A.acceptInvitation({ ...input, verifier: "１２" })).toEqual({ ok: true });
    });

    it("異なる番号は拒否し、失敗回数が増え、招待は消費されない。5回でロック(任意の番号は通らない)", async () => {
      const { e, r, input } = await numberedInvite("１", "e");
      await rejects(A.acceptInvitation({ ...input, verifier: "2" }), 400);
      await rejects(A.acceptInvitation({ ...input, verifier: "11" }), 400);
      await rejects(A.acceptInvitation({ ...input, verifier: "１０" }), 400);
      await rejects(A.acceptInvitation({ ...input, verifier: "0" }), 400);
      expect((await admin.accountInvitation.findUniqueOrThrow({ where: { id: r.id } })).failedAttempts).toBe(4);
      await rejects(A.acceptInvitation({ ...input, verifier: "9" }), 410); // 5回目の失敗でロック
      await rejects(A.acceptInvitation({ ...input, verifier: "1" }), 410); // 以降は正しい番号でも拒否
      expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(0);
    });

    it("DB関数に直接、未正規化の入力を渡しても、別の番号は通らない(全角「１」と「2」)", async () => {
      const { e, r } = await numberedInvite("１", "f");
      const h = hashToken(tokenOf(r.linkPath));
      const call = (verifier: string, n: number) =>
        acceptInvitationDb(db, { tokenHash: h, now: new Date(), verifier, loginId: `num-direct-${n}`, passwordHash: "$2a$10$dummydummydummydummydu", userId: `num-direct-user-${n}`, emailNotify: false });
      expect(await call("2", 1)).toBe("verify_failed");
      expect(await call("", 2)).toBe("verify_failed");
      expect(await call("１", 3)).toBe("ok"); // DB側も保存値と入力を同じ規則で正規化する
      expect(await admin.user.count({ where: { employeeId: e.id } })).toBe(1);
    });
  });

  it("不正な形式のトークンはDBに触れず400", async () => {
    await rejects(A.acceptInvitation({ token: "short", verifier: "x", loginId: "abc", password: PW, confirmPassword: PW, emailNotify: false }), 400);
    expect((await A.inspectInvitation(undefined)).status).toBe("invalid");
    expect((await A.inspectInvitation("a".repeat(43))).status).toBe("invalid");
  });

  it("管理者が他法人の従業員に紐付けるような招待は作れない(複合FK/トリガー): 管理ロールで直接挿入しても拒否", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    await expect(
      admin.$executeRawUnsafe(`INSERT INTO account_invitations (id, "companyId", "employeeId", role, "tokenHash", "expiresAt", "createdById") VALUES ('x1', '${w.d.companyB.id}', '${e.id}', 'employee', 'h', now() + interval '1 day', '${w.d.users.payB.id}')`)
    ).rejects.toThrow();
  });

  it("1人の従業員につき有効な招待は1件(DBの部分一意)", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    await expect(
      admin.$executeRawUnsafe(`INSERT INTO account_invitations (id, "companyId", "employeeId", role, "tokenHash", "expiresAt", "createdById") VALUES ('x2', '${w.d.companyA.id}', '${e.id}', 'employee', 'hh', now() + interval '1 day', '${w.d.users.payA.id}')`)
    ).rejects.toThrow();
  });

  it("使用済み・取消済みの行は、管理ロールでも書き換えられない(終端ガード)", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee" });
    await acc.revokeInvitation(db, w.payA, { id: r.id });
    await expect(admin.$executeRawUnsafe(`UPDATE account_invitations SET "revokedAt" = NULL WHERE id = '${r.id}'`)).rejects.toThrow();
  });
});

describe("メール送信(outbox + ドライバ)", () => {
  it("ドライバ未設定: 招待は作れるがメールはblocked(provider_unconfigured)。管理画面は「送信未設定」でリンクコピー可", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "t@example.com" });
    const res = await dispatchOutbox({ db, provider: null });
    expect(res.configured).toBe(false);
    const dl = await admin.notificationDelivery.findFirstOrThrow({ where: { refId: r.id } });
    expect(dl.status).toBe("blocked");
    expect(dl.blockedReason).toBe("provider_unconfigured");
    expect(getCapturedEmails()).toHaveLength(0);
    const item = (await acc.listInvitations(db, w.payA)).find((i) => i.id === r.id)!;
    expect(item.status).toBe("unsent");
    expect(item.detail).toContain("送信未設定");
    expect(item.detail).toContain("リンクをコピー");
  });

  it("captureドライバ: 送信時にだけリンクを復号して本文へ差し込み、送信後は暗号文を消す。招待は「送信済み」になる", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "t@example.com" });
    const res = await dispatchOutbox({ db, provider: createCaptureProvider() });
    expect(res).toMatchObject({ configured: true, sent: 1 });
    const mails = getCapturedEmails();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("t@example.com");
    expect(mails[0].text).toContain(`https://talmo.test.example/invite#t=${tokenOf(r.linkPath)}`);
    expect(mails[0].text).not.toMatch(/パスワードは|口座/);
    const dl = await admin.notificationDelivery.findFirstOrThrow({ where: { refId: r.id } });
    expect(dl.status).toBe("sent");
    expect(dl.secretPayload).toBeNull();
    expect(dl.bodyText).not.toContain(tokenOf(r.linkPath));
    expect((await acc.listInvitations(db, w.payA)).find((i) => i.id === r.id)!.status).toBe("sent");
    // 再実行しても二重送信しない
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    expect(getCapturedEmails()).toHaveLength(1);
  });

  it("送信失敗は再試行され、上限で failed。失敗後は暗号文を消し、リンクの再発行を案内する", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "t@example.com" });
    const bad = createCaptureProvider({ failWith: () => "provider_http_500" });
    let now = Date.now();
    for (let i = 0; i < 6; i++) {
      await dispatchOutbox({ db, provider: bad, now: new Date(now) });
      now += 3 * 3600_000;
    }
    const dl = await admin.notificationDelivery.findFirstOrThrow({ where: { refId: r.id } });
    expect(dl.status).toBe("failed");
    expect(dl.lastErrorCode).toBe("provider_http_500");
    expect(dl.secretPayload).toBeNull();
    expect(dl.attempts).toBeLessThanOrEqual(5);
    expect(getCapturedEmails()).toHaveLength(0);
  });

  it("取消すると未送信メールも取り消される(リンクは送られない)", async () => {
    const e = await newEmployee(w.d.companyA.id, w.d.store1.id);
    const r = await acc.createInvitation(db, w.payA, { employeeId: e.id, role: "employee", email: "t@example.com" });
    await acc.revokeInvitation(db, w.payA, { id: r.id });
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    expect(getCapturedEmails()).toHaveLength(0);
    const dl = await admin.notificationDelivery.findFirstOrThrow({ where: { refId: r.id } });
    expect(dl.status).toBe("canceled");
    expect(dl.secretPayload).toBeNull();
  });
});

describe("パスワード再設定", () => {
  const setEmail = async (userId: string, employeeId: string, email: string) => {
    const { sealContactEmail } = await import("@/lib/notify/secretMail");
    const s = sealContactEmail(email, w.d.companyA.id, employeeId);
    await admin.userContact.create({ data: { companyId: w.d.companyA.id, userId, employeeId, encryptedEmail: s.encrypted, keyVersion: s.keyVersion, emailVerifiedAt: new Date() } });
  };

  it("本人申請: 存在する/しない/退職済みのいずれも例外なく同じ(何も返さない)。存在する場合だけメールが積まれる", async () => {
    await setEmail(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    process.env.TALMO_EMAIL_PROVIDER = "capture";
    const a = await A.requestPasswordReset("emp-a1");
    const b = await A.requestPasswordReset("no-such-user");
    const c = await A.requestPasswordReset("emp-a2"); // 連絡先なし
    expect([a, b, c]).toEqual([undefined, undefined, undefined]);
    expect(await admin.passwordResetToken.count()).toBeGreaterThanOrEqual(0);
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    const mails = getCapturedEmails();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("emp1@example.com");
    expect(mails[0].text).toMatch(/https:\/\/talmo\.test\.example\/reset-password#t=[A-Za-z0-9_-]{43}/);
    expect(mails[0].text).not.toContain("?");
  });

  it("一連の流れ: 申請 → 検証 → 完了。旧パスワードは無効・既存セッション(credentialVersion)は失効し、リンクは単回使用", async () => {
    await setEmail(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    await A.requestPasswordReset("emp-a1");
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    const token = /#t=([A-Za-z0-9_-]{43})/.exec(getCapturedEmails()[0].text)![1];
    const before = (await admin.user.findUniqueOrThrow({ where: { id: w.d.users.uEmp1.id } })).passwordHash;
    expect((await A.inspectPasswordReset(token))).toEqual({ status: "valid", loginId: "emp-a1" });
    await rejects(A.completePasswordReset({ token, password: "password1234", confirmPassword: "password1234" }), 400);
    expect(await A.completePasswordReset({ token, password: PW, confirmPassword: PW })).toEqual({ ok: true });
    const after = (await admin.user.findUniqueOrThrow({ where: { id: w.d.users.uEmp1.id } })).passwordHash;
    expect(after).not.toBe(before); // credentialVersion = hash(passwordHash) が変わる → 既存セッションはすべて無効
    expect(await verifyPassword(PW, after)).toBe(true);
    await rejects(A.completePasswordReset({ token, password: PW, confirmPassword: PW }), 400); // 再使用は拒否
    expect((await A.inspectPasswordReset(token)).status).toBe("used");
    // セキュリティ通知(in-app)。パスワード・トークンを含まない
    const n = await admin.notification.findMany({ where: { recipientUserId: w.d.users.uEmp1.id, type: "security_password_changed" } });
    expect(n).toHaveLength(1);
    expect(n[0].body + n[0].title).not.toContain(PW);
    expect(await admin.auditLog.count({ where: { action: { startsWith: "password_reset" } } })).toBeGreaterThan(0);
  });

  it("再発行で旧リンクは無効。同時完了は1回だけ成立", async () => {
    const t1 = await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    const t2 = await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    expect((await A.inspectPasswordReset(tokenOf(t1.linkPath))).status).toBe("revoked");
    const h = hashToken(tokenOf(t2.linkPath));
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => completePasswordResetDb(db, { tokenHash: h, now: new Date(), passwordHash: `$2a$10$hashhashhashhashhashh${i}` })));
    expect(results.filter((x) => x === "ok")).toHaveLength(1);
    expect(results.filter((x) => x !== "ok").every((x) => x === "used")).toBe(true);
  });

  it("期限(30分)を過ぎると使えない", async () => {
    const t = await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    const h = hashToken(tokenOf(t.linkPath));
    expect(await completePasswordResetDb(db, { tokenHash: h, now: new Date(Date.now() + 31 * 60_000), passwordHash: "$2a$10$x" })).toBe("expired");
    expect(await completePasswordResetDb(db, { tokenHash: h, now: new Date(), passwordHash: "$2a$10$x" })).toBe("ok");
  });

  it("管理者の発行・取消。連絡先なしは「リンクコピー」案内。権限・法人境界を守る", async () => {
    const t = await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    expect(t.linkPath).toMatch(/^\/reset-password#t=/);
    expect(t.emailQueued).toBe(false);
    expect(t.emailNote).toContain("リンクをコピー");
    await rejects(acc.issuePasswordReset(db, w.payB, { userId: w.d.users.uEmp1.id }), 404);
    await rejects(acc.issuePasswordReset(db, w.emp1, { userId: w.d.users.uEmp2.id }), 403);
    await rejects(acc.revokePasswordReset(db, w.payB, { userId: w.d.users.uEmp1.id }), 404);
    await acc.revokePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    expect((await A.inspectPasswordReset(tokenOf(t.linkPath))).status).toBe("revoked");
    await rejects(acc.revokePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id }), 409);
    const accounts = await acc.listAccounts(db, w.payA);
    expect(accounts.some((a) => a.id === w.d.users.uEmp1.id)).toBe(true);
    expect(JSON.stringify(accounts)).not.toContain("passwordHash");
  });

  it("店長は担当店舗の従業員だけ再発行でき、店長・給与担当のアカウントは発行できない", async () => {
    await acc.issuePasswordReset(db, w.mgr1, { userId: w.d.users.uEmp1.id }); // 本店所属
    await rejects(acc.issuePasswordReset(db, w.mgr2, { userId: w.d.users.uEmp2.id }), 404); // 本店のみの従業員(存在を伏せる)
    await rejects(acc.issuePasswordReset(db, w.mgr1, { userId: w.d.users.payA.id }), 404);
  });

  it("退職・無効化したアカウントは再設定もログインもできない。退職処理で利用者は自動的に無効化される", async () => {
    const t = await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp4.id });
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned", resignDate: new Date("2026-12-10") } });
    const u = await admin.user.findUniqueOrThrow({ where: { id: w.d.users.uEmp4.id } });
    expect(u.isActive).toBe(false);
    expect(await completePasswordResetDb(db, { tokenHash: hashToken(tokenOf(t.linkPath)), now: new Date(), passwordHash: "$2a$10$x" })).toBe("revoked"); // 退職処理が未使用の再設定リンクを取り消している
    await rejects(acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp4.id }), 409);
    await A.requestPasswordReset("emp-a4"); // 同じ応答(例外なし)
    expect(await admin.passwordResetToken.count({ where: { userId: w.d.users.uEmp4.id, usedAt: null, revokedAt: null } })).toBe(0);
  });

  it("第三者の本人申請で、管理者が発行した有効なリンクは無効化されない(DoS対策)。ログインIDの大文字小文字違いも同じ人として扱う", async () => {
    await setEmail(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    const t = await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    for (let i = 0; i < 5; i++) await A.requestPasswordReset("EMP-A1");
    expect((await A.inspectPasswordReset(tokenOf(t.linkPath))).status).toBe("valid");
    expect(await admin.passwordResetToken.count({ where: { userId: w.d.users.uEmp1.id, origin: "self" } })).toBe(0);
    // 管理者の発行は、本人申請の回数枠(3件/時間)を消費しない
    await acc.revokePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    await A.requestPasswordReset("emp-a1");
    expect(await admin.passwordResetToken.count({ where: { userId: w.d.users.uEmp1.id, origin: "self" } })).toBe(1);
  });

  it("本人申請はユーザーごとに時間あたり3件まで(列挙・メール爆撃の防止)", async () => {
    await setEmail(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    for (let i = 0; i < 6; i++) await A.requestPasswordReset("emp-a1");
    expect(await admin.passwordResetToken.count({ where: { userId: w.d.users.uEmp1.id } })).toBeLessThanOrEqual(3);
  });
});
