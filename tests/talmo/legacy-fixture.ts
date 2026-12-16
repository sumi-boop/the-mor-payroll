/**
 * 旧給与アプリ(SQLite)の架空フィクスチャを作る試験用ヘルパー。実データ・実氏名は使わない。
 * 試験の中でだけ書込可能な node:sqlite を使う(移行ツール本体は読み取り専用でしか開かない)。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { LEGACY_COLUMNS } from "../../scripts/lib/legacy-migration";
import { LEGACY_TABLES } from "../../scripts/lib/managed-db";

type Row = Record<string, string | number | null>;

const NULLABLE: Record<string, string[]> = {
  employees: ["kana", "employeeNumber", "postalCode", "address", "birthDate", "hireDate", "resignDate", "standardMonthlyRemuneration", "standardBaseSalary", "standardCommuteAllowance", "standardIncentive", "bankInfo", "remarks"],
  employee_monthly_deductions: ["otherDeductionLabel", "remarks"],
  payroll_records: ["importId", "otherDeductionLabel", "remarks", "confirmedAt", "confirmedById", "pdfGeneratedAt"],
  audit_logs: ["userId", "targetType", "targetId", "detail", "ipAddress"],
};

/** ログに出てはいけない値(出力に現れないことを試験で確認する) */
export const SENTINELS = ["SENTINEL-PASSWORD-HASH", "SENTINEL-BANK-INFO", "SENTINEL-EMPLOYEE-NAME", "sentinel-login-id", "SENTINEL-RAW-CSV"];

export const BASE_MS = 1_760_000_000_000; // 2025-10-09T08:53:20.000Z
export const NEGATIVE_BIRTH_MS = -473_385_600_000; // 1955-01-01T00:00:00.000Z(1970年より前)

function sqliteType(kind: string) {
  return kind === "t" ? "TEXT" : "INTEGER";
}

export function defaultRow(table: string, overrides: Row): Row {
  const row: Row = {};
  for (const [name, kind] of LEGACY_COLUMNS[table as (typeof LEGACY_TABLES)[number]]) {
    if (NULLABLE[table]?.includes(name)) row[name] = null;
    else row[name] = kind === "t" ? "v" : kind === "d" ? BASE_MS : 0;
  }
  return { ...row, ...overrides };
}

export interface Fixture {
  dir: string;
  file: string;
  sha256: string;
}

export const sha256Of = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

export function openWritable(file: string) {
  const req = createRequire(path.join(process.cwd(), "package.json"));
  const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): unknown }; close(): void } };
  return new DatabaseSync(file);
}

/** 7表を作って架空データを入れる。orphan=true なら外部キー違反の行を1つ混ぜる */
export function buildFixture(opts: { orphan?: boolean } = {}): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-legacy-"));
  const file = path.join(dir, "legacy-backup.sqlite");
  const db = openWritable(file);
  const fks: Record<string, string> = {
    employee_monthly_deductions: `, FOREIGN KEY ("employeeId") REFERENCES employees(id)`,
    payroll_imports: `, FOREIGN KEY ("importedById") REFERENCES users(id)`,
    payroll_records: `, FOREIGN KEY ("employeeId") REFERENCES employees(id), FOREIGN KEY ("importId") REFERENCES payroll_imports(id), FOREIGN KEY ("confirmedById") REFERENCES users(id)`,
    payroll_snapshots: `, FOREIGN KEY ("payrollRecordId") REFERENCES payroll_records(id), FOREIGN KEY ("createdById") REFERENCES users(id)`,
    audit_logs: `, FOREIGN KEY ("userId") REFERENCES users(id)`,
  };
  for (const t of LEGACY_TABLES) {
    const cols = LEGACY_COLUMNS[t].map(([n, k]) => `"${n}" ${sqliteType(k)}${n === "id" ? " PRIMARY KEY" : ""}`).join(", ");
    db.exec(`CREATE TABLE "${t}" (${cols}${fks[t] ?? ""})`);
  }
  const insert = (table: string, overrides: Row) => {
    const row = defaultRow(table, overrides);
    const names = Object.keys(row);
    db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map((n) => row[n]));
  };

  insert("users", { id: "u1", loginId: "sentinel-login-id", name: "SENTINEL-EMPLOYEE-NAME", passwordHash: "SENTINEL-PASSWORD-HASH", role: "admin", isActive: 1, createdAt: BASE_MS });
  insert("users", { id: "u2", loginId: "sentinel-login-id-2", name: "n2", passwordHash: "h2", role: "admin", isActive: 0, createdAt: "2026-01-02 03:04:05" /* 文字列の日時(UTC扱い) */ });

  insert("employees", { id: "e1", name: "SENTINEL-EMPLOYEE-NAME", nameNormalized: "n1", employeeNumber: "001", birthDate: NEGATIVE_BIRTH_MS, hireDate: BASE_MS, bankInfo: "SENTINEL-BANK-INFO", socialInsurance: 1, standardBaseSalary: 200000, createdAt: BASE_MS + 1, updatedAt: BASE_MS + 2 });
  insert("employees", { id: "e2", name: "n2", nameNormalized: "n2", employeeNumber: "002", status: "resigned", resignDate: BASE_MS + 86_400_000 });
  insert("employees", { id: "e3", name: "n3", nameNormalized: "n3" });

  insert("employee_monthly_deductions", { id: "d1", employeeId: "e1", targetMonth: "2026-10", healthInsurance: 9000, pensionInsurance: 16000, residentTaxConfirmed: 1 });
  insert("employee_monthly_deductions", { id: "d2", employeeId: "e1", targetMonth: "2026-11", healthInsurance: 9000 });
  insert("employee_monthly_deductions", { id: "d3", employeeId: "e2", targetMonth: "2026-10", otherDeductionLabel: "ラベル" });

  insert("payroll_imports", { id: "i1", targetMonth: "2026-10", payDate: BASE_MS, fileName: "oct.csv", fileSize: 100, encoding: "utf-8", rowCount: 2, importedById: "u1", rawCsvJson: "SENTINEL-RAW-CSV", status: "completed" });
  insert("payroll_imports", { id: "i2", targetMonth: "2026-11", payDate: BASE_MS + 2_592_000_000, fileName: "nov.csv", fileSize: 120, encoding: "shift_jis", rowCount: 2, importedById: "u1", rawCsvJson: "[]", status: "completed" });

  // 受入基準の月別合計(下の EXPECTED_MONTHS と一致する)
  const rec = (id: string, emp: string, imp: string, month: string, work: number, pay: number, ded: number, net: number, confirmed: 0 | 1) =>
    insert("payroll_records", {
      id, employeeId: emp, importId: imp, targetMonth: month, payDate: BASE_MS, workMinutes: work, totalPayment: pay, totalDeduction: ded, netPayment: net,
      isConfirmed: confirmed, confirmedAt: confirmed ? BASE_MS + 5 : null, confirmedById: confirmed ? "u1" : null, createdAt: BASE_MS + 10, updatedAt: BASE_MS + 11,
    });
  rec("r1", "e1", "i1", "2026-10", 9600, 150000, 20000, 130000, 1);
  rec("r2", "e2", "i1", "2026-10", 4800, 70000, 8000, 62000, 0);
  rec("r3", "e1", "i2", "2026-11", 10000, 160000, 21000, 139000, 1);
  rec("r4", "e2", "i2", "2026-11", 5000, 75000, 9000, 66000, 1);

  insert("payroll_snapshots", { id: "s1", payrollRecordId: "r1", targetMonth: "2026-10", employeeId: "e1", snapshotJson: "{}", reason: "confirm", createdById: "u1" });
  insert("payroll_snapshots", { id: "s2", payrollRecordId: "r3", targetMonth: "2026-11", employeeId: "e1", snapshotJson: "{}", reason: "confirm", createdById: "u1" });
  insert("payroll_snapshots", { id: "s3", payrollRecordId: "r4", targetMonth: "2026-11", employeeId: "e2", snapshotJson: "{}", reason: "pdf", createdById: "u1" });

  for (let i = 1; i <= 5; i++) insert("audit_logs", { id: `a${i}`, userId: i % 2 ? "u1" : null, action: "login", createdAt: BASE_MS + i * 1000 });

  if (opts.orphan) {
    db.exec("PRAGMA foreign_keys = OFF");
    insert("employee_monthly_deductions", { id: "dx", employeeId: "missing-employee", targetMonth: "2026-12" });
  }
  db.close();
  return { dir, file, sha256: sha256Of(file) };
}

export const EXPECTED_COUNTS = { users: 2, employees: 3, employee_monthly_deductions: 3, payroll_imports: 2, payroll_records: 4, payroll_snapshots: 3, audit_logs: 5 };

export const EXPECTED_MONTHS = [
  { month: "2026-10", records: 2, workMinutes: "14400", totalPayment: "220000", totalDeduction: "28000", netPayment: "192000", confirmed: 1, transferTotal: "130000" },
  { month: "2026-11", records: 2, workMinutes: "15000", totalPayment: "235000", totalDeduction: "30000", netPayment: "205000", confirmed: 2, transferTotal: "205000" },
];
