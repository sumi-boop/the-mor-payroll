import { describe, expect, it, afterAll } from "vitest";
import fs from "node:fs";
import { Client } from "pg";
import { auditPrivileges } from "../../scripts/lib/privilege-audit";
import { disconnectAll } from "../testDb";

const connect = async () => {
  const c = new Client({ connectionString: process.env.TALMO_TEST_ADMIN_URL });
  await c.connect();
  return c;
};
afterAll(async () => {
  await disconnectAll();
});

describe("DB権限の点検", () => {
  it("migration適用後のDBは、重大な問題(error)なし。role-limits 未適用は注意(warn)として出る", async () => {
    const c = await connect();
    try {
      const f = await auditPrivileges(c);
      expect(f.filter((x) => x.level === "error"), JSON.stringify(f)).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it("role-limits.sql を適用すると注意も消え、down で戻る(トランザクション内で確認し、ロールバックする)", async () => {
    const c = await connect();
    try {
      await c.query("BEGIN");
      await c.query(fs.readFileSync("prisma/ops/role-limits.sql", "utf8"));
      expect(await auditPrivileges(c)).toEqual([]);
      await c.query(fs.readFileSync("prisma/rollback/role-limits.down.sql", "utf8"));
      const f = await auditPrivileges(c);
      expect(f.some((x) => x.code === "role_conn_limit")).toBe(true);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });

  it("権限が緩められたら検出する(DELETE付与・TRUNCATE付与・関数のPUBLIC実行・BYPASSRLS・2FA表の直接権限)", async () => {
    const c = await connect();
    try {
      await c.query("BEGIN");
      await c.query("GRANT DELETE ON public.payroll_runs TO talmo_app");
      await c.query("GRANT TRUNCATE ON public.users TO talmo_app");
      await c.query("GRANT SELECT ON public.user_two_factor TO talmo_app");
      await c.query("GRANT EXECUTE ON FUNCTION app_auth.break_glass_execute(text,text,text,text,text,text,text,text,text,text,text,text) TO talmo_app");
      await c.query("GRANT UPDATE ON public.audit_logs TO talmo_batch");
      await c.query("ALTER ROLE talmo_batch BYPASSRLS");
      const codes = new Set((await auditPrivileges(c)).map((x) => x.code));
      for (const k of ["app_delete_extra", "table_ddl_like", "function_only_table", "break_glass_grant", "audit_mutable", "role_attributes"]) expect(codes.has(k), k).toBe(true);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});
