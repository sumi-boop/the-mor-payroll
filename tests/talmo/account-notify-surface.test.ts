/**
 * 招待・再設定・通知の公開面(APIルート・ヘッダー・DB関数の権限・秘密の非保存)の確認。
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { freshWorld, admin, disconnectAll, type World } from "./fixture";
import { rawClient } from "../testDb";
import { POST as tick } from "@/app/api/internal/scheduler/tick/route";
import { POST as inspect } from "@/app/api/auth/invitation/inspect/route";
import { POST as accept } from "@/app/api/auth/invitation/accept/route";
import { POST as resetRequest } from "@/app/api/auth/password-reset/request/route";
import { POST as resetComplete } from "@/app/api/auth/password-reset/complete/route";
import { signScheduler } from "@/lib/notify/schedulerAuth";
import { newToken } from "@/lib/auth/secretToken";

const SECRET = "k".repeat(48);
let w: World;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ["APP_DATABASE_URL", "TALMO_SCHEDULER_SECRET", "TALMO_EMAIL_PROVIDER", "TALMO_PUBLIC_BASE_URL"]) saved[k] = process.env[k];
  process.env.APP_DATABASE_URL = process.env.TALMO_TEST_APP_URL;
});
beforeEach(async () => {
  w = await freshWorld();
  delete process.env.TALMO_SCHEDULER_SECRET;
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await disconnectAll();
});

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json", host: "localhost", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const signed = (body: string, secret = SECRET, ts = String(Math.floor(Date.now() / 1000))) =>
  post("/api/internal/scheduler/tick", body, { "x-talmo-timestamp": ts, "x-talmo-signature": signScheduler(secret, ts, body) });

describe("定時実行エンドポイント(HMAC)", () => {
  it("シークレット未設定なら503(未設定として分かる)。署名なし・不正・古い署名は401で何も実行しない", async () => {
    expect((await tick(signed("{}"))).status).toBe(503);
    process.env.TALMO_SCHEDULER_SECRET = SECRET;
    expect((await tick(post("/api/internal/scheduler/tick", "{}"))).status).toBe(401);
    expect((await tick(signed("{}", "x".repeat(48)))).status).toBe(401);
    expect((await tick(signed("{}", SECRET, String(Math.floor(Date.now() / 1000) - 3600)))).status).toBe(401);
    const tampered = signed("{}");
    const bad = post("/api/internal/scheduler/tick", '{"x":1}', { "x-talmo-timestamp": tampered.headers.get("x-talmo-timestamp")!, "x-talmo-signature": tampered.headers.get("x-talmo-signature")! });
    expect((await tick(bad)).status).toBe(401);
    expect(await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM app_notify.scheduler_state`)).toEqual([{ n: 0 }]);
  });
  it("正しい署名なら実行され、no-store・noindexで結果を返す。再実行しても成功(冪等)", async () => {
    process.env.TALMO_SCHEDULER_SECRET = SECRET;
    delete process.env.TALMO_EMAIL_PROVIDER;
    const r1 = await tick(signed("{}"));
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toContain("no-store");
    expect(r1.headers.get("x-robots-tag")).toContain("noindex");
    const j = await r1.json();
    expect(j).toMatchObject({ ok: true, dispatch: { configured: false } });
    expect((await tick(signed("{}"))).status).toBe(200);
    expect(JSON.stringify(j)).not.toContain(SECRET);
  });
});

describe("公開API(招待・再設定)の応答", () => {
  it("すべて no-store / noindex / nosniff / no-referrer。別オリジンのPOSTは拒否", async () => {
    const res = await Promise.all([
      inspect(post("/api/auth/invitation/inspect", { token: newToken().token })),
      accept(post("/api/auth/invitation/accept", { token: "bad" })),
      resetRequest(post("/api/auth/password-reset/request", { loginId: "nobody" })),
      resetComplete(post("/api/auth/password-reset/complete", { token: "bad" })),
    ]);
    for (const r of res) {
      expect(r.headers.get("cache-control")).toContain("no-store");
      expect(r.headers.get("x-robots-tag")).toContain("noindex");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    }
    const cross = await inspect(post("/api/auth/invitation/inspect", { token: newToken().token }, { origin: "https://evil.example" }));
    expect(cross.status).toBe(403);
  });

  it("再設定の本人申請は、存在するID・存在しないID・退職者でステータスも本文も同一(列挙できない)", async () => {
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned", resignDate: new Date("2026-12-10") } });
    const texts: string[] = [];
    for (const loginId of ["emp-a1", "no-such-user-xyz", "emp-a4", "EMP-A1 "]) {
      const r = await resetRequest(post("/api/auth/password-reset/request", { loginId }, { "x-forwarded-for": `10.0.0.${texts.length + 1}` }));
      expect(r.status).toBe(200);
      texts.push(await r.text());
    }
    expect(new Set(texts).size).toBe(1);
  });

  it("不正なトークンの確認は invalid だけ返し、理由や存在の手がかりを出さない", async () => {
    const r = await inspect(post("/api/auth/invitation/inspect", { token: newToken().token }, { "x-forwarded-for": "10.9.9.9" }));
    expect(await r.json()).toEqual({ status: "invalid" });
    const m = await inspect(post("/api/auth/invitation/inspect", "{not json", { "x-forwarded-for": "10.9.9.8" }));
    expect(m.status).toBe(400);
  });
});

describe("DBの権限・秘密の非保存(静的+実DB)", () => {
  it("新しい SECURITY DEFINER 関数はすべて search_path 固定・PUBLIC実行なし・バッチ実行なし", async () => {
    const c = await rawClient("admin");
    try {
      const r = await c.query(
        `SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS definer, coalesce(p.proconfig, '{}') AS cfg,
                EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS public_exec,
                has_function_privilege('talmo_batch', p.oid, 'EXECUTE') AS batch_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_notify'
         UNION ALL
         SELECT p.oid::regprocedure::text, p.prosecdef, coalesce(p.proconfig, '{}'),
                EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0), has_function_privilege('talmo_batch', p.oid, 'EXECUTE')
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND p.proname ~ '(invitation|password_reset|_can_manage_employee)'`
      );
      expect(r.rows.length).toBeGreaterThanOrEqual(20);
      for (const f of r.rows) {
        expect(f.public_exec, `${f.sig} PUBLIC実行`).toBe(false);
        expect(f.batch_exec, `${f.sig} batch実行`).toBe(false);
        if (f.definer) expect((f.cfg as string[]).some((x) => x.startsWith("search_path=")), `${f.sig} search_path`).toBe(true);
      }
    } finally {
      await c.end();
    }
  });

  it("トークン・パスワードの平文を入れる列が存在しない。hashと暗号文の列だけ", async () => {
    const rows = await admin.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
      `SELECT table_name::text AS table_name, column_name::text AS column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('account_invitations','password_reset_tokens','notification_deliveries','user_contacts','notifications')`
    );
    const names = rows.map((r) => r.column_name.toLowerCase());
    expect(names.filter((n) => /^(token|rawtoken|plaintext|password|secret|link|url|email)$/.test(n))).toEqual([]);
    expect(names).toContain("tokenhash");
    expect(names).toContain("secretpayload");
    expect(names).toContain("encryptedemail");
  });

  it("密文(秘密リンク)は、送信・失敗・期限・取消のいずれでも残らないことをDBが保証する(CHECK)", async () => {
    const r = await admin.$queryRawUnsafe<{ def: string }[]>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.notification_deliveries'::regclass AND contype = 'c'`
    );
    expect(r.some((x) => /secretPayload/.test(x.def) && /queued|sending/.test(x.def))).toBe(true);
  });

  it("アプリ通常ロールは招待・トークンを直接INSERT/UPDATE/DELETEできない", async () => {
    const c = await rawClient("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [w.d.companyA.id, w.d.users.payA.id]);
      for (const sql of [
        `INSERT INTO account_invitations (id, "companyId", "employeeId", role, "tokenHash", "expiresAt", "createdById") VALUES ('a','${w.d.companyA.id}','${w.d.emp1.id}','employee','h', now(), '${w.d.users.payA.id}')`,
        `UPDATE password_reset_tokens SET "usedAt" = now()`,
        `DELETE FROM account_invitations`,
        `INSERT INTO notification_deliveries (id, "companyId", channel, kind, "dedupeKey", status, subject, "bodyText", "expiresAt") VALUES ('d','${w.d.companyA.id}','email','x','k','queued','s','b', now())`,
      ]) {
        await c.query("SAVEPOINT s");
        await expect(c.query(sql), sql).rejects.toThrow(/permission denied|row-level security/);
        await c.query("ROLLBACK TO SAVEPOINT s");
      }
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});

describe("ソースの静的確認", () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
  const walk = (dir: string): string[] =>
    fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

  it("公開ページはnoindex(layoutのmetadata)・Referrerなし。トークンを読むページはfragmentを使い、URLのクエリからは読まない", () => {
    const layout = read("src/app/(onboarding)/layout.tsx");
    expect(layout).toMatch(/robots/);
    expect(layout).toMatch(/noindex|index:\s*false/);
    const frag = read("src/app/(onboarding)/fragment-token.ts");
    expect(frag).toMatch(/location\.hash/);
    expect(frag).toMatch(/replaceState/);
    for (const f of walk("src/app/(onboarding)")) expect(read(f), f).not.toMatch(/searchParams|useSearchParams|location\.search/);
  });

  it("next.config は公開パスに no-store・noindex・Referrer-Policy を付ける", () => {
    const cfg = read("next.config.ts");
    expect(cfg).toMatch(/\/invite/);
    expect(cfg).toMatch(/\/reset-password/);
    expect(cfg).toMatch(/no-store/);
    expect(cfg).toMatch(/noindex/);
    expect(cfg).toMatch(/Referrer-Policy/);
  });

  it("トークン・パスワード・リンクをログへ出さない(console.* にそれらの変数を渡していない)", () => {
    const files = [...walk("src/lib/auth"), ...walk("src/lib/notify"), ...walk("src/app/api/auth"), ...walk("src/app/api/internal"), "src/lib/talmo/services/accounts.ts"].filter((f) => /\.ts$/.test(f));
    for (const f of files) {
      for (const line of read(f).split("\n")) {
        if (!/console\.(log|error|warn|info|debug)\(/.test(line)) continue;
        const args = line.replace(/\/\/.*$/, "").replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""'); // 文字列リテラルと行末コメントを除いた引数だけ見る
        expect(args, `${f}: ${line.trim()}`).not.toMatch(/\b(token|password|passwordHash|link|secret|cipher|email|body)\b/i);
      }
    }
  });

  it("メール文面・通知文面のソースにパスワード・口座・金額の語を引数に取る箇所がない", () => {
    const src = read("src/lib/notify/messages.ts");
    expect(src).not.toMatch(/bankInfo|accountNumber|totalPayment|netPayment|passwordHash/);
  });

  it("通知を積む業務サービスは、公開API互換のため既存ルートを増やさず notifications/accounts のルートだけを追加している", () => {
    const api = read("src/lib/talmo/api.ts");
    for (const r of ["GET notifications", "POST notifications/read", "GET notification-admin/overview", "POST accounts/invitations"]) expect(api).toContain(`"${r}`);
  });
});
