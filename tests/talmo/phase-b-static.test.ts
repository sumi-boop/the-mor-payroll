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
  it("生SQL($queryRaw / $executeRaw)を使うのは、法人コンテキストの設定・認証用関数・SAVEPOINTの3ファイルだけ", () => {
    const re = /\$(queryRaw|executeRaw|queryRawUnsafe|executeRawUnsafe)\b/;
    const users = srcFiles.filter((f) => re.test(read(f)) && !f.includes(".test."));
    expect(users.sort()).toEqual(["src/lib/talmo/authz.ts", "src/lib/talmo/tenantContext.ts"].sort());
  });

  it("RLSを越える認証用関数 find_user_by_* を呼ぶのは authz.ts の2関数だけ。使う側は認証・監査・ログインに限る", () => {
    const sqlUsers = srcFiles.filter((f) => /find_user_by_(login|id)/.test(read(f)));
    expect(sqlUsers).toEqual(["src/lib/talmo/authz.ts"]);
    const callers = srcFiles.filter((f) => /findTenantUserBy(Id|Login)\(/.test(read(f)) && f !== "src/lib/talmo/authz.ts");
    expect(callers.sort()).toEqual(
      ["src/app/api/auth/change-password/route.ts", "src/app/api/auth/login/route.ts", "src/lib/audit.ts", "src/lib/auth/dal.ts"].sort()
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
    const tenant = models.filter((m) => !m.legacy && m.name !== "Company");
    expect(tenant.length).toBe(24);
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
