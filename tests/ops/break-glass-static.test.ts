import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("break-glass は通常のアプリ経路に存在しない(固定の裏口を作らない)", () => {
  it("src/(画面・API・ライブラリ)に break_glass の関数呼び出し・表の参照・手順の入口がない", () => {
    const hits: string[] = [];
    for (const f of walk("src")) {
      // コメント(失効の説明など)は除き、コードとして参照していないことを見る
      const t = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      if (/break_glass|break-glass|breakGlass|BreakGlass|BREAK-GLASS/i.test(t)) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
  it("2FAの回復に使える『環境変数による迂回』『固定コード』『管理者による画面上の解除』がない", () => {
    const text = walk("src").map((f) => fs.readFileSync(f, "utf8")).join("\n");
    expect(text).not.toMatch(/process\.env\.(TALMO_)?(SKIP|BYPASS|DISABLE)_?(2FA|TWO_FACTOR|MFA)/i);
    expect(text).not.toMatch(/TWO_FACTOR_(BYPASS|SKIP|DISABLED)/i);
    // 2FAの表を書き換えるSQLは twoFactorDb.ts(関数呼び出し)だけ
    const offenders = walk("src").filter((f) => !f.endsWith("twoFactorDb.ts") && /(INSERT INTO|UPDATE|DELETE FROM)\s+"?(user_two_factor|two_factor_recovery_codes)/i.test(fs.readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
  it("2FA・break-glassのAPIの応答型に、秘密・回復コードのhashを返す項目がない", () => {
    const files = walk("src/app/api/auth/two-factor");
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(fs.readFileSync(f, "utf8")).not.toMatch(/codeHash|encryptedSecret|pendingSecret/);
  });
  it("DBの break_glass_execute は talmo_batch のみに付与し、変更関数・秘密表・HMAC関数は誰にも付与しない(migration)", () => {
    const sql = fs.readFileSync("prisma/migrations/20261217000700_two_factor_auth/migration.sql", "utf8");
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION app_auth\.break_glass_execute\([^)]*\) TO talmo_batch;/);
    expect(sql).not.toMatch(/break_glass_execute\([^)]*\) TO talmo_app/);
    expect(sql).not.toMatch(/GRANT[^;]*app_private\.[^;]*TO\s+(talmo_app|talmo_batch|PUBLIC)/i);
    expect(sql).toMatch(/REVOKE ALL ON app_private\.break_glass_approver FROM PUBLIC;/);
    expect(sql).toMatch(/REVOKE ALL ON app_private\.break_glass_approver FROM talmo_app, talmo_batch;/);
    expect(sql).not.toMatch(/break_glass_apply/);
    // SECURITY DEFINER の関数は search_path を固定
    for (const m of sql.matchAll(/CREATE FUNCTION app_(?:auth|private)\.break_glass\w+[\s\S]*?\$\$;/g)) {
      if (/SECURITY DEFINER/.test(m[0])) expect(m[0]).toMatch(/SET search_path/);
    }
  });
  it("旧方式(環境変数の許可リスト・公開鍵の自己申告)が CLI・docs・.env.example に残っていない", () => {
    for (const f of ["scripts/talmo-break-glass.ts", "scripts/lib/break-glass.ts", "docs/TALMO_BREAK_GLASS.md", ".env.example", "docs/TALMO_DB_ACCESS_HARDENING_RUNBOOK.md"]) {
      const t = fs.readFileSync(f, "utf8");
      expect(t, f).not.toMatch(/TALMO_BREAK_GLASS_APPROVER_KEYS|break_glass_apply|ed25519/i);
    }
  });
});
