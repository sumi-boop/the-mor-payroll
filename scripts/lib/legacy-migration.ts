/**
 * 旧給与アプリ(SQLite)7表 → PostgreSQL legacy スキーマ への一回限りの移行と、その検証。
 *
 * 安全設計:
 *  - 移行元は Node 組込みの node:sqlite を読み取り専用で開く(依存ライブラリなし)。
 *    パスと期待SHA-256は必須。ハッシュ不一致・-wal/-journal の残存・読込中の変化は停止。読込の前後でハッシュを再計算する。
 *    (SQLiteのネイティブ/アダプタ系パッケージは導入しない。phase-b-static.test.ts の「SQLiteを残さない」検査は維持)
 *  - 移行先は legacy スキーマの7表だけ。接続ロールは talmo_batch(NOBYPASSRLS)でなければ停止。public(TALMO)表には一切触れない。
 *  - 既定は dry-run。適用には --apply と、移行元ハッシュ・接続先に結び付いた確認値が必要。
 *  - 1つのトランザクションで、外部キーの親→子の順に読み込み、ID・時刻をそのまま保存する。移行先が空でなければ停止。
 *  - 移行元と移行先を、表ごとの件数・行内容のダイジェスト・月別の給与合計で厳密比較し、1つでも違えばROLLBACK。
 *  - 出力は件数と月別合計だけ。氏名・金額の明細・銀行情報・接続URL・パスワードは出さない。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { Client } from "pg";
import { BATCH_ROLE, LEGACY_TABLES, describeTarget, parseTarget, redact, secretsOf, type Target } from "./managed-db";

type Col = readonly [name: string, kind: "t" | "i" | "b" | "d"];
type LegacyTable = (typeof LEGACY_TABLES)[number];

const T = (n: string): Col => [n, "t"];
const I = (n: string): Col => [n, "i"];
const B = (n: string): Col => [n, "b"];
const D = (n: string): Col => [n, "d"];

/** 列定義(prisma/schema.prisma の legacy モデルと一致。移行先との一致は preflightDestination が毎回検査する) */
export const LEGACY_COLUMNS: Record<LegacyTable, readonly Col[]> = {
  users: [T("id"), T("loginId"), T("name"), T("passwordHash"), T("role"), B("isActive"), D("createdAt"), D("updatedAt")],
  employees: [
    T("id"), T("name"), T("nameNormalized"), T("kana"), T("employeeNumber"), T("postalCode"), T("address"), D("birthDate"), D("hireDate"), D("resignDate"),
    T("status"), T("payType"), B("socialInsurance"), B("careInsurance"), B("employmentInsurance"), I("standardMonthlyRemuneration"), B("dependentFormSubmitted"),
    I("dependentCount"), T("taxWithholdingType"), T("employmentType"), I("standardBaseSalary"), I("standardCommuteAllowance"), I("standardIncentive"),
    T("bankInfo"), T("remarks"), D("createdAt"), D("updatedAt"),
  ],
  employee_monthly_deductions: [
    T("id"), T("employeeId"), T("targetMonth"), I("healthInsurance"), I("careInsurance"), I("pensionInsurance"), I("employmentInsurance"), I("incomeTax"),
    I("residentTax"), I("otherDeduction"), T("otherDeductionLabel"), T("remarks"), B("residentTaxConfirmed"), B("socialInsuranceConfirmed"), B("incomeTaxConfirmed"),
    D("createdAt"), D("updatedAt"),
  ],
  payroll_imports: [T("id"), T("targetMonth"), D("payDate"), T("fileName"), I("fileSize"), T("encoding"), I("rowCount"), T("importedById"), T("rawCsvJson"), T("status"), D("createdAt")],
  payroll_records: [
    T("id"), T("employeeId"), T("importId"), T("targetMonth"), D("payDate"), I("workDays"), I("workMinutes"), I("overtimeMinutes"), I("nightMinutes"), I("hourlyWage"),
    I("baseSalary"), I("overtimeAllowance"), I("nightAllowance"), I("commuteAllowance"), I("otherAllowance"), I("totalAllowanceCsv"), I("totalPayment"),
    B("amountMismatch"), B("amountMismatchAck"), I("amountMismatchDiff"), I("healthInsurance"), I("careInsurance"), I("pensionInsurance"), I("employmentInsurance"),
    I("incomeTax"), I("residentTax"), I("otherDeduction"), T("otherDeductionLabel"), I("totalDeduction"), I("netPayment"), T("remarks"), B("isConfirmed"),
    D("confirmedAt"), T("confirmedById"), D("pdfGeneratedAt"), D("createdAt"), D("updatedAt"),
  ],
  payroll_snapshots: [T("id"), T("payrollRecordId"), T("targetMonth"), T("employeeId"), T("snapshotJson"), T("reason"), T("createdById"), D("createdAt")],
  audit_logs: [T("id"), T("userId"), T("action"), T("targetType"), T("targetId"), T("detail"), T("ipAddress"), D("createdAt")],
};

export const LEGACY_ACK_ENV = "TALMO_LEGACY_MIGRATION_ACK";
export const legacyAck = (t: Target, sha256: string) => `MIGRATE-TALMO-LEGACY-SQLITE:${describeTarget(t)}:${sha256.slice(0, 12)}`;

// ---------------------------------------------------------------------------
// 値の変換(移行元→移行先。書込と比較で同じ関数を使う)
// ---------------------------------------------------------------------------

type Val = string | number | boolean | null;

function toText(v: unknown, ctx: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  throw new Error(`${ctx}: 文字列でない値があります(${typeof v})`);
}
function toInt(v: unknown, ctx: string): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "bigint" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || Math.abs(n) > 2147483647) throw new Error(`${ctx}: 整数(int4)でない値があります`);
  return n;
}
function toBool(v: unknown, ctx: string): boolean | null {
  if (v === null || v === undefined) return null;
  if (v === 1 || v === true || v === "1" || (typeof v === "bigint" && v === BigInt(1))) return true;
  if (v === 0 || v === false || v === "0" || (typeof v === "bigint" && v === BigInt(0))) return false;
  throw new Error(`${ctx}: 真偽値でない値があります`);
}
const TS_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/;
/** Prismaのsqlite既定(UNIXエポックms)と、ISO/`YYYY-MM-DD HH:MM:SS`(UTC扱い)の両方を受ける。出力は 'YYYY-MM-DD HH:MM:SS.mmm' */
export function toTimestamp(v: unknown, ctx: string): string | null {
  if (v === null || v === undefined) return null;
  let ms: number;
  if (typeof v === "number" || typeof v === "bigint") ms = Math.trunc(Number(v));
  else if (typeof v === "string" && TS_RE.test(v)) {
    const hasTz = /(Z|[+-]\d{2}:?\d{2})$/.test(v);
    const s = v.replace(" ", "T");
    ms = Date.parse(hasTz ? s : `${s.length === 10 ? `${s}T00:00:00` : s}Z`);
  } else throw new Error(`${ctx}: 日時として解釈できない値があります`);
  if (!Number.isFinite(ms)) throw new Error(`${ctx}: 日時として解釈できない値があります`);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) throw new Error(`${ctx}: 日時の範囲外の値があります`);
  return d.toISOString().replace("T", " ").replace("Z", "");
}

export function convertRow(table: LegacyTable, raw: Record<string, unknown>): Val[] {
  return LEGACY_COLUMNS[table].map(([name, kind]) => {
    const ctx = `${table}.${name}`;
    switch (kind) {
      case "t": return toText(raw[name], ctx);
      case "i": return toInt(raw[name], ctx);
      case "b": return toBool(raw[name], ctx);
      case "d": return toTimestamp(raw[name], ctx);
    }
  });
}

// ---------------------------------------------------------------------------
// 集計(件数・行ダイジェスト・月別合計)
// ---------------------------------------------------------------------------

export interface MonthTotals {
  month: string;
  records: number;
  workMinutes: string;
  totalPayment: string;
  totalDeduction: string;
  netPayment: string;
  confirmed: number;
  transferTotal: string;
}
export interface Summary {
  counts: Record<string, number>;
  digests: Record<string, string>;
  months: MonthTotals[];
}

const COL_IDX = (t: LegacyTable, n: string) => LEGACY_COLUMNS[t].findIndex(([c]) => c === n);
const rowHash = (vals: Val[]) => crypto.createHash("sha256").update(JSON.stringify(vals)).digest("hex");
const digestOf = (hashes: string[]) => crypto.createHash("sha256").update([...hashes].sort().join("\n")).digest("hex");

/** 全7表の行ダイジェストを1つにまとめたSHA-256(復元不能。証跡・マーカー用) */
export const combinedDigest = (s: Summary) => digestOf(LEGACY_TABLES.map((t) => s.digests[t]));

function summarize(rows: Record<LegacyTable, Val[][]>): Summary {
  const counts: Record<string, number> = {};
  const digests: Record<string, string> = {};
  for (const t of LEGACY_TABLES) {
    counts[t] = rows[t].length;
    digests[t] = digestOf(rows[t].map(rowHash));
  }
  const ix = (n: string) => COL_IDX("payroll_records", n);
  const byMonth = new Map<string, { records: number; work: bigint; pay: bigint; ded: bigint; net: bigint; confirmed: number; transfer: bigint }>();
  for (const r of rows.payroll_records) {
    const m = r[ix("targetMonth")] as string;
    const zero = BigInt(0);
    const a = byMonth.get(m) ?? { records: 0, work: zero, pay: zero, ded: zero, net: zero, confirmed: 0, transfer: zero };
    a.records++;
    a.work += BigInt((r[ix("workMinutes")] as number | null) ?? 0);
    a.pay += BigInt((r[ix("totalPayment")] as number | null) ?? 0);
    a.ded += BigInt((r[ix("totalDeduction")] as number | null) ?? 0);
    const net = BigInt((r[ix("netPayment")] as number | null) ?? 0);
    a.net += net;
    if (r[ix("isConfirmed")] === true) {
      a.confirmed++;
      a.transfer += net; // 振込先一覧の合計 = 確定済み明細の差引支給額の合計(src/app/(app)/payroll/transfer-list/page.tsx と同じ定義)
    }
    byMonth.set(m, a);
  }
  const months = [...byMonth.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, a]) => ({ month, records: a.records, workMinutes: String(a.work), totalPayment: String(a.pay), totalDeduction: String(a.ded), netPayment: String(a.net), confirmed: a.confirmed, transferTotal: String(a.transfer) }));
  return { counts, digests, months };
}

export function compareSummaries(src: Summary, dst: Summary): string[] {
  const diffs: string[] = [];
  for (const t of LEGACY_TABLES) {
    if (src.counts[t] !== dst.counts[t]) diffs.push(`${t}: 件数 移行元 ${src.counts[t]} / 移行先 ${dst.counts[t]}`);
    if (src.digests[t] !== dst.digests[t]) diffs.push(`${t}: 行内容(ID・値・時刻)が一致しません`);
  }
  const key = (m: MonthTotals) => JSON.stringify(m);
  const a = new Map(src.months.map((m) => [m.month, m]));
  const b = new Map(dst.months.map((m) => [m.month, m]));
  for (const month of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(month);
    const y = b.get(month);
    if (!x || !y) diffs.push(`${month}: 月が片方にしかありません`);
    else if (key(x) !== key(y)) {
      for (const f of ["records", "workMinutes", "totalPayment", "totalDeduction", "netPayment", "confirmed", "transferTotal"] as const) {
        if (x[f] !== y[f]) diffs.push(`${month}: ${f} 移行元 ${x[f]} / 移行先 ${y[f]}`);
      }
    }
  }
  return diffs;
}

/** 人が読む出力(件数と月別合計のみ)。dual evidence で突き合わせるための総合ダイジェストを1行付ける */
export function formatSummary(s: Summary): string[] {
  const out = ["表ごとの件数:"];
  for (const t of LEGACY_TABLES) out.push(`  ${t.padEnd(30)} ${s.counts[t]}`);
  out.push("月別の給与合計 (month records workMinutes totalPayment totalDeduction netPayment confirmed transferTotal):");
  for (const m of s.months) out.push(`  ${m.month} ${m.records} ${m.workMinutes} ${m.totalPayment} ${m.totalDeduction} ${m.netPayment} ${m.confirmed} ${m.transferTotal}`);
  if (!s.months.length) out.push("  (給与明細なし)");
  out.push(`行内容の総合ダイジェスト(SHA-256。復元不能。2名の実行結果の突合用): ${digestOf(LEGACY_TABLES.map((t) => s.digests[t]))}`);
  return out;
}

// ---------------------------------------------------------------------------
// 移行元(SQLite)
// ---------------------------------------------------------------------------

export interface SqliteStmt { all(...p: unknown[]): Record<string, unknown>[] }
export interface SqliteDb { prepare(sql: string): SqliteStmt; close(): void }

export function openSqliteReadOnly(file: string): SqliteDb {
  // vite/vitest が組込みモジュール node:sqlite を解決できない場合があるため require 経由で読み込む
  const req = createRequire(path.join(process.cwd(), "package.json"));
  const mod = req("node:sqlite") as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => SqliteDb };
  return new mod.DatabaseSync(file, { readOnly: true });
}

export function sha256File(file: string): string {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

export interface SourceData {
  rows: Record<LegacyTable, Val[][]>;
  sha256: string;
  summary: Summary;
}

/** 移行元を検証して読む。ファイルは一切書き換えない */
export function readSource(sourcePath: string | undefined, expectedSha: string | undefined): SourceData {
  if (!sourcePath) throw new Error("--source は必須です");
  if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha)) throw new Error("--expect-sha256 は必須です(64桁の16進)");
  const file = path.resolve(sourcePath);
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error("移行元は通常のファイルである必要があります(シンボリックリンク不可)");
  for (const suffix of ["-wal", "-journal"]) {
    if (fs.existsSync(file + suffix) && fs.statSync(file + suffix).size > 0) {
      throw new Error(`移行元に ${suffix} が残っています。バックアップ時点で未反映の更新があるため使えません`);
    }
  }
  const before = sha256File(file);
  if (before !== expectedSha.toLowerCase()) throw new Error("移行元のSHA-256が --expect-sha256 と一致しません");

  const db = openSqliteReadOnly(file);
  const rows = {} as Record<LegacyTable, Val[][]>;
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== "ok") throw new Error("移行元の integrity_check に失敗しました");
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length) throw new Error(`移行元に外部キー違反が${fk.length}件あります`);
    for (const t of LEGACY_TABLES) {
      const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map((r) => String(r.name));
      if (!cols.length) throw new Error(`移行元に表 ${t} がありません`);
      const want = LEGACY_COLUMNS[t].map(([c]) => c);
      const missing = want.filter((c) => !cols.includes(c));
      const extra = cols.filter((c) => !want.includes(c));
      if (missing.length || extra.length) throw new Error(`移行元の表 ${t} の列が想定と違います(不足: ${missing.join(",") || "-"} / 余分: ${extra.join(",") || "-"})`);
      const raw = db.prepare(`SELECT ${want.map((c) => `"${c}"`).join(", ")} FROM "${t}"`).all();
      rows[t] = raw.map((r) => convertRow(t, r));
    }
    const sqliteTables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`).all().map((r) => String(r.name));
    const unknown = sqliteTables.filter((n) => !(LEGACY_TABLES as readonly string[]).includes(n) && n !== "_prisma_migrations");
    if (unknown.length) throw new Error(`移行元に7表以外のテーブルがあります(${unknown.join(", ")})。移行対象外のデータが失われないか確認してください`);
  } finally {
    db.close();
  }
  const after = sha256File(file);
  if (after !== before) throw new Error("読込中に移行元ファイルが変化しました");
  return { rows, sha256: before, summary: summarize(rows) };
}

// ---------------------------------------------------------------------------
// 移行先(PostgreSQL legacy スキーマ)
// ---------------------------------------------------------------------------

const PG_TYPE: Record<Col[1], string> = { t: "text", i: "integer", b: "boolean", d: "timestamp without time zone" };

export async function preflightDestination(c: Client): Promise<string[]> {
  const problems: string[] = [];
  const me = (await c.query(`SELECT r.rolname, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user`)).rows[0];
  if (me.rolname !== BATCH_ROLE) problems.push(`接続ロールが ${BATCH_ROLE} ではありません(最小権限のため ${BATCH_ROLE} で実行してください)`);
  if (me.rolsuper || me.rolbypassrls) problems.push("接続ロールがスーパーユーザーまたはBYPASSRLSです。移行は NOBYPASSRLS の talmo_batch で行います");
  const ctx = (await c.query(`SELECT nullif(current_setting('app.company_id', true), '') AS c`)).rows[0].c;
  if (ctx) problems.push("法人コンテキストが設定されています。旧データの移行は法人コンテキストの外で行います");
  const cols = await c.query(
    `SELECT table_name, column_name, data_type, datetime_precision FROM information_schema.columns WHERE table_schema = 'legacy' ORDER BY table_name, ordinal_position`,
  );
  for (const t of LEGACY_TABLES) {
    const have = cols.rows.filter((r) => r.table_name === t);
    const want = LEGACY_COLUMNS[t];
    const bad = want.filter(([n, k]) => {
      const h = have.find((r) => r.column_name === n);
      return !h || h.data_type !== PG_TYPE[k] || (k === "d" && h.datetime_precision !== 3);
    });
    if (have.length !== want.length || bad.length) problems.push(`移行先 legacy.${t} の列が Phase B のスキーマと一致しません`);
  }
  const pol = (await c.query(`SELECT count(*)::int AS n FROM pg_policy p JOIN pg_class k ON k.oid = p.polrelid JOIN pg_namespace n ON n.oid = k.relnamespace WHERE n.nspname = 'legacy' AND p.polname = 'legacy_batch_outside_tenant'`)).rows[0].n;
  if (pol !== LEGACY_TABLES.length) problems.push("legacy のバッチ用ポリシーがありません(migration 20261216000300 が未適用)");
  return problems;
}

async function destinationCounts(c: Client): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const t of LEGACY_TABLES) counts[t] = (await c.query(`SELECT count(*)::int AS n FROM legacy."${t}"`)).rows[0].n;
  return counts;
}

/** 移行先の内容を移行元と同じ形式で集計する(件数・行ダイジェスト・月別合計) */
export async function summarizeDestination(c: Client): Promise<Summary> {
  const rows = {} as Record<LegacyTable, Val[][]>;
  for (const t of LEGACY_TABLES) {
    const sel = LEGACY_COLUMNS[t].map(([n, k]) => (k === "d" ? `to_char("${n}", 'YYYY-MM-DD HH24:MI:SS.MS') AS "${n}"` : `"${n}"`)).join(", ");
    const res = await c.query({ text: `SELECT ${sel} FROM legacy."${t}"`, rowMode: "array" });
    rows[t] = res.rows as Val[][];
  }
  const s = summarize(rows);
  // 月別合計は SQL でも独立に計算して突き合わせる(JS集計とSQL集計の二重化)
  const agg = await c.query(
    `SELECT "targetMonth" AS month, count(*)::int AS records, coalesce(sum("workMinutes"),0)::text AS w, coalesce(sum("totalPayment"),0)::text AS p,
            coalesce(sum("totalDeduction"),0)::text AS d, coalesce(sum("netPayment"),0)::text AS n,
            count(*) FILTER (WHERE "isConfirmed")::int AS confirmed, coalesce(sum("netPayment") FILTER (WHERE "isConfirmed"),0)::text AS transfer
     FROM legacy.payroll_records GROUP BY "targetMonth" ORDER BY "targetMonth"`,
  );
  const sqlMonths: MonthTotals[] = agg.rows.map((r) => ({ month: r.month, records: r.records, workMinutes: r.w, totalPayment: r.p, totalDeduction: r.d, netPayment: r.n, confirmed: r.confirmed, transferTotal: r.transfer }));
  if (JSON.stringify(sqlMonths) !== JSON.stringify(s.months)) throw new Error("移行先の月別合計(SQL集計)と行読込の集計が一致しません");
  return s;
}

export interface MigrationOptions {
  sourcePath: string | undefined;
  expectSha256: string | undefined;
  destUrl: string | undefined;
  expectHost: string | undefined;
  expectDatabase: string | undefined;
  apply: boolean;
  ack: string | undefined;
  log: (line: string) => void;
  /** 試験用: 各表のINSERT直後に呼ばれる(失敗・改ざんを注入してROLLBACKを確認する) */
  afterInsert?: (table: string, client: Client) => Promise<void> | void;
}

export interface MigrationResult {
  mode: "plan" | "apply";
  exitCode: number;
  committed: boolean;
  summary?: Summary;
  problems: string[];
}

const chunkRows = (cols: number) => Math.max(1, Math.floor(30000 / cols));

export async function runLegacyMigration(o: MigrationOptions): Promise<MigrationResult> {
  const mode = o.apply ? "apply" : "plan";
  const res: MigrationResult = { mode, exitCode: 0, committed: false, problems: [] };
  const target = parseTarget(o.destUrl, "移行先URL", { host: o.expectHost, database: o.expectDatabase });
  const secrets = secretsOf(o.destUrl);
  const log = (l: string) => o.log(redact(l, secrets));
  log(`[legacy-migrate] モード: ${mode === "plan" ? "dry-run(書込なし)" : "適用"} / 移行先: ${describeTarget(target)} (legacy スキーマのみ)`);

  if (o.apply) {
    const want = legacyAck(target, (o.expectSha256 ?? "").toLowerCase());
    if (o.ack !== want) {
      log(`[legacy-migrate] 拒否: ${LEGACY_ACK_ENV} が必要です。値は「${want}」(移行元ハッシュと接続先に結び付いています)`);
      res.problems.push("確認値が未設定または不一致");
      res.exitCode = 3;
      return res;
    }
  }

  let src: SourceData;
  try {
    src = readSource(o.sourcePath, o.expectSha256);
  } catch (e) {
    res.problems.push(e instanceof Error ? e.message : String(e));
    log(`[legacy-migrate] 停止(移行元): ${res.problems[0]}`);
    res.exitCode = 2;
    return res;
  }
  res.summary = src.summary;
  log(`[legacy-migrate] 移行元: SHA-256一致、読み取り専用で読込完了(ファイルは変更していません)`);
  formatSummary(src.summary).forEach((l) => log(`[legacy-migrate] 移行元 ${l}`));

  const c = new Client({ connectionString: o.destUrl, connectionTimeoutMillis: 20000 });
  await c.connect();
  try {
    await c.query(`BEGIN${o.apply ? "" : " READ ONLY"}`);
    await c.query("SET LOCAL lock_timeout = '15s'");
    const problems = await preflightDestination(c);
    if (!problems.length && o.apply) {
      // 同時書込を止めてから空であることを確認する(旧表は移行完了まで誰も使わない前提)
      await c.query(`LOCK TABLE ${LEGACY_TABLES.map((t) => `legacy."${t}"`).join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
    }
    if (!problems.length) {
      const counts = await destinationCounts(c);
      const nonEmpty = LEGACY_TABLES.filter((t) => counts[t] > 0);
      if (nonEmpty.length) problems.push(`移行先が空ではありません(${nonEmpty.join(", ")})。追記・上書きはしません`);
    }
    if (problems.length) {
      await c.query("ROLLBACK");
      res.problems = problems;
      res.exitCode = 2;
      problems.forEach((p) => log(`[legacy-migrate] 停止(移行先): ${p}`));
      return res;
    }
    if (!o.apply) {
      await c.query("ROLLBACK");
      log("[legacy-migrate] dry-run: 移行先は空で、スキーマ・ロールも適合。何も書いていません。適用するには --apply と確認値が必要です");
      return res;
    }

    for (const t of LEGACY_TABLES) {
      const cols = LEGACY_COLUMNS[t];
      const names = cols.map(([n]) => `"${n}"`).join(", ");
      const per = chunkRows(cols.length);
      for (let i = 0; i < src.rows[t].length; i += per) {
        const part = src.rows[t].slice(i, i + per);
        const params: Val[] = [];
        const tuples = part.map((r) => {
          const ph = r.map((v, k) => {
            params.push(v);
            return cols[k][1] === "d" ? `$${params.length}::timestamp(3)` : `$${params.length}`;
          });
          return `(${ph.join(", ")})`;
        });
        await c.query(`INSERT INTO legacy."${t}" (${names}) VALUES ${tuples.join(", ")}`, params);
      }
      await o.afterInsert?.(t, c);
      log(`[legacy-migrate] 読込: ${t} ${src.rows[t].length}件`);
    }

    const dst = await summarizeDestination(c);
    const diffs = compareSummaries(src.summary, dst);
    if (diffs.length) {
      await c.query("ROLLBACK");
      res.problems = diffs;
      res.exitCode = 5;
      diffs.forEach((d) => log(`[legacy-migrate] 不一致: ${d}`));
      log("[legacy-migrate] 移行元と移行先が一致しないため ROLLBACK しました(移行先は空のまま)");
      return res;
    }
    await c.query("COMMIT");
    res.committed = true;
    log("[legacy-migrate] 移行元と移行先が完全に一致。COMMIT しました");
    formatSummary(dst).forEach((l) => log(`[legacy-migrate] 移行先 ${l}`));
    return res;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    res.problems.push(redact(e instanceof Error ? e.message : String(e), secrets));
    res.exitCode = 6;
    log(`[legacy-migrate] エラーのため ROLLBACK しました: ${res.problems[0]}`);
    return res;
  } finally {
    await c.end().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// 移行後の検証(読み取り専用)
// ---------------------------------------------------------------------------

export interface VerifyResult {
  ok: boolean;
  diffs: string[];
  summary?: Summary;
  error?: string;
}

/** 移行元ファイルと移行先を読み取り専用で厳密比較する。1つでも違えば ok=false */
export async function verifyLegacyData(opts: { sourcePath: string | undefined; expectSha256: string | undefined; destUrl: string | undefined; expectHost: string | undefined; expectDatabase: string | undefined }): Promise<VerifyResult> {
  const target = parseTarget(opts.destUrl, "検証先URL", { host: opts.expectHost, database: opts.expectDatabase });
  const secrets = secretsOf(opts.destUrl);
  let src: SourceData;
  try {
    src = readSource(opts.sourcePath, opts.expectSha256);
  } catch (e) {
    return { ok: false, diffs: [], error: `移行元: ${redact(e instanceof Error ? e.message : String(e), secrets)}` };
  }
  const c = new Client({ connectionString: opts.destUrl, connectionTimeoutMillis: 20000 });
  try {
    await c.connect();
    await c.query("BEGIN READ ONLY");
    const dst = await summarizeDestination(c);
    await c.query("ROLLBACK");
    const diffs = compareSummaries(src.summary, dst);
    if (!Object.values(dst.counts).some((n) => n > 0) && Object.values(src.summary.counts).some((n) => n > 0)) diffs.push("移行先が空です");
    return { ok: diffs.length === 0, diffs, summary: dst, error: undefined };
  } catch (e) {
    return { ok: false, diffs: [], error: `移行先(${describeTarget(target)}): ${redact(e instanceof Error ? e.message : String(e), secrets)}` };
  } finally {
    await c.end().catch(() => undefined);
  }
}
