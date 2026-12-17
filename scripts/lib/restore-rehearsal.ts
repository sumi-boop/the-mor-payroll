/**
 * 復元リハーサル(破壊を伴わない)。暗号化バックアップを、本番とは別のサーバー上の「新規の一時DB」へ復元し、順に検証する:
 *   1) マニフェストのHMAC・暗号化ファイルのsha256  2) 一時DBの作成と復元(平文はディスクに書かずパイプで流す)
 *   3) migration履歴・スキーマ  4) 主要テーブルの件数  5) tenant境界(RLS・孤児行・無コンテキストで0行)
 *   6) 暗号文の復号サンプル(PII・口座スナップショット・TOTP秘密。件数だけ出し、値は出さない)  7) health
 * 既存のDB・本番には書かない。一時DBは --cleanup を付けたときだけ削除する(この実行で作ったDBに限る)。接続情報・鍵・復号した値は出力しない。
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { batchClientConfig, buildPgConfig, describeUrl, DB_DEFAULTS, isEncryptedMode, LOOPBACK } from "../../src/lib/config/dbConfig";
import { checkHealth } from "../../src/lib/billing/health";
import { decryptPii } from "../../src/lib/talmo/pii";
import { decryptTotpSecret } from "../../src/lib/auth/totpCrypto";
import { DecryptStream, parseMasterKey, verifyManifestMac } from "./backup-crypto";
import { MANIFEST_FORMAT, pgChildEnv, type BackupManifest } from "./backup";

export type CheckStatus = "pass" | "fail" | "skipped";
export type Check = { name: string; status: CheckStatus; detail: string };
export type RehearsalReport = {
  startedAt: string;
  backup: string;
  tempDatabase: string | null;
  cleanedUp: boolean;
  checks: Check[];
  outcome: "pass" | "fail" | "incomplete";
};

const URL_ENV_KEYS = ["APP_DATABASE_URL", "DATABASE_URL", "TALMO_BATCH_DATABASE_URL", "TALMO_BACKUP_DATABASE_URL"] as const;

/** 復元先が本番(や本番の接続先)と分離されているか。問題の一覧(空なら可) */
export function assertRehearsalTarget(rehearsalUrl: string | undefined, env: NodeJS.ProcessEnv): string[] {
  const p: string[] = [];
  const t = describeUrl(rehearsalUrl);
  if (!t) return ["TALMO_REHEARSAL_ADMIN_URL が未設定または不正です"];
  if (!LOOPBACK.has(t.host) && !isEncryptedMode(t.sslmode)) p.push("TALMO_REHEARSAL_ADMIN_URL にTLSの指定がありません(?sslmode=require 以上)");
  const expectHost = env.TALMO_EXPECT_DB_HOST?.trim().toLowerCase();
  if (expectHost && t.host.toLowerCase() === expectHost) p.push("復元先が本番のDBサーバー(TALMO_EXPECT_DB_HOST)です。本番とは別のサーバーを使ってください");
  for (const k of URL_ENV_KEYS) {
    const o = describeUrl(env[k]);
    if (!o) continue;
    const same = o.host.toLowerCase() === t.host.toLowerCase() && o.port === t.port;
    // ループバック(手元の使い捨てDB)は同じサーバーでも別DBを新規作成するだけなので許す。リモートの同一サーバーは不可
    if (same && !LOOPBACK.has(t.host)) p.push(`復元先が ${k} と同じDBサーバーです。本番とは別のサーバーを使ってください`);
    if (same && o.database === t.database && LOOPBACK.has(t.host) === false) p.push(`復元先のDBが ${k} と同じです`);
  }
  return p;
}

export function readManifest(file: string, master: Buffer): { manifest: BackupManifest; problems: string[] } {
  const mf = `${file}.manifest.json`;
  const problems: string[] = [];
  if (!fs.existsSync(mf)) return { manifest: null as never, problems: ["マニフェスト(.manifest.json)が見つかりません"] };
  const manifest = JSON.parse(fs.readFileSync(mf, "utf8")) as BackupManifest;
  if (manifest.format !== MANIFEST_FORMAT) problems.push("マニフェストの形式が違います");
  if (!verifyManifestMac(manifest as unknown as Record<string, unknown>, master)) problems.push("マニフェストのHMACが一致しません(改ざん・鍵の相違)");
  return { manifest, problems };
}

async function sha256Of(file: string): Promise<{ sha256: string; bytes: number }> {
  const h = createHash("sha256");
  let bytes = 0;
  for await (const d of fs.createReadStream(file)) { h.update(d as Buffer); bytes += (d as Buffer).length; }
  return { sha256: h.digest("hex"), bytes };
}

const repoMigrationNames = (root: string) => fs.readdirSync(path.join(root, "prisma", "migrations")).filter((n) => /^\d{14}_/.test(n)).sort();
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export const tempDbName = (now = new Date()) => `talmo_rehearsal_${now.toISOString().replace(/\D/g, "").slice(0, 14)}_${randomBytes(3).toString("hex")}`;

type Opts = {
  backupFile: string;
  env: NodeJS.ProcessEnv;
  root?: string;
  verifyOnly?: boolean;
  cleanup?: boolean;
  sampleSize?: number;
  /** 暗号文の復号サンプルの鍵が無いとき、skipped を許すか(許すと outcome は incomplete) */
  now?: Date;
};

export async function runRehearsal(o: Opts): Promise<RehearsalReport> {
  const root = o.root ?? process.cwd();
  const checks: Check[] = [];
  const add = (name: string, status: CheckStatus, detail: string) => { checks.push({ name, status, detail }); };
  const report: RehearsalReport = { startedAt: (o.now ?? new Date()).toISOString(), backup: path.basename(o.backupFile), tempDatabase: null, cleanedUp: false, checks, outcome: "fail" };
  const finish = () => {
    report.outcome = checks.some((c) => c.status === "fail") ? "fail" : checks.some((c) => c.status === "skipped") ? "incomplete" : "pass";
    return report;
  };

  const master = parseMasterKey(o.env.TALMO_BACKUP_ENCRYPTION_KEY);
  const { manifest, problems } = readManifest(o.backupFile, master);
  if (problems.length) { add("マニフェスト", "fail", problems.join(" / ")); return finish(); }
  add("マニフェスト", "pass", `HMAC一致 / 作成 ${manifest.createdAt} / 保管期限 ${manifest.expiresAt}`);
  if (new Date(manifest.expiresAt) <= (o.now ?? new Date())) add("保管期間", "fail", "保管期限を過ぎたバックアップです(復旧には使わず、新しいバックアップで確認してください)");

  const st = await sha256Of(o.backupFile);
  if (st.sha256 !== manifest.encrypted.sha256 || st.bytes !== manifest.encrypted.bytes) { add("暗号化ファイルの整合性", "fail", "sha256 または サイズがマニフェストと一致しません(破損・差し替え)"); return finish(); }
  add("暗号化ファイルの整合性", "pass", `sha256一致 / ${st.bytes} byte`);

  const decryptTo = (sink: NodeJS.WritableStream | null) =>
    new Promise<{ sha256: string; bytes: number }>((resolve, reject) => {
      const h = createHash("sha256");
      let bytes = 0;
      const dec = new DecryptStream(master);
      dec.on("data", (d: Buffer) => { h.update(d); bytes += d.length; });
      dec.on("error", reject);
      dec.on("end", () => resolve({ sha256: h.digest("hex"), bytes }));
      const src = fs.createReadStream(o.backupFile);
      src.on("error", reject);
      src.pipe(dec);
      if (sink) dec.pipe(sink, { end: true });
    });

  if (o.verifyOnly) {
    try {
      const r = await decryptTo(null);
      if (r.sha256 !== manifest.plaintext.sha256) add("復号と平文hash", "fail", "復号後のsha256がマニフェストと一致しません");
      else add("復号と平文hash", "pass", `全チャンクの認証タグ検証OK / ${r.bytes} byte`);
    } catch (e) { add("復号と平文hash", "fail", (e as Error).message); }
    add("一時DBへの復元", "skipped", "--verify-only のため実行しません");
    return finish();
  }

  const adminUrl = o.env.TALMO_REHEARSAL_ADMIN_URL;
  const targetProblems = assertRehearsalTarget(adminUrl, o.env);
  if (targetProblems.length) { add("復元先の分離", "fail", targetProblems.join(" / ")); return finish(); }
  add("復元先の分離", "pass", "本番と別のサーバー(または手元のループバック)です");

  const tempDb = tempDbName(o.now);
  report.tempDatabase = tempDb;
  const admin = new Client(batchClientConfig(adminUrl!, o.env, "batch"));
  await admin.connect();
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [tempDb]);
    if (exists.rowCount) { add("一時DBの作成", "fail", "同名のDBが既にあります"); return finish(); }
    // ロール(talmo_app / talmo_batch)が復元先に無いと、ポリシー・権限の復元で止まる。復元先(本番ではない)に、権限なしのロールを用意する(冪等)
    await admin.query(fs.readFileSync(path.join(root, "prisma", "ops", "roles.sql"), "utf8"));
    await admin.query(`CREATE DATABASE ${ident(tempDb)}`);
    add("一時DBの作成", "pass", `新規DB ${tempDb}`);

    const tUrl = new URL(adminUrl!);
    tUrl.pathname = `/${tempDb}`;
    const targetUrl = tUrl.toString();
    const restore = spawn("pg_restore", ["--no-owner", "--exit-on-error", "--single-transaction", "--dbname", tempDb], { env: { ...pgChildEnv(targetUrl, o.env), PGDATABASE: tempDb }, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    restore.stderr.on("data", (d: Buffer) => { if (stderr.length < 4000) stderr += d.toString(); });
    const exit = new Promise<number>((res, rej) => { restore.on("error", rej); restore.on("close", (c) => res(c ?? 1)); });
    restore.stdin.on("error", () => { /* pg_restore が先に終了した場合。終了コードで判定する */ });
    let plain: { sha256: string; bytes: number } | null = null;
    let decErr: Error | null = null;
    try { plain = await decryptTo(restore.stdin); } catch (e) { decErr = e as Error; restore.stdin.destroy(); }
    const code = await exit;
    if (decErr) { add("復号", "fail", decErr.message); return await tail(); }
    if (plain!.sha256 !== manifest.plaintext.sha256) { add("復号と平文hash", "fail", "復号後のsha256がマニフェストと一致しません"); return await tail(); }
    add("復号と平文hash", "pass", `全チャンクの認証タグ検証OK / ${plain!.bytes} byte`);
    if (code !== 0) { add("復元(pg_restore)", "fail", `終了コード ${code}: ${stderr.trim().split("\n").slice(-2).join(" / ").replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`); return await tail(); }
    add("復元(pg_restore)", "pass", "エラーなしで完了");

    await verifyRestored(targetUrl, manifest, o, root, add);
    return await tail();
  } finally {
    await admin.end();
  }

  async function tail(): Promise<RehearsalReport> {
    return finish();
  }
}

/** 復元した一時DBの検証(読み取りのみ) */
async function verifyRestored(targetUrl: string, m: BackupManifest, o: Opts, root: string, add: (n: string, s: CheckStatus, d: string) => void) {
  const c = new Client(batchClientConfig(targetUrl, o.env, "batch"));
  await c.connect();
  try {
    // 3) migration履歴・スキーマ
    const mig = (await c.query(`SELECT migration_name, finished_at, rolled_back_at FROM public._prisma_migrations ORDER BY migration_name`)).rows as { migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[];
    const broken = mig.filter((r) => !r.finished_at || r.rolled_back_at);
    const done = mig.filter((r) => r.finished_at && !r.rolled_back_at).map((r) => r.migration_name);
    const repo = repoMigrationNames(root);
    const last = done.at(-1) ?? null;
    if (broken.length) add("migration履歴", "fail", `未完了・ロールバック済みの履歴があります(${broken.length}件)`);
    else if (last !== m.schema.lastMigration) add("migration履歴", "fail", "復元後の最新migrationがマニフェストと一致しません");
    else {
      const behind = repo.filter((n) => !done.includes(n));
      const unknown = done.filter((n) => !repo.includes(n));
      if (unknown.length) add("migration履歴", "fail", `このリポジトリに無いmigrationが適用済みです(${unknown.length}件。別の版のバックアップ)`);
      else add("migration履歴", "pass", `最新 ${last} / このバックアップ後に追加されたmigration ${behind.length}件(復旧時は migrate deploy で適用)`);
    }
    const tc = Number((await c.query(`SELECT count(*) AS n FROM pg_tables WHERE schemaname IN ('public','legacy','app_billing','app_notify') AND tablename <> '_prisma_migrations'`)).rows[0].n);
    add("スキーマ(表の数)", tc === m.tableCount ? "pass" : "fail", `復元 ${tc} / バックアップ時 ${m.tableCount}`);

    // 4) 主要件数
    const diffs: string[] = [];
    for (const [t, n] of Object.entries(m.rowCounts)) {
      const [s, name] = t.split(".");
      const got = Number((await c.query(`SELECT count(*) AS n FROM ${ident(s)}.${ident(name)}`)).rows[0].n);
      if (got !== n) diffs.push(`${t}: ${got}≠${n}`);
    }
    add("件数(全表)", diffs.length ? "fail" : "pass", diffs.length ? diffs.slice(0, 5).join(", ") : `${Object.keys(m.rowCounts).length}表すべて一致`);

    // 5) tenant境界
    const tenantTables = (await c.query(`SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'companyId' AND NOT a.attisdropped WHERE c.relkind = 'r' AND n.nspname = 'public' ORDER BY 1`)).rows as { relname: string; relrowsecurity: boolean }[];
    const noRls = tenantTables.filter((t) => !t.relrowsecurity).map((t) => t.relname);
    add("tenant境界: RLS有効", noRls.length || tenantTables.length === 0 ? "fail" : "pass", noRls.length ? `RLSが無効: ${noRls.join(",")}` : `${tenantTables.length}表すべて有効`);
    const orphans: string[] = [];
    for (const t of tenantTables) {
      const n = Number((await c.query(`SELECT count(*) AS n FROM public.${ident(t.relname)} x WHERE NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = x."companyId")`)).rows[0].n);
      if (n) orphans.push(`${t.relname}:${n}`);
    }
    add("tenant境界: 孤児行なし", orphans.length ? "fail" : "pass", orphans.length ? orphans.join(", ") : "全テナント表の companyId が companies に存在");
    const pc: string[] = [];
    for (const [id, want] of Object.entries(m.perCompany)) {
      const g = async (sql: string) => Number((await c.query(sql, [id])).rows[0].n);
      const got = { users: await g(`SELECT count(*) AS n FROM public.users WHERE "companyId" = $1`), employees: await g(`SELECT count(*) AS n FROM public.employees WHERE "companyId" = $1`), payrollRuns: await g(`SELECT count(*) AS n FROM public.payroll_runs WHERE "companyId" = $1`) };
      if (got.users !== want.users || got.employees !== want.employees || got.payrollRuns !== want.payrollRuns) pc.push(id.slice(0, 6));
    }
    add("tenant境界: 法人別件数", pc.length ? "fail" : "pass", pc.length ? `不一致の法人 ${pc.length}社` : `${Object.keys(m.perCompany).length}社すべて一致`);
    const roleOk = (await c.query(`SELECT 1 FROM pg_roles WHERE rolname = 'talmo_app'`)).rowCount;
    if (roleOk) {
      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL ROLE talmo_app");
        let leaked = 0;
        for (const t of ["users", "employees", "payroll_runs", "employee_private_profiles"]) leaked += Number((await c.query(`SELECT count(*) AS n FROM public.${ident(t)}`)).rows[0].n);
        add("tenant境界: 法人コンテキスト無しは0行", leaked === 0 ? "pass" : "fail", leaked === 0 ? "talmo_app で法人を指定せずに読むと0行" : "法人コンテキスト無しで行が見えます");
      } finally { await c.query("ROLLBACK"); }
    } else add("tenant境界: 法人コンテキスト無しは0行", "skipped", "復元先に talmo_app ロールがありません");

    // 6) 暗号文の復号サンプル
    const n = o.sampleSize ?? 5;
    const sample = async (name: string, sql: string, fn: (r: Record<string, unknown>) => void, keyHint: string) => {
      const rows = (await c.query(sql, [n])).rows as Record<string, unknown>[];
      if (rows.length === 0) { add(name, "pass", "対象の行なし(復号確認は不要)"); return; }
      let ok = 0, ng = 0, noKey = 0;
      for (const r of rows) {
        try { fn(r); ok++; } catch (e) { if ((e as { kind?: string }).kind === "config") noKey++; else ng++; }
      }
      if (noKey) add(name, "skipped", `${keyHint} が復元環境にありません(${noKey}/${rows.length}件を確認できず)。鍵の保管先から用意して再実行してください`);
      else add(name, ng ? "fail" : "pass", `${rows.length}件中 ${ok}件 復号OK${ng ? ` / ${ng}件 失敗(鍵の版・鍵の相違・破損)` : ""}`);
    };
    await sample("暗号復号: 本人の個人情報(口座など)", `SELECT "encryptedPayload" AS p, "keyVersion" AS v, "companyId" AS c, "employeeId" AS e FROM public.employee_private_profiles ORDER BY id LIMIT $1`,
      (r) => { decryptPii(r.p as string, r.v as number, { companyId: r.c as string, employeeId: r.e as string }, o.env); }, "TALMO_PII_ENCRYPTION_KEY_V<n>");
    await sample("暗号復号: 確定版の振込先スナップショット", `SELECT "encryptedPayload" AS p, "keyVersion" AS v, "companyId" AS c, "employeeId" AS e, "runLineId" AS l FROM public.payroll_line_bank_snapshots ORDER BY id LIMIT $1`,
      (r) => { decryptPii(r.p as string, r.v as number, { companyId: r.c as string, employeeId: r.e as string, runLineId: r.l as string }, o.env); }, "TALMO_PII_ENCRYPTION_KEY_V<n>");
    await sample("暗号復号: 2FAの秘密", `SELECT "encryptedSecret" AS p, "secretKeyVersion" AS v, "companyId" AS c, "userId" AS u FROM public.user_two_factor WHERE "encryptedSecret" IS NOT NULL ORDER BY "userId" LIMIT $1`,
      (r) => { decryptTotpSecret(r.p as string, r.v as number, { companyId: r.c as string, userId: r.u as string }, o.env); }, "TALMO_TOTP_ENCRYPTION_KEY_V<n>");
  } finally {
    await c.end();
  }

  // 7) health(復元した一時DBに対して、アプリと同じ確認を実行)
  const prisma = new PrismaClient({ adapter: new PrismaPg(buildPgConfig(targetUrl, { ...DB_DEFAULTS.batch, poolMax: 1 })) });
  try {
    const h = await checkHealth(prisma);
    add("health", h.status === "ok" ? "pass" : "fail", `status=${h.status} db=${h.db} migrations=${h.migrations}`);
  } finally {
    await prisma.$disconnect();
  }
}

/** --cleanup: この実行で作った一時DBだけを削除する。それ以外の名前・既存DBは削除しない */
export async function cleanupTempDb(adminUrl: string, env: NodeJS.ProcessEnv, report: RehearsalReport): Promise<void> {
  const name = report.tempDatabase;
  if (!name || !/^talmo_rehearsal_\d{14}_[0-9a-f]{6}$/.test(name)) throw new Error("削除対象の名前が一時DBの形式ではありません");
  const admin = new Client(batchClientConfig(adminUrl, env, "batch"));
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
    report.cleanedUp = true;
  } finally {
    await admin.end();
  }
}
