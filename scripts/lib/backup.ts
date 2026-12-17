/**
 * 論理バックアップ(pg_dump → 暗号化 → 整合性hash・マニフェスト)。平文のダンプはディスクに書かない(パイプで直接暗号化する)。
 * 既定は dry-run(何も書かない)。--execute を付けたときだけ作成する。接続情報・秘密は出力しない。
 * 手順・保管・保管期間・復旧: docs/TALMO_BACKUP_RESTORE_RUNBOOK.md
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { describeUrl, isEncryptedMode, LOOPBACK, batchClientConfig } from "../../src/lib/config/dbConfig";
import { DEFAULT_CHUNK, EncryptStream, manifestMac, parseMasterKey } from "./backup-crypto";

export const MANIFEST_FORMAT = "talmo-backup-manifest/1";

export type BackupManifest = {
  format: typeof MANIFEST_FORMAT;
  createdAt: string;
  label: string;
  expiresAt: string;
  retentionDays: number;
  server: { version: string; database: string };
  tools: { pgDump: string };
  schema: { migrations: string[]; lastMigration: string | null };
  tableCount: number;
  rowCounts: Record<string, number>;
  perCompany: Record<string, { users: number; employees: number; payrollRuns: number }>;
  encryption: { algorithm: "aes-256-gcm-chunked"; keyId: number; chunkBytes: number };
  plaintext: { sha256: string; bytes: number };
  encrypted: { file: string; sha256: string; bytes: number };
  mac?: string;
};

export function pgChildEnv(url: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const u = new URL(url);
  const mode = u.searchParams.get("sslmode");
  return <NodeJS.ProcessEnv><unknown>{
    PATH: base.PATH,
    HOME: base.HOME,
    LANG: base.LANG,
    PGHOST: u.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")),
    PGAPPNAME: "talmo-backup",
    ...(mode ? { PGSSLMODE: mode } : {}),
  };
}

const redact = (s: string, secrets: (string | undefined)[]) => {
  let out = s.replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@");
  for (const x of secrets) if (x && x.length >= 4) out = out.split(x).join("***");
  return out;
};

export function toolVersion(bin: string): string | null {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** バックアップ元・出力先の安全確認。問題の一覧(空なら実行可) */
export function preflight(o: { url: string | undefined; outDir: string; cwd: string; env: NodeJS.ProcessEnv }): string[] {
  const p: string[] = [];
  const d = describeUrl(o.url);
  if (!d) p.push("TALMO_BACKUP_DATABASE_URL が未設定または不正です");
  else {
    if (d.user === "talmo_app") p.push("TALMO_BACKUP_DATABASE_URL に talmo_app(アプリ通常ロール)は使えません(RLSにより全件を取得できません)。バックアップ用の管理(所有者)ロールを使ってください");
    if (!LOOPBACK.has(d.host) && !isEncryptedMode(d.sslmode)) p.push("TALMO_BACKUP_DATABASE_URL にTLSの指定がありません(?sslmode=require 以上)");
  }
  if (!path.isAbsolute(o.outDir)) p.push("--out-dir は絶対パスで指定してください");
  else {
    const rel = path.relative(o.cwd, o.outDir);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) p.push("--out-dir がリポジトリ(作業ディレクトリ)の中です。バックアップをGit管理下に置かないでください");
    if (!fs.existsSync(o.outDir) || !fs.statSync(o.outDir).isDirectory()) p.push("--out-dir のディレクトリがありません");
    else if ((fs.statSync(o.outDir).mode & 0o022) !== 0) p.push("--out-dir が他のユーザーに書き込み可能です(chmod 700 などにしてください)");
  }
  try { parseMasterKey(o.env.TALMO_BACKUP_ENCRYPTION_KEY); } catch (e) { p.push((e as Error).message); }
  if (!toolVersion("pg_dump")) p.push("pg_dump が見つかりません(PostgreSQLクライアントをインストールしてください)");
  return p;
}

const MIGRATIONS_SQL = `SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`;

/**
 * 件数(個人情報を含まない集計だけ)とスキーマの版を、読み取り専用で集める。
 * pg_dump と同じ時点(エクスポートしたスナップショット)で集めるため、稼働中に書き込みがあっても、ダンプの中身とマニフェストの件数は一致する。
 * 返す close() を呼ぶまでスナップショットは有効(pg_dump の終了後に呼ぶ)。
 */
export async function collectFacts(url: string, env: NodeJS.ProcessEnv) {
  const c = new Client(batchClientConfig(url, env, "batch"));
  await c.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = (await c.query("SELECT pg_export_snapshot() AS s")).rows[0].s as string;
    const ver = (await c.query("SHOW server_version")).rows[0].server_version as string;
    const db = (await c.query("SELECT current_database() AS d")).rows[0].d as string;
    const migrations = (await c.query(MIGRATIONS_SQL)).rows.map((r) => r.migration_name as string);
    const tables = (await c.query(`SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public','legacy','app_billing','app_notify') AND tablename <> '_prisma_migrations' ORDER BY 1,2`)).rows as { schemaname: string; tablename: string }[];
    const rowCounts: Record<string, number> = {};
    for (const t of tables) rowCounts[`${t.schemaname}.${t.tablename}`] = Number((await c.query(`SELECT count(*) AS n FROM "${t.schemaname}"."${t.tablename}"`)).rows[0].n);
    const perCompany: BackupManifest["perCompany"] = {};
    const comps = (await c.query(`SELECT id FROM public.companies ORDER BY id`)).rows as { id: string }[];
    for (const { id } of comps) {
      const n = async (sql: string) => Number((await c.query(sql, [id])).rows[0].n);
      perCompany[id] = {
        users: await n(`SELECT count(*) AS n FROM public.users WHERE "companyId" = $1`),
        employees: await n(`SELECT count(*) AS n FROM public.employees WHERE "companyId" = $1`),
        payrollRuns: await n(`SELECT count(*) AS n FROM public.payroll_runs WHERE "companyId" = $1`),
      };
    }
    return {
      serverVersion: ver, database: db, migrations, tableCount: tables.length, rowCounts, perCompany, snapshot,
      close: async () => { try { await c.query("COMMIT"); } finally { await c.end(); } },
    };
  } catch (e) {
    await c.end().catch(() => undefined);
    throw e;
  }
}

export type BackupResult = { file: string; manifestFile: string; manifest: BackupManifest };

export async function runBackup(o: {
  url: string; outDir: string; label: string; retentionDays: number; env: NodeJS.ProcessEnv; now?: Date; chunk?: number;
}): Promise<BackupResult> {
  const master = parseMasterKey(o.env.TALMO_BACKUP_ENCRYPTION_KEY);
  const keyId = Number(o.env.TALMO_BACKUP_KEY_ID ?? "1");
  if (!Number.isInteger(keyId) || keyId < 1) throw new Error("TALMO_BACKUP_KEY_ID は1以上の整数です");
  const now = o.now ?? new Date();
  const facts = await collectFacts(o.url, o.env); // スナップショットを保持したまま pg_dump へ渡す(件数とダンプの時点を揃える)
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const name = `talmo-backup-${stamp}-${randomBytes(3).toString("hex")}.tbk`;
  const finalPath = path.join(o.outDir, name);
  const tmpPath = `${finalPath}.partial`;
  const secrets = [new URL(o.url).password, decodeURIComponent(new URL(o.url).password)];

  const dump = spawn("pg_dump", ["--format=custom", "--no-password", "--quote-all-identifiers", `--snapshot=${facts.snapshot}`], { env: pgChildEnv(o.url, o.env), stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  dump.stderr.on("data", (d: Buffer) => { if (stderr.length < 4000) stderr += d.toString(); });
  const plainHash = createHash("sha256");
  let plainBytes = 0;
  dump.stdout.on("data", (d: Buffer) => { plainHash.update(d); plainBytes += d.length; });

  const enc = new EncryptStream(master, keyId, o.chunk ?? DEFAULT_CHUNK);
  const encHash = createHash("sha256");
  let encBytes = 0;
  const out = fs.createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
  enc.on("data", (d: Buffer) => { encHash.update(d); encBytes += d.length; });

  const exit = new Promise<number>((resolve, reject) => { dump.on("error", reject); dump.on("close", (code) => resolve(code ?? 1)); });
  const written = new Promise<void>((resolve, reject) => { out.on("error", reject); out.on("finish", resolve); enc.on("error", reject); });
  dump.stdout.pipe(enc).pipe(out);
  try {
    const [code] = await Promise.all([exit, written]);
    if (code !== 0) throw new Error(`pg_dump が失敗しました(終了コード ${code}): ${redact(stderr.trim().split("\n").slice(-3).join(" / "), secrets)}`);
  } catch (e) {
    fs.rmSync(tmpPath, { force: true }); // 途中までのファイルは残さない
    throw e;
  } finally {
    await facts.close(); // pg_dump が終わるまでスナップショットを保持していた接続を閉じる
  }
  fs.renameSync(tmpPath, finalPath);

  const expires = new Date(now.getTime() + o.retentionDays * 86_400_000);
  const manifest: BackupManifest = {
    format: MANIFEST_FORMAT,
    createdAt: now.toISOString(),
    label: o.label,
    expiresAt: expires.toISOString(),
    retentionDays: o.retentionDays,
    server: { version: facts.serverVersion, database: facts.database },
    tools: { pgDump: toolVersion("pg_dump") ?? "unknown" },
    schema: { migrations: facts.migrations, lastMigration: facts.migrations.at(-1) ?? null },
    tableCount: facts.tableCount,
    rowCounts: facts.rowCounts,
    perCompany: facts.perCompany,
    encryption: { algorithm: "aes-256-gcm-chunked", keyId, chunkBytes: o.chunk ?? DEFAULT_CHUNK },
    plaintext: { sha256: plainHash.digest("hex"), bytes: plainBytes },
    encrypted: { file: name, sha256: encHash.digest("hex"), bytes: encBytes },
  };
  manifest.mac = manifestMac(manifest as unknown as Record<string, unknown>, master);
  const manifestFile = `${finalPath}.manifest.json`;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return { file: finalPath, manifestFile, manifest };
}

/** 保管期間を過ぎたバックアップの一覧(削除はしない。保管先のライフサイクル/運用者の手順で消す) */
export function listExpired(dir: string, now = new Date()): { file: string; expiresAt: string }[] {
  const out: { file: string; expiresAt: string }[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".tbk.manifest.json")) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as BackupManifest;
      if (new Date(m.expiresAt) <= now) out.push({ file: f.replace(/\.manifest\.json$/, ""), expiresAt: m.expiresAt });
    } catch { /* 読めないマニフェストは無視 */ }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}
