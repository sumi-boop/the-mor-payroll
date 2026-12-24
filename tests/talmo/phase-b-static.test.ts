/**
 * 商用共用基盤 Phase B: 静的な固定(ratchet)。コードの書き方が戻ったり、法人境界を迂回する経路が増えたら失敗する。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const walk = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    return e.isDirectory() ? walk(rel) : [rel];
  });
/** コメントを除いたコード */
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const srcFiles = walk("src").filter((f) => /\.(ts|tsx)$/.test(f));

describe("PostgreSQL専用候補(SQLiteを残さない)", () => {
  it("datasource は postgresql。SQLite関連の依存・import・file: URL が残っていない", () => {
    const schema = read("prisma/schema.prisma");
    expect(schema).toMatch(/provider\s*=\s*"postgresql"/);
    expect(schema).not.toMatch(/sqlite/i);
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string>; overrides?: Record<string, string> };
    for (const name of ["better-sqlite3", "@prisma/adapter-better-sqlite3"]) {
      expect(pkg.dependencies[name]).toBeUndefined();
      expect(pkg.overrides?.[name]).toBeUndefined();
    }
    expect(pkg.dependencies["@prisma/adapter-pg"]).toBeDefined();
    for (const f of [...srcFiles, ...walk("prisma").filter((x) => x.endsWith(".ts")), ...walk("scripts").filter((x) => x.endsWith(".ts")), ...walk("tests").filter((x) => x.endsWith(".ts"))]) {
      if (f.endsWith("phase-b-static.test.ts")) continue;
      expect(read(f), f).not.toMatch(/better-sqlite3|BetterSQLite|file:\.\/prisma|\.db["'`]/i);
    }
  });

  it("アプリの実行時接続は APP_DATABASE_URL(通常ロール)だけ。管理ロールの DATABASE_URL をアプリのコードが読まない", () => {
    expect(read("src/lib/db.ts")).toContain("APP_DATABASE_URL");
    for (const f of srcFiles) expect(read(f), f).not.toMatch(/process\.env\.DATABASE_URL/);
  });
});

describe("生SQLと RLS を越える読取の入口", () => {
  it("生SQL($queryRaw / $executeRaw)を使う箇所を指定のDB境界に限定する", () => {
    const re = /\$(queryRaw|executeRaw|queryRawUnsafe|executeRawUnsafe)\b/;
    const users = srcFiles.filter((f) => re.test(read(f)) && !f.includes(".test."));
    expect(users.sort()).toEqual(
      [
        "src/lib/talmo/authz.ts", "src/lib/talmo/tenantContext.ts", "src/lib/billing/db.ts", "src/lib/billing/webhookDb.ts", "src/lib/billing/health.ts",
        "src/lib/auth/accountDb.ts", "src/lib/auth/twoFactorDb.ts", "src/lib/auth/trustedDeviceDb.ts", "src/lib/auth/passkeyDb.ts", "src/lib/notify/notifyDb.ts", "src/lib/talmo/punchDb.ts", "src/lib/talmo/shiftDb.ts",
      ].sort()
    );
    const trustedDeviceDb = read("src/lib/auth/trustedDeviceDb.ts");
    const trustedDeviceFunctions = [...trustedDeviceDb.matchAll(/`\s*SELECT\s+(?:\*\s+FROM\s+)?app_auth\.(trusted_device_\w+)\(/g)].map((match) => match[1]);
    expect(trustedDeviceFunctions.sort()).toEqual([
      "trusted_device_authenticate", "trusted_device_issue", "trusted_device_revoke", "trusted_device_session_valid",
    ]);
    expect(trustedDeviceDb).not.toMatch(/\$(queryRawUnsafe|executeRaw|executeRawUnsafe)\b/);
  });

  it("RLSを越える認証用関数 find_user_by_* を呼ぶのは authz.ts の2関数だけ。使う側は認証・監査・ログインに限る", () => {
    const sqlUsers = srcFiles.filter((f) => /find_user_by_(login|id)/.test(read(f)));
    expect(sqlUsers).toEqual(["src/lib/talmo/authz.ts"]);
    const callers = srcFiles.filter((f) => /findTenantUserBy(Id|Login)\(/.test(read(f)) && f !== "src/lib/talmo/authz.ts");
    // recoveryEmail.ts: 認証用メール登録申請時の現在パスワード再確認(認証済みの本人 actor.userId のみ。他人のIDは引かない)
    expect(callers.sort()).toEqual(
      ["src/app/api/auth/change-password/route.ts", "src/app/api/auth/login/personal/route.ts", "src/app/api/auth/login/route.ts", "src/lib/audit.ts", "src/lib/auth/dal.ts", "src/lib/auth/twoFactorHttp.ts", "src/lib/talmo/personalScope.ts", "src/lib/talmo/services/recoveryEmail.ts"].sort()
    );
  });

  it("enter_tenant を呼ぶのは tenantContext.ts だけ(法人コンテキストの設定は1か所)", () => {
    expect(srcFiles.filter((f) => /enter_tenant/.test(read(f)))).toEqual(["src/lib/talmo/tenantContext.ts"]);
    // 法人IDを自前で set_config しない
    for (const f of srcFiles) expect(code(f), f).not.toMatch(/set_config|app\.company_id|app\.tenant_proof/);
  });
});

describe("サービス層は必ず Actor の法人コンテキストで動く", () => {
  const services = walk("src/lib/talmo/services").filter((f) => f.endsWith(".ts"));

  it("(db, actor, ...) を取る公開関数は、すべて scoped() で包まれている(裸の export async function が無い)", () => {
    for (const f of services) {
      const src = read(f);
      expect(src, `${f}: (db, actor) の公開関数は scoped() 経由`).not.toMatch(/export async function \w+\(\s*db: Db,\s*actor: Actor/);
      const impls = [...src.matchAll(/^async function (\w+)Impl\(\s*db: Db,\s*actor: Actor/gm)].map((m) => m[1]);
      for (const name of impls) expect(src, `${f}: ${name}`).toContain(`export const ${name} = scoped(${name}Impl);`);
    }
  });

  it("サービス層はトランザクションを自前で開かない(法人コンテキストのトランザクションを入れ子にしない。原子性は atomic=SAVEPOINT)", () => {
    for (const f of [...services, ...walk("src/lib/talmo").filter((x) => x.endsWith(".ts") && !x.endsWith("tenantContext.ts"))]) {
      expect(read(f), f).not.toMatch(/\$transaction\(/);
    }
  });

  it("repository(tenantDb)の全問い合わせは withTenant を通る(生の db.<model> を直接呼ばない)", () => {
    const src = read("src/lib/talmo/tenant.ts");
    expect(src).not.toMatch(/\bdb\.(employee|store|shiftPeriod|attendanceCorrection|payrollRun|payrollRunLine|auditLog)\./);
    expect(src).toContain("withTenant(db, ctx, fn)");
  });

  it("1接続(=1トランザクション)内で問い合わせを並列化しない(Promise.all で db.* を同時発行しない)", () => {
    for (const f of walk("src/lib/talmo").filter((x) => x.endsWith(".ts"))) {
      const src = read(f);
      for (const m of src.matchAll(/Promise\.all\(([\s\S]{0,400}?)\)/g)) {
        expect(m[1], `${f}: Promise.all の中で db を使っている`).not.toMatch(/\b(db|tx|t)\.\w+\.(find|count|create|update|upsert|delete)/);
      }
    }
  });
});

describe("スキーマ: テナント表は必須 companyId、旧表は companyId を持たない", () => {
  const schema = read("prisma/schema.prisma");
  const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map((m) => ({ name: m[1], body: m[2], legacy: /@@schema\("legacy"\)/.test(m[2]) }));

  it("public の全モデル(Company以外)は companyId を必須で持ち、(companyId, ...)先頭の索引か一意制約がある", () => {
    // 契約・課金(Billing*)は書込の経路が違う(アプリは SELECT のみ・書込は app_billing の関数だけ)ので、別のdescribe(下の「契約・課金」)で固定する
    const tenant = models.filter((m) => !m.legacy && m.name !== "Company" && !m.name.startsWith("Billing"));
    expect(tenant.some((m) => m.name === "CommuteRequest")).toBe(true);
    expect(tenant.some((m) => m.name === "EmployeeLegalHoliday")).toBe(true);
    for (const name of ["UserPayrollAccess", "AdminPasskey", "AdminPasskeyChallenge"]) expect(tenant.some((m) => m.name === name), name).toBe(true);
    expect(tenant.some((m) => m.name === "RecoveryEmailProposal")).toBe(true);
    expect(tenant.length).toBe(46);
    for (const m of tenant) {
      expect(m.body, `${m.name}.companyId`).toMatch(/^\s+companyId\s+String\s*(@unique)?\s*(\/\/.*)?$/m);
      expect(m.body, `${m.name} の (companyId, ...) 索引`).toMatch(/@@(index|unique)\(\[companyId\b|companyId\s+String\s+@unique/);
    }
  });

  it("legacy の全モデルは companyId を持たない(TALMOのテナント表と混在させない)", () => {
    const legacy = models.filter((m) => m.legacy);
    expect(legacy.map((m) => m.name).sort()).toEqual(["LegacyAuditLog", "LegacyEmployee", "LegacyUser", "MonthlyDeduction", "PayrollImport", "PayrollRecord", "PayrollSnapshot"].sort());
    for (const m of legacy) expect(m.body, m.name).not.toMatch(/companyId/);
  });
});

describe("契約・課金(Stripe): 書込は app_billing の関数だけ。アプリ通常ロールは自法人の行のSELECTのみ", () => {
  const schema = read("prisma/schema.prisma");
  const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map((m) => ({ name: m[1], body: m[2] }));
  const billing = models.filter((m) => m.name.startsWith("Billing"));
  const migrationDir = "prisma/migrations/20261217000200_billing_stripe";
  const sqlCode = (p: string) => read(p).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

  it("Prismaモデルは BillingAccount(法人ごとに1行)と BillingCheckoutSession だけ。法人IDは必須で、処理済みイベントの台帳はPrismaに出さない", () => {
    expect(billing.map((m) => m.name).sort()).toEqual(["BillingAccount", "BillingCheckoutSession"]);
    for (const m of billing) {
      expect(m.body, `${m.name}.companyId`).toMatch(/^\s+companyId\s+String\b/m);
      expect(m.body, `${m.name} の (companyId, ...) 索引`).toMatch(/@@(index|unique)\(\[companyId\b|companyId\s+String\s+@unique/);
      expect(m.body).toMatch(/@@schema\("public"\)/);
    }
    // 開始した利用者は同じ法人の利用者に限る(複合外部キー)
    expect(billing.find((m) => m.name === "BillingCheckoutSession")!.body).toMatch(/fields:\s*\[userId,\s*companyId\],\s*references:\s*\[id,\s*companyId\]/);
    // コメントの説明文ではなく、モデル定義(コード)に出ていないことを確認する
    expect(schema.replace(/^\s*\/\/.*$/gm, "")).not.toMatch(/webhook_events|WebhookEvent/);
    // カード情報・Webhook本文・秘密値を保存する列を作らない
    for (const m of billing) expect(m.body, m.name).not.toMatch(/\b(card|cardNumber|last4|payload|rawBody|body|secret|apiKey|signature|email)\b/i);
  });

  it("migration: SECURITY DEFINER の関数はすべて search_path を固定し、PUBLICの実行権限を外し、talmo_app にだけ付ける。PUBLIC・バッチへの付与なし", () => {
    const text = sqlCode(`${migrationDir}/migration.sql`);
    const fns = [...text.matchAll(/CREATE FUNCTION (app_billing\.\w+)\(([\s\S]*?)\) (?:RETURNS[\s\S]*?)\bLANGUAGE\b([\s\S]*?)\$\$/g)];
    expect(fns.map((m) => m[1]).sort()).toEqual(["app_billing.apply_event", "app_billing.attach_checkout", "app_billing.begin_checkout", "app_billing.fail_checkout", "app_billing.is_entitled"]);
    for (const m of fns) {
      expect(m[3], `${m[1]} の search_path`).toMatch(/SET search_path = pg_catalog\b/);
      expect(m[3], `${m[1]} の権限`).toMatch(m[1] === "app_billing.is_entitled" ? /SECURITY INVOKER/ : /SECURITY DEFINER/);
      expect(text, `${m[1]} の PUBLIC 取消`).toMatch(new RegExp(`REVOKE ALL ON FUNCTION ${m[1].replace(".", "\\.")}\\([^)]*\\) FROM PUBLIC;`));
      expect(text, `${m[1]} の付与`).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION ${m[1].replace(".", "\\.")}\\([^)]*\\) TO talmo_app;`));
    }
    expect(text).not.toMatch(/GRANT EXECUTE[^;]*TO\s+(PUBLIC|talmo_batch)\b/);
    expect(text).not.toMatch(/GRANT (INSERT|UPDATE|DELETE|ALL)[^;]*billing_[a-z_]+[^;]*TO talmo_app/i);
    expect(text).not.toMatch(/GRANT[^;]*webhook_events/i);
    expect(text).not.toMatch(/CREATE POLICY[^;]*\bON (public\.)?billing_\w+ FOR (ALL|INSERT|UPDATE|DELETE) TO talmo_app/i);
    expect(text).not.toMatch(/CREATE ROLE|ALTER ROLE|BYPASSRLS|DROP |TRUNCATE|DELETE FROM public\./i);
    // 秘密値・カード情報・本文を保存しない: 台帳の列はIDと種別と時刻と結果だけ
    const ledger = /CREATE TABLE app_billing\.webhook_events \(([\s\S]*?)\n\);/.exec(text)![1];
    expect([...ledger.matchAll(/^\s{2}(\w+)\s/gm)].map((x) => x[1])).toEqual(["event_id", "event_type", "stripe_created", "outcome", "received_at"]);
  });

  it("rollback SQL は課金の表・関数・スキーマだけを外す(他の表・RLS・ロールには触れない)", () => {
    const text = sqlCode("prisma/rollback/20261217000200_billing_stripe.down.sql");
    expect(text.match(/DROP \w+( IF EXISTS)? [\w.()]+/g)!.sort()).toEqual([
      "DROP FUNCTION IF EXISTS app_guard.billing_account_guard()",
      "DROP FUNCTION IF EXISTS app_guard.billing_checkout_guard()",
      "DROP SCHEMA IF EXISTS app_billing",
      "DROP TABLE IF EXISTS public.billing_accounts",
      "DROP TABLE IF EXISTS public.billing_checkout_sessions",
    ]);
    expect(text).not.toMatch(/ROLE|TRUNCATE|DELETE|DISABLE ROW LEVEL SECURITY/i);
  });

  it("アプリのコードは契約・課金の表へ直接書かない(書込は app_billing の関数だけ)。apply_event を呼ぶのは署名検証済みWebhookの1ファイルだけ", () => {
    const files = srcFiles.filter((f) => !f.includes(".test."));
    for (const f of files) {
      expect(code(f), `${f}: billing表への直接書込`).not.toMatch(/\bbilling(Account|CheckoutSession)\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\b/);
      expect(code(f), `${f}: billing表への生SQL書込`).not.toMatch(/(INSERT INTO|UPDATE|DELETE FROM)\s+(public\.)?"?billing_/i);
    }
    const applyCallers = files.filter((f) => /app_billing\.apply_event/.test(read(f)));
    expect(applyCallers.length).toBeLessThanOrEqual(1);
    for (const f of applyCallers) expect(f, "apply_event を呼ぶのはWebhook処理だけ").toMatch(/webhook/i);
  });
});
