/**
 * 商用共用基盤 Phase B: PostgreSQL の RLS・DBロール・検証済み法人コンテキストの試験。
 * アプリ通常ロール(talmo_app)の生SQL接続で、DBそのものが法人境界を強制していることを確認する
 * (アプリのコードやPrismaを経由しない = アプリ側の絞り込み漏れがあっても守られることの証明)。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import type { Client } from "pg";
import { freshWorld, admin, disconnectAll, workShift, MONTH, PAY_DATE, db, type World } from "./fixture";
import { rawClient } from "../testDb";
import * as att from "@/lib/talmo/services/attendance";
import * as pay from "@/lib/talmo/services/payroll";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

/** 生SQL接続を開き、fn の後に必ず閉じる */
async function withClient<T>(role: "admin" | "app" | "batch", fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await rawClient(role);
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** 法人コンテキスト(DBの検証つき)に入ったトランザクションで fn を実行し、最後に巻き戻す */
async function asTenant<T>(companyId: string, userId: string, fn: (c: Client) => Promise<T>): Promise<T> {
  return withClient("app", async (c) => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [companyId, userId]);
      return await fn(c);
    } finally {
      await c.query("ROLLBACK");
    }
  });
}

const failsWith = async (p: Promise<unknown>, pattern: RegExp) => {
  const err = await p.then(
    () => null,
    (e: Error) => e
  );
  expect(err, "拒否されるはず").not.toBeNull();
  expect(String(err?.message)).toMatch(pattern);
};

/** トランザクション内で、失敗するはずのSQLを SAVEPOINT で囲んで実行する(失敗後も同じトランザクションを続けられる) */
const denied = async (c: Client, sql: string, params: unknown[], pattern: RegExp) => {
  await c.query("SAVEPOINT s_denied");
  try {
    await failsWith(c.query(sql, params as never[]), pattern);
  } finally {
    await c.query("ROLLBACK TO SAVEPOINT s_denied");
  }
};

/** TALMOのテナント表(companyId を持つ public の表)。カタログから取る = 表を足したとき自動で対象になる */
async function tenantTables(): Promise<string[]> {
  return withClient("admin", async (c) => {
    const r = await c.query(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'companyId' AND table_name <> '_prisma_migrations'
       ORDER BY table_name`
    );
    return r.rows.map((x) => x.table_name as string);
  });
}

/** 2FA・break-glass の表: RLSは有効だが、ポリシーも表権限もどのロールにも無い(DB関数だけが読み書きする。専用の試験: tests/talmo/two-factor-db.test.ts) */
const FUNCTION_ONLY = ["user_two_factor", "two_factor_recovery_codes", "break_glass_events", "trusted_devices", "user_payroll_access", "admin_passkeys", "admin_passkey_challenges", "recovery_email_proposals"];
/** アプリ通常ロールが表として読み書きするテナント表 */
async function appTables(): Promise<string[]> {
  return (await tenantTables()).filter((t) => !FUNCTION_ONLY.includes(t));
}

async function seedBusyWorld() {
  // 2法人それぞれに、勤怠・給与・出力・監査まで行を作る
  await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
  await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  await pay.setPayTerm(db, w.payA, { employeeId: w.d.emp1.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1200, commuteAllowance: 3000 });
  await workShift(w.empB, w.d.storeB.id, "2026-12-09", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
  await att.closeAttendance(db, w.mgrB, { storeId: w.d.storeB.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  await pay.setPayTerm(db, w.payB, { employeeId: w.d.empB.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1300, commuteAllowance: 0 });
  await pay.computeDraft(db, w.payB, { targetMonth: MONTH, payDate: PAY_DATE });
}

describe("DBロールの分離(アプリ通常ロール / バッチ・移行ロール)", () => {
  it("talmo_app は RLS を回避できない(スーパーユーザーでも BYPASSRLS でもなく、どのテーブルの所有者でもない)", async () => {
    await withClient("admin", async (c) => {
      const role = await c.query(`SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname IN ('talmo_app','talmo_batch') ORDER BY rolname`);
      const app = role.rows.find((r) => r.rolname === "talmo_app");
      const batch = role.rows.find((r) => r.rolname === "talmo_batch");
      expect(app).toMatchObject({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
      // マネージドPostgreSQL(Render等)の管理ロールは BYPASSRLS を付与できない。バッチも NOBYPASSRLS で運用する
      expect(batch).toMatchObject({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
      const owned = await c.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','legacy') AND tableowner = 'talmo_app'`);
      expect(owned.rows[0].n).toBe(0);
      // アプリ接続のロールが app であることを確認(管理ロールで接続していない)
      await withClient("app", async (a) => {
        const me = await a.query(`SELECT current_user AS u, (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS bypass`);
        expect(me.rows[0]).toEqual({ u: "talmo_app", bypass: false });
      });
    });
  });

  it("talmo_app は DDL・TRUNCATE・RLSの無効化・ロール変更ができない", async () => {
    await withClient("app", async (c) => {
      await failsWith(c.query(`TRUNCATE TABLE employees`), /permission denied/);
      await failsWith(c.query(`ALTER TABLE employees DISABLE ROW LEVEL SECURITY`), /must be owner/);
      await failsWith(c.query(`DROP POLICY tenant_isolation ON employees`), /must be owner/);
      await failsWith(c.query(`CREATE TABLE evil (id int)`), /permission denied/);
      await failsWith(c.query(`CREATE SCHEMA evil`), /permission denied/);
      await failsWith(c.query(`ALTER ROLE talmo_app BYPASSRLS`), /permission denied|must be superuser/);
      await failsWith(c.query(`SET ROLE postgres`), /permission denied/);
      await failsWith(c.query(`SET ROLE talmo_batch`), /permission denied/);
      await failsWith(c.query(`SELECT * FROM app_private.tenant_secret`), /permission denied/);
      await failsWith(c.query(`SELECT app_auth.tenant_proof('x')`), /permission denied/);
      await failsWith(c.query(`SELECT * FROM _prisma_migrations`), /permission denied/);
    });
  });

  it("talmo_batch も RLS を越えない(NOBYPASSRLS)。検証済みの system コンテキストに入った1法人の行だけ読み書きできる", async () => {
    await seedBusyWorld();
    await withClient("batch", async (c) => {
      // コンテキスト無し: 2法人のデータがあっても0行(全法人横断の読取はできない)
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      // 偽造したコンテキスト(proof なし)も0行
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [w.d.companyA.id]);
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      await c.query("ROLLBACK");
      // system コンテキスト: 自法人の行だけ
      await c.query("BEGIN");
      await c.query(`SELECT app_auth.enter_tenant_system($1)`, [w.d.companyA.id]);
      const r = await c.query(`SELECT count(DISTINCT "companyId")::int AS n, min("companyId") AS c FROM employees`);
      expect(r.rows[0]).toEqual({ n: 1, c: w.d.companyA.id });
      // 他法人への切替・他法人の行の書込は拒否
      await denied(c, `SELECT app_auth.enter_tenant_system($1)`, [w.d.companyB.id], /tenant switch/);
      expect((await c.query(`UPDATE employees SET name = name WHERE "companyId" = $1`, [w.d.companyB.id])).rowCount).toBe(0);
      // 法人マスタは変更不可・移行履歴にも触れない
      await denied(c, `UPDATE companies SET name = 'x'`, [], /permission denied/);
      await denied(c, `SELECT * FROM _prisma_migrations`, [], /permission denied/);
      await c.query("ROLLBACK");
    });
    await withClient("app", async (c) => {
      const r = await c.query(`SELECT count(*)::int AS n FROM employees`);
      expect(r.rows[0].n, "法人コンテキスト無しのアプリ接続は0行").toBe(0);
    });
  });
});

describe("RLSの網羅(全テナント表・旧表)", () => {
  it("すべてのテーブルでRLSが有効で、ポリシーを持つ。テナント表は companyId が NOT NULL・空文字不可・変更不可で、先頭に companyId を持つ索引がある", async () => {
    const tables = await tenantTables();
    expect(tables).toContain("commute_requests");
    expect(tables).toContain("employee_legal_holidays");
    for (const name of ["user_payroll_access", "admin_passkeys", "admin_passkey_challenges"]) expect(tables).toContain(name);
    expect(tables).toContain("recovery_email_proposals");
    expect(tables.length).toBe(48);
    await withClient("admin", async (c) => {
      const all = await c.query(
        `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls,
                (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r' AND n.nspname IN ('public','legacy') AND c.relname <> '_prisma_migrations'`
      );
      expect(all.rows.length).toBe(tables.length + 1 + 7); // テナント表 + companies + legacy 7
      for (const r of all.rows) {
        expect(r.rls, `${r.schema}.${r.name} のRLS`).toBe(true);
        // 関数専用の表は、ポリシーを持たない(=アプリ・バッチのどのロールも表として読み書きできない)ことが正しい姿
        if (FUNCTION_ONLY.includes(r.name)) expect(r.policies, `${r.name} はポリシーなし`).toBe(0);
        else expect(r.policies, `${r.schema}.${r.name} のポリシー`).toBeGreaterThanOrEqual(1);
      }
      for (const t of tables) {
        const col = await c.query(`SELECT is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name='companyId'`, [t]);
        expect(col.rows[0].is_nullable, `${t}.companyId`).toBe("NO");
        const idx = await c.query(
          `SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
           WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace AND a.attname = 'companyId'`,
          [t]
        );
        // companyId を先頭にした索引、または users/employees 等の (companyId, ...) 一意制約
        const idx2 = await c.query(
          `SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
           WHERE c.relname = $1 AND c.relnamespace = 'public'::regnamespace AND a.attname = 'companyId' AND i.indisunique`,
          [t]
        );
        expect(idx.rows[0].n + idx2.rows[0].n, `${t} に (companyId, ...) 先頭の索引`).toBeGreaterThanOrEqual(1);
        const trg = await c.query(
          `SELECT count(*)::int AS n FROM pg_trigger tg WHERE tg.tgrelid = ('public.' || quote_ident($1))::regclass AND tg.tgname = 'trg_company_immutable'`,
          [t]
        );
        expect(trg.rows[0].n, `${t} の companyId 不変トリガー`).toBe(1);
        const chk = await c.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = ('public.' || quote_ident($1))::regclass AND conname = $2`, [t, `${t}_company_nonempty`]);
        expect(chk.rows[0].n, `${t} の companyId 空文字禁止`).toBe(1);
      }
    });
  });

  it("テナント表は、親の (id, companyId) を指す複合外部キーか、同法人検査トリガーのどちらかで親子の法人整合が守られる", async () => {
    await withClient("admin", async (c) => {
      const fk = await c.query(
        `SELECT conrelid::regclass::text AS child, conname FROM pg_constraint
         WHERE contype = 'f' AND connamespace = 'public'::regnamespace
           AND (SELECT count(*) FROM unnest(conkey) k JOIN pg_attribute a ON a.attrelid = conrelid AND a.attnum = k WHERE a.attname = 'companyId') = 1
           AND array_length(conkey, 1) = 2`
      );
      expect(fk.rows.filter((row) => row.child === "commute_requests")).toHaveLength(3);
      expect(fk.rows.filter((row) => row.child === "employee_legal_holidays")).toHaveLength(2);
      expect(fk.rows.length).toBe(62);
      const trg = await c.query(`SELECT tgrelid::regclass::text AS t FROM pg_trigger WHERE tgname = 'trg_same_company_refs'`);
      expect(trg.rows.map((r) => r.t).sort()).toEqual(
        ["account_invitations", "password_reset_tokens", "attendance_closes", "attendance_corrections", "audit_logs", "deduction_decisions", "holiday_dates", "monthly_overtime_inputs", "pay_rules", "payroll_outputs", "payroll_run_lines", "payroll_runs", "punch_display_sessions", "punch_reviews", "shift_change_logs", "shift_publications"].sort()
      );
    });
  });
});

describe("fail-closed: 法人コンテキストが無い・偽造された接続", () => {
  it("コンテキスト無しの生SQLは、全テナント表で0行を返し、書き込みは拒否される", async () => {
    await seedBusyWorld();
    const tables = await appTables();
    await withClient("app", async (c) => {
      for (const t of [...tables, "companies"]) {
        const r = await c.query(`SELECT count(*)::int AS n FROM "${t}"`);
        expect(r.rows[0].n, `${t} はコンテキスト無しで0行`).toBe(0);
      }
      await failsWith(
        c.query(`INSERT INTO employees (id, name, "nameNormalized", "companyId", "updatedAt") VALUES ('x', 'x', 'x', $1, now())`, [w.d.companyA.id]),
        /row-level security/
      );
    });
  });

  it("app.company_id を set_config で直接書いても(証明が無いので)0行。偽の証明も効かない", async () => {
    await seedBusyWorld();
    await withClient("app", async (c) => {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [w.d.companyA.id]);
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      await c.query(`SELECT set_config('app.tenant_proof', 'deadbeef', true)`);
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      // 法人Aの正規の証明を作れる者はいない(tenant_proof は誰にも実行できない)
      await failsWith(c.query(`SELECT app_auth.tenant_proof($1)`, [w.d.companyA.id]), /permission denied/);
      await c.query("ROLLBACK");
    });
  });

  it("利用者なしで法人に入る enter_tenant_system は、バッチ・移行ロール(talmo_batch)だけ。アプリ通常ロールには実行権限が無い", async () => {
    await withClient("app", async (c) => {
      await c.query("BEGIN");
      await failsWith(c.query(`SELECT app_auth.enter_tenant_system($1)`, [w.d.companyA.id]), /permission denied/);
      await c.query("ROLLBACK");
    });
    await withClient("batch", async (c) => {
      await c.query("BEGIN");
      await c.query(`SELECT app_auth.enter_tenant_system($1)`, [w.d.companyA.id]);
      expect((await c.query(`SELECT app_auth.current_company_id() AS c`)).rows[0].c).toBe(w.d.companyA.id);
      await c.query("ROLLBACK");
    });
  });

  it("コンテキストはトランザクション限り。COMMIT後・次のトランザクションには持ち越されない(接続プール再利用でも漏れない)", async () => {
    await seedBusyWorld();
    await withClient("app", async (c) => {
      await c.query("BEGIN");
      await c.query(`SELECT app_auth.enter_tenant($1, $2)`, [w.d.companyA.id, w.d.users.payA.id]);
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(4);
      await c.query("COMMIT");
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      await c.query("BEGIN");
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      await c.query("ROLLBACK");
    });
  });
});

describe("検証済み法人コンテキスト(app_auth.enter_tenant)", () => {
  it("存在しない法人・空・別法人の利用者・利用者なし・無効な利用者・同一トランザクション内の法人切替は拒否される", async () => {
    await withClient("app", async (c) => {
      for (const [company, user] of [
        ["no-such-company", w.d.users.payA.id],
        ["", w.d.users.payA.id],
        [w.d.companyA.id, null], // アプリ通常ロールは利用者なしで法人に入れない
        [w.d.companyB.id, ""],
        [w.d.companyA.id, w.d.users.payB.id], // 法人Aに法人Bの利用者
        [w.d.companyB.id, w.d.users.payA.id],
        [w.d.companyA.id, "no-such-user"],
      ] as [string, string | null][]) {
        await c.query("BEGIN");
        await failsWith(c.query(`SELECT app_auth.enter_tenant($1, $2)`, [company, user]), /tenant|user/);
        await c.query("ROLLBACK");
      }
      await c.query("BEGIN");
      await c.query(`SELECT app_auth.enter_tenant($1, $2)`, [w.d.companyA.id, w.d.users.payA.id]);
      await failsWith(c.query(`SELECT app_auth.enter_tenant($1, $2)`, [w.d.companyB.id, w.d.users.payB.id]), /switch/);
      await c.query("ROLLBACK");
    });
    await admin.user.update({ where: { id: w.d.users.payA.id }, data: { isActive: false } });
    await withClient("app", async (c) => {
      await c.query("BEGIN");
      await failsWith(c.query(`SELECT app_auth.enter_tenant($1, $2)`, [w.d.companyA.id, w.d.users.payA.id]), /user/);
      await c.query("ROLLBACK");
    });
  });
});

describe("生SQLでの法人分離(全テナント表)", () => {
  it("法人Aのコンテキストでは、全テナント表で法人Aの行だけが見え、件数は管理ロールで数えた法人Aの件数と一致する(法人Bも同様)", async () => {
    await seedBusyWorld();
    const tables = await appTables();
    for (const [mine, other, user] of [
      [w.d.companyA.id, w.d.companyB.id, w.d.users.payA.id],
      [w.d.companyB.id, w.d.companyA.id, w.d.users.payB.id],
    ]) {
      let totalSeen = 0;
      await asTenant(mine, user, async (c) => {
        for (const t of tables) {
          const seen = await c.query(`SELECT "companyId", count(*)::int AS n FROM "${t}" GROUP BY 1`);
          expect(seen.rows.every((r) => r.companyId === mine), `${t}: 他法人の行が見える`).toBe(true);
          const mineCount = seen.rows.reduce((a, r) => a + r.n, 0);
          const truth = await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}" WHERE "companyId" = '${mine}'`);
          expect(mineCount, `${t} の自法人の件数`).toBe(truth[0].n);
          const otherCount = await admin.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}" WHERE "companyId" = '${other}'`);
          totalSeen += otherCount[0].n;
        }
        const co = await c.query(`SELECT id FROM companies`);
        expect(co.rows.map((r) => r.id)).toEqual([mine]);
      });
      expect(totalSeen, "検証の前提: 相手法人にも行がある").toBeGreaterThan(0);
    }
  });

  it("他法人の行は UPDATE / DELETE の対象にならず(0件)、他法人の companyId での INSERT・自法人からの付け替えは拒否される", async () => {
    await seedBusyWorld();
    await asTenant(w.d.companyA.id, w.d.users.payA.id, async (c) => {
      const upd = await c.query(`UPDATE employees SET name = 'ハッキング' WHERE id = $1`, [w.d.empB.id]);
      expect(upd.rowCount).toBe(0);
      // 確定済みの給与期間はアプリ通常ロールでは削除自体できない(DELETE権限なし。最小権限)。削除できる表(シフト割当)では他法人の行は0件
      await denied(c, `DELETE FROM payroll_runs WHERE "companyId" = $1`, [w.d.companyB.id], /permission denied/);
      const del = await c.query(`DELETE FROM shift_assignments WHERE "companyId" = $1`, [w.d.companyB.id]);
      expect(del.rowCount).toBe(0);
      const upd2 = await c.query(`UPDATE payroll_runs SET status = 'finalized' WHERE "companyId" = $1`, [w.d.companyB.id]);
      expect(upd2.rowCount).toBe(0);
      // 他法人の companyId での INSERT(同法人検査トリガーまたはRLSのWITH CHECKのどちらかで必ず拒否される)
      await denied(c, `INSERT INTO holiday_dates (id, "companyId", date, kind, "createdById") VALUES ('h1', $1, '2026-12-29', 'legal', $2)`, [w.d.companyB.id, w.d.users.payA.id], /row-level security|cross-company/);
      await denied(c, `INSERT INTO stores (id, "companyId", name) VALUES ('s-x', $1, 'x')`, [w.d.companyB.id], /row-level security/);
      // 自法人の行の companyId を他法人へ書き換える
      await denied(c, `UPDATE stores SET "companyId" = $1 WHERE id = $2`, [w.d.companyB.id, w.d.store1.id], /row-level security|immutable/);
    });
    expect((await admin.employee.findUniqueOrThrow({ where: { id: w.d.empB.id } })).name).toBe("別法人 花子");
    expect(await admin.payrollRun.count({ where: { companyId: w.d.companyB.id } })).toBe(1);
  });

  it("監査ログは追記のみ: アプリ通常ロールは監査ログを更新・削除できない。出力記録も同様", async () => {
    await seedBusyWorld();
    await asTenant(w.d.companyA.id, w.d.users.payA.id, async (c) => {
      const ins = await c.query(
        `INSERT INTO audit_logs (id, "companyId", "userId", action) VALUES ('probe-1', $1, $2, 'probe') RETURNING id`,
        [w.d.companyA.id, w.d.users.payA.id]
      );
      expect(ins.rowCount).toBe(1);
      await denied(c, `UPDATE audit_logs SET action = 'x'`, [], /permission denied/);
      await denied(c, `DELETE FROM audit_logs`, [], /permission denied/);
      await denied(c, `UPDATE payroll_outputs SET checksum = 'x'`, [], /permission denied/);
      await denied(c, `DELETE FROM payroll_outputs`, [], /permission denied/);
      // 他法人の利用者を操作者にした監査は書けない(同法人検査)
      await denied(c, `INSERT INTO audit_logs (id, "companyId", "userId", action) VALUES ('probe-2', $1, $2, 'probe')`, [w.d.companyA.id, w.d.users.payB.id], /cross-company/);
    });
  });
});

describe("旧給与アプリ(legacy schema)と法人コンテキストの相互隔離", () => {
  it("TALMOの法人コンテキストからは legacy の表が0行で書込も拒否。旧管理者の接続(法人コンテキスト無し)からはTALMOの表が0行", async () => {
    await admin.legacyUser.create({ data: { loginId: "legacy-1", name: "旧管理者", passwordHash: "x", role: "admin" } });
    await admin.legacyEmployee.create({ data: { name: "旧従業員", nameNormalized: "旧従業員" } });
    await seedBusyWorld();
    await asTenant(w.d.companyA.id, w.d.users.payA.id, async (c) => {
      for (const t of ["users", "employees", "audit_logs", "payroll_records", "payroll_imports", "payroll_snapshots", "employee_monthly_deductions"]) {
        expect((await c.query(`SELECT count(*)::int AS n FROM legacy."${t}"`)).rows[0].n, `legacy.${t}`).toBe(0);
      }
      await denied(c, `INSERT INTO legacy.employees (id, name, "nameNormalized", "updatedAt") VALUES ('z','z','z',now())`, [], /row-level security/);
    });
    await withClient("app", async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM legacy.employees`)).rows[0].n).toBe(1);
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM payroll_runs`)).rows[0].n).toBe(0);
    });
  });

  it("loginId は legacy と TALMO を通して一意(どちら側からでも重複登録できない)", async () => {
    await admin.legacyUser.create({ data: { loginId: "shared-login", name: "旧", passwordHash: "x", role: "admin" } });
    await expect(
      admin.user.create({ data: { loginId: "shared-login", name: "新", passwordHash: "x", role: "employee", companyId: w.d.companyA.id } })
    ).rejects.toThrow(/loginId already in use|Unique constraint|23505/);
    await expect(admin.legacyUser.create({ data: { loginId: "emp-a1", name: "旧2", passwordHash: "x", role: "admin" } })).rejects.toThrow(
      /loginId already in use|Unique constraint|23505/
    );
  });
});

describe("認証用の読取(RLSを越える唯一の経路)", () => {
  it("find_user_by_login / find_user_by_id は1件だけ返す。表への直接SELECTは法人コンテキスト無しでは0行", async () => {
    await withClient("app", async (c) => {
      const one = await c.query(`SELECT * FROM app_auth.find_user_by_login($1)`, ["pay-b"]);
      expect(one.rows).toHaveLength(1);
      expect(one.rows[0]).toMatchObject({ id: w.d.users.payB.id, companyId: w.d.companyB.id, role: "payroll" });
      expect((await c.query(`SELECT * FROM app_auth.find_user_by_login($1)`, ["nobody"])).rows).toHaveLength(0);
      expect((await c.query(`SELECT * FROM app_auth.find_user_by_id($1)`, [w.d.users.payA.id])).rows).toHaveLength(1);
      expect((await c.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n).toBe(0);
    });
  });
});

describe("親子の法人不一致をDBが保存させない(管理ロールでも拒否 = アプリの経路に依らない)", () => {
  const A = () => w.d.companyA.id;
  const B = () => w.d.companyB.id;

  it("複合外部キー: 別法人の親を指す子は作れない(所属・店長・シフト・勤怠・給与・従業員紐付け)", async () => {
    const period = await admin.shiftPeriod.create({ data: { companyId: A(), storeId: w.d.store1.id, startDate: "2026-12-01", endDate: "2026-12-31" } });
    const closeA = await admin.attendanceClose.create({ data: { companyId: A(), storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31", closedById: w.d.users.mgr1.id } });
    const runA = await admin.payrollRun.create({ data: { companyId: A(), targetMonth: MONTH, version: 1, payDate: PAY_DATE } });
    const fk = { code: "P2003" };
    const t = new Date();
    await expect(admin.employeeStore.create({ data: { companyId: B(), employeeId: w.d.emp1.id, storeId: w.d.storeB.id } })).rejects.toMatchObject(fk);
    await expect(admin.storeManager.create({ data: { companyId: B(), userId: w.d.users.mgrB.id, storeId: w.d.store1.id } })).rejects.toMatchObject(fk);
    await expect(admin.fixedShift.create({ data: { companyId: A(), employeeId: w.d.empB.id, storeId: w.d.store1.id, weekday: 2, startTime: "09:00", endTime: "18:00" } })).rejects.toMatchObject(fk);
    await expect(admin.shiftPeriod.create({ data: { companyId: B(), storeId: w.d.store1.id, startDate: "2027-01-01", endDate: "2027-01-31" } })).rejects.toMatchObject(fk);
    await expect(admin.shiftPreference.create({ data: { companyId: A(), periodId: period.id, employeeId: w.d.empB.id, date: "2026-12-02", kind: "off" } })).rejects.toMatchObject(fk);
    await expect(admin.shiftAssignment.create({ data: { companyId: A(), periodId: period.id, storeId: w.d.storeB.id, employeeId: w.d.emp1.id, date: "2026-12-02", startAt: t, endAt: t } })).rejects.toMatchObject(fk);
    await expect(admin.shiftAssignment.create({ data: { companyId: B(), periodId: period.id, storeId: w.d.storeB.id, employeeId: w.d.empB.id, date: "2026-12-02", startAt: t, endAt: t } })).rejects.toMatchObject(fk);
    await expect(admin.shiftPublication.create({ data: { companyId: B(), periodId: period.id, version: 1, snapshotJson: "[]", publishedById: w.d.users.mgrB.id } })).rejects.toMatchObject(fk);
    await expect(admin.timeEvent.create({ data: { companyId: A(), employeeId: w.d.empB.id, storeId: w.d.store1.id, type: "clock_in", workDate: "2026-12-02", occurredAt: t, requestKey: "k-12345678" } })).rejects.toMatchObject(fk);
    await expect(admin.attendanceCorrection.create({ data: { companyId: A(), employeeId: w.d.emp1.id, storeId: w.d.storeB.id, workDate: "2026-12-02", reason: "x" } })).rejects.toMatchObject(fk);
    await expect(admin.attendanceClose.create({ data: { companyId: B(), storeId: w.d.store1.id, periodStart: "2027-01-01", periodEnd: "2027-01-31", closedById: w.d.users.mgrB.id } })).rejects.toMatchObject(fk);
    await expect(admin.attendanceRecord.create({ data: { companyId: B(), closeId: closeA.id, employeeId: w.d.empB.id, storeId: w.d.storeB.id, workDate: "2026-12-02", startAt: t, endAt: t } })).rejects.toMatchObject(fk);
    await expect(admin.payTerm.create({ data: { companyId: B(), employeeId: w.d.emp1.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1 } })).rejects.toMatchObject(fk);
    await expect(admin.monthlyOvertimeInput.create({ data: { companyId: A(), employeeId: w.d.empB.id, targetMonth: MONTH, amount: 1, decidedById: w.d.users.payA.id } })).rejects.toMatchObject(fk);
    await expect(admin.deductionDecision.create({ data: { companyId: B(), employeeId: w.d.emp1.id, targetMonth: MONTH, kind: "incomeTax", state: "confirmed_zero", decidedById: w.d.users.payB.id } })).rejects.toMatchObject(fk);
    await expect(admin.payrollRunLine.create({ data: { companyId: B(), runId: runA.id, employeeId: w.d.empB.id, employeeName: "x", payType: "hourly" } })).rejects.toMatchObject(fk);
    await expect(admin.payrollOutput.create({ data: { companyId: B(), runId: runA.id, kind: "payslip_zip", lineCount: 1, totalAmount: 1, checksum: "x", createdById: w.d.users.payB.id } })).rejects.toMatchObject(fk);
    // 利用者の本人従業員は同じ法人に限る
    const freeB = await admin.employee.create({ data: { companyId: B(), name: "未紐付け", nameNormalized: "未紐付け" } });
    await expect(admin.user.update({ where: { id: w.d.users.payA.id }, data: { employeeId: freeB.id } })).rejects.toMatchObject(fk);
    expect(await admin.shiftAssignment.count()).toBe(0);
    expect(await admin.employeeStore.count({ where: { storeId: w.d.storeB.id, employeeId: w.d.emp1.id } })).toBe(0);
  });

  it("同法人検査トリガー: 外部キーを張らない参照(操作者・従業員)が別法人・存在しない行を指す保存は拒否される", async () => {
    const period = await admin.shiftPeriod.create({ data: { companyId: A(), storeId: w.d.store1.id, startDate: "2026-12-01", endDate: "2026-12-31" } });
    const runA = await admin.payrollRun.create({ data: { companyId: A(), targetMonth: MONTH, version: 1, payDate: PAY_DATE } });
    const bad = /cross-company/;
    await expect(admin.shiftChangeLog.create({ data: { companyId: A(), periodId: period.id, actorId: w.d.users.mgrB.id, action: "create" } })).rejects.toThrow(bad);
    await expect(admin.shiftChangeLog.create({ data: { companyId: A(), periodId: period.id, actorId: w.d.users.mgr1.id, action: "create", employeeId: w.d.empB.id } })).rejects.toThrow(bad);
    await expect(admin.shiftChangeLog.create({ data: { companyId: A(), periodId: period.id, actorId: "no-such-user", action: "create" } })).rejects.toThrow(bad);
    await expect(admin.payRule.create({ data: { companyId: A(), updatedById: w.d.users.payB.id } })).rejects.toThrow(bad);
    await expect(admin.holidayDate.create({ data: { companyId: A(), date: "2026-12-29", kind: "legal", createdById: w.d.users.payB.id } })).rejects.toThrow(bad);
    await expect(admin.payrollRunLine.create({ data: { companyId: A(), runId: runA.id, employeeId: w.d.empB.id, employeeName: "x", payType: "hourly" } })).rejects.toThrow(bad);
    await expect(admin.payrollOutput.create({ data: { companyId: A(), runId: runA.id, kind: "payslip_zip", lineCount: 1, totalAmount: 1, checksum: "x", createdById: w.d.users.payB.id } })).rejects.toThrow(bad);
    await expect(admin.auditLog.create({ data: { companyId: A(), userId: w.d.users.payB.id, action: "x" } })).rejects.toThrow(bad);
    await expect(admin.payrollRun.create({ data: { companyId: A(), targetMonth: "2027-01", version: 1, payDate: "2027-01-25", finalizedById: w.d.users.payB.id } })).rejects.toThrow(bad);
    // 同じ法人の参照は通る
    await expect(admin.shiftChangeLog.create({ data: { companyId: A(), periodId: period.id, actorId: w.d.users.mgr1.id, action: "create", employeeId: w.d.emp1.id } })).resolves.toBeTruthy();
  });

  it("companyId は作成後に変えられない(行の付け替え・親だけ法人を変えて子とずらす操作を拒否)", async () => {
    await expect(admin.employee.update({ where: { id: w.d.emp1.id }, data: { companyId: B() } })).rejects.toThrow(/immutable|Foreign key|constraint/i);
    await expect(admin.store.update({ where: { id: w.d.store1.id }, data: { companyId: B() } })).rejects.toThrow(/immutable|Foreign key|constraint/i);
    await expect(admin.payRule.update({ where: { companyId: A() }, data: { companyId: B() } })).rejects.toThrow(/immutable|Foreign key|constraint|Unique/i);
    expect((await admin.employee.findUniqueOrThrow({ where: { id: w.d.emp1.id } })).companyId).toBe(A());
    // 空の法人IDは保存できない
    await expect(
      admin.$executeRawUnsafe(`INSERT INTO stores (id, "companyId", name) VALUES ('s-empty', '', 'x')`)
    ).rejects.toThrow();
  });

  it("アプリの作成経路(サービス)も、別法人の店舗・従業員を指定した作成を拒否する(アプリ検証 + DB制約の二重)", async () => {
    // 店長Aが法人Bの店舗に期間を作る → 店舗が見えず403/404
    await expect(
      import("@/lib/talmo/services/shift").then((s) => s.createPeriod(db, w.mgr1, { storeId: w.d.storeB.id, startDate: "2026-12-01", endDate: "2026-12-31" }))
    ).rejects.toMatchObject({ status: 403 });
    expect(await admin.shiftPeriod.count()).toBe(0);
  });
});

describe("従業員ごとの法定休日(employee_legal_holidays)の書込・読取ポリシー", () => {
  const rls = /row-level security/;
  const INS = `INSERT INTO employee_legal_holidays (id, "companyId", "employeeId", date, "createdById") VALUES ($1, $2, $3, $4, $5)`;
  const ins = (c: Client, id: string, companyId: string, employeeId: string, date: string, createdById: string) => c.query(INS, [id, companyId, employeeId, date, createdById]);
  const insDenied = (c: Client, id: string, companyId: string, employeeId: string, date: string, createdById: string) => denied(c, INS, [id, companyId, employeeId, date, createdById], rls);

  it("追加は検証済みの給与担当か、本人の主所属店舗の店長だけ。作成者は本人の利用者、対象は在籍中のスタッフに限る。更新はできない", async () => {
    const A = w.d.companyA.id;
    const u = w.d.users;
    // 本店の店長 → 本店が主所属の二郎
    await asTenant(A, u.mgr1.id, async (c) => {
      await ins(c, "ok1", A, w.d.emp2.id, "2026-12-13", u.mgr1.id);
      await insDenied(c, "x1", A, w.d.emp2.id, "2026-12-14", u.payA.id); // 作成者のなりすまし
      await insDenied(c, "x2", A, w.d.emp3.id, "2026-12-14", u.mgr1.id); // 他店舗が主所属
      await denied(c, `UPDATE employee_legal_holidays SET date = '2026-12-20'`, [], /permission denied/); // 更新権限なし
    });
    // 応援先の店長は、主所属が別店舗のスタッフを指定できない(自店が主所属なら可)
    await asTenant(A, u.mgr2.id, async (c) => {
      await insDenied(c, "x3", A, w.d.emp1.id, "2026-12-14", u.mgr2.id);
      await ins(c, "ok2", A, w.d.emp3.id, "2026-12-14", u.mgr2.id);
    });
    // 給与担当は法人内の誰にでも。別法人の給与担当・店長、本人は不可
    await asTenant(A, u.payA.id, async (c) => { await ins(c, "ok3", A, w.d.emp1.id, "2026-12-13", u.payA.id); });
    await asTenant(w.d.companyB.id, u.payB.id, async (c) => { await insDenied(c, "x4", A, w.d.emp1.id, "2026-12-14", u.payB.id); });
    await asTenant(w.d.companyB.id, u.mgrB.id, async (c) => { await insDenied(c, "x5", A, w.d.emp1.id, "2026-12-14", u.mgrB.id); });
    await asTenant(A, u.uEmp2.id, async (c) => { await insDenied(c, "x6", A, w.d.emp2.id, "2026-12-14", u.uEmp2.id); });
    // 退職者への追加は不可(在籍中のみ)
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned" } });
    await asTenant(A, u.payA.id, async (c) => { await insDenied(c, "x7", A, w.d.emp4.id, "2026-12-14", u.payA.id); });
  });

  it("削除も同じ主体だけ(応援先の店長・本人は0行)。読取は給与担当・本人・所属店舗の店長に限る。別法人からは見えない", async () => {
    const A = w.d.companyA.id;
    const u = w.d.users;
    await admin.employeeLegalHoliday.createMany({ data: [
      { companyId: A, employeeId: w.d.emp1.id, date: "2026-12-13", createdById: u.payA.id },
      { companyId: A, employeeId: w.d.emp2.id, date: "2026-12-13", createdById: u.payA.id },
      { companyId: A, employeeId: w.d.emp3.id, date: "2026-12-13", createdById: u.payA.id },
    ] });
    const visible = async (c: Client) => (await c.query(`SELECT "employeeId" FROM employee_legal_holidays`)).rows.map((x) => x.employeeId as string).sort();
    const del = async (c: Client, employeeId: string) => (await c.query(`DELETE FROM employee_legal_holidays WHERE "employeeId" = $1`, [employeeId])).rowCount;
    await asTenant(A, u.payA.id, async (c) => { expect(await visible(c)).toEqual([w.d.emp1.id, w.d.emp2.id, w.d.emp3.id].sort()); });
    await asTenant(A, u.uEmp2.id, async (c) => { expect(await visible(c)).toEqual([w.d.emp2.id]); expect(await del(c, w.d.emp2.id)).toBe(0); });
    // 本店の店長: 本店所属(一郎=主・二郎)だけ。三郎(駅前店のみ)は見えない
    await asTenant(A, u.mgr1.id, async (c) => { expect(await visible(c)).toEqual([w.d.emp1.id, w.d.emp2.id].sort()); expect(await del(c, w.d.emp2.id)).toBe(1); });
    // 駅前店の店長: 駅前店に所属する一郎(応援)・三郎を読める。一郎(主所属は本店)の指定は消せず、三郎は消せる
    await asTenant(A, u.mgr2.id, async (c) => {
      expect(await visible(c)).toEqual([w.d.emp1.id, w.d.emp3.id].sort());
      expect(await del(c, w.d.emp1.id)).toBe(0);
      expect(await del(c, w.d.emp3.id)).toBe(1);
    });
    await asTenant(w.d.companyB.id, u.payB.id, async (c) => { expect(await visible(c)).toEqual([]); expect(await del(c, w.d.emp1.id)).toBe(0); });
    expect(await admin.employeeLegalHoliday.count()).toBe(3); // 各試行は巻き戻し済み
  });

  it("app ロールは SELECT/INSERT/DELETE のみで UPDATE 権限なし", async () => {
    await withClient("admin", async (c) => {
      const r = await c.query(`SELECT has_table_privilege('talmo_app', 'public.employee_legal_holidays', 'SELECT,INSERT,DELETE') AS ok, has_any_column_privilege('talmo_app', 'public.employee_legal_holidays', 'UPDATE') AS upd`);
      expect(r.rows[0]).toEqual({ ok: true, upd: false });
    });
  });
});
