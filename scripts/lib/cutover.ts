/**
 * 本番の起動ラッパー(旧SQLite → PostgreSQL 切替)。Render の startCommand から呼ぶ。
 *
 *  - 初回(マーカー無し)だけ: 不変バックアップを既存の移行ツール(1トランザクション・不一致はROLLBACK)で移行 → 読み取り専用検証
 *    → /data に非秘密のマーカーを原子的に作成 → Next を起動。どれかが失敗したらマーカーは作らず、Next も起動しない。
 *  - 2回目以降: マーカーが現在の env(期待SHA・移行先)・リポジトリのmigration名と完全一致しなければ拒否。一致しても毎回、読み取り専用で
 *    移行元SQLite(存在・SHA-256・-wal/-journalなし)、talmo_batch での接続、migration履歴、legacy表定義を確認してから起動する。
 *    データの完全一致は要求しない(切替後の正当な更新で再起動不能にならないため)。
 *  - SQLiteファイルは一切削除・上書き・変更しない(読み取り専用で開くだけ。マーカーは別ファイル)。
 *  - 必須envが欠けたら何もせず停止(fail-closed)。管理用 DATABASE_URL が環境にあれば拒否(実行時に管理ロールを使わせない)。
 *  - Next の子プロセスには移行用の資格情報(TALMO_BATCH_DATABASE_URL・確認値)を渡さない。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn, type ChildProcess } from "node:child_process";
import { Client } from "pg";
import { combinedDigest, LEGACY_ACK_ENV, preflightDestination, runLegacyMigration, sha256File, verifyLegacyData, type MigrationResult, type VerifyResult } from "./legacy-migration";
import { APP_ROLE, BATCH_ROLE, describeTarget, parseTarget, redact, repoMigrations, secretsOf } from "./managed-db";

export const REQUIRED_ENV = [
  "APP_DATABASE_URL",
  "TALMO_BATCH_DATABASE_URL",
  "TALMO_SOURCE_SQLITE_PATH",
  "TALMO_SOURCE_SHA256",
  "TALMO_EXPECT_DB_HOST",
  "TALMO_EXPECT_DB_NAME",
  "TALMO_CUTOVER_MARKER_PATH",
  LEGACY_ACK_ENV,
  "SESSION_SECRET",
] as const;

/** Next の子プロセスから外す env(移行専用の資格情報・確認値・移行元の場所) */
export const CHILD_STRIPPED_ENV = ["TALMO_BATCH_DATABASE_URL", LEGACY_ACK_ENV, "TALMO_SOURCE_SQLITE_PATH", "TALMO_SOURCE_SHA256", "DATABASE_URL"];

export interface Marker {
  version: 1;
  sourceSha256: string;
  destHost: string;
  destDatabase: string;
  schemaMigrations: string[];
  evidenceDigest: string;
  completedAt: string;
}

export interface RestartCheck {
  ok: boolean;
  problems: string[];
}

export interface RestartCheckInput {
  sourcePath: string | undefined;
  expectSha256: string | undefined;
  markerSha256: string;
  destUrl: string | undefined;
  expectHost: string | undefined;
  expectDatabase: string | undefined;
}

/**
 * 再起動時の確認(すべて読み取り専用。DDL/DMLなし。SQLiteは開かず、ハッシュ計算のために読むだけ)。
 * データの完全一致は要求しない(切替後の正当な更新を許容する)。
 *  - 移行元SQLiteが通常ファイルで存在し、SHA-256が env・マーカーと一致、-wal/-journal なし
 *  - 移行先へ talmo_batch で接続でき、_prisma_migrations がリポジトリの全migrationと名前・checksum・完了状態で完全一致
 *  - legacy 7表の存在・列がPhase B定義と一致、バッチ用ポリシーあり
 */
export async function verifyRestartReadiness(i: RestartCheckInput, root = process.cwd()): Promise<RestartCheck> {
  const problems: string[] = [];
  const target = parseTarget(i.destUrl, "移行先URL", { host: i.expectHost, database: i.expectDatabase });
  const secrets = secretsOf(i.destUrl);

  try {
    if (!i.sourcePath || !i.expectSha256) throw new Error("移行元のパスとSHA-256が必要です");
    const file = path.resolve(i.sourcePath);
    if (!fs.lstatSync(file).isFile()) throw new Error("移行元が通常のファイルではありません");
    for (const suffix of ["-wal", "-journal"]) {
      if (fs.existsSync(file + suffix) && fs.statSync(file + suffix).size > 0) throw new Error(`移行元に ${suffix} が残っています`);
    }
    const actual = sha256File(file);
    if (actual !== i.expectSha256.toLowerCase()) throw new Error("移行元のSHA-256が期待値と一致しません");
    if (actual !== i.markerSha256) throw new Error("移行元のSHA-256がマーカーと一致しません");
  } catch (e) {
    problems.push(`移行元: ${e instanceof Error ? e.message : String(e)}`);
  }

  const c = new Client({ connectionString: i.destUrl, connectionTimeoutMillis: 20000 });
  try {
    await c.connect();
    await c.query("BEGIN READ ONLY");
    const me = (await c.query("SELECT current_user AS u")).rows[0].u as string;
    if (me !== BATCH_ROLE) problems.push(`接続ロールが ${BATCH_ROLE} ではありません`);
    else {
      const hist = (await c.query(`SELECT migration_name, checksum, finished, rolled_back FROM app_auth.migration_history() ORDER BY migration_name COLLATE "C"`)).rows as Array<{ migration_name: string; checksum: string; finished: boolean; rolled_back: boolean }>;
      const want = repoMigrations(root);
      const names = hist.map((h) => h.migration_name);
      const extra = names.filter((n) => !want.some((w) => w.name === n)).length;
      const missing = want.filter((w) => !names.includes(w.name)).length;
      const bad = want.filter((w) => {
        const h = hist.find((x) => x.migration_name === w.name);
        return !h || h.checksum !== w.checksum || !h.finished || h.rolled_back;
      }).length;
      if (extra || missing || bad || hist.length !== want.length) problems.push(`migration履歴がリポジトリと一致しません(余分 ${extra} / 欠落 ${missing} / checksum・完了状態の不一致 ${bad})`);
      problems.push(...(await preflightDestination(c)));
    }
    await c.query("ROLLBACK");
  } catch (e) {
    problems.push(`移行先(${describeTarget(target)}): ${redact(e instanceof Error ? e.message : String(e), secrets)}`);
  } finally {
    await c.end().catch(() => undefined);
  }
  return { ok: problems.length === 0, problems };
}

export interface CutoverDeps {
  migrate: typeof runLegacyMigration;
  verify: typeof verifyLegacyData;
  verifyRestart: (i: RestartCheckInput) => Promise<RestartCheck>;
  startNext: (env: NodeJS.ProcessEnv) => Promise<number>;
  now: () => Date;
}

export interface CutoverOptions {
  env: NodeJS.ProcessEnv;
  /** true なら全チェック・移行・検証・マーカー作成まで行い、Next は起動しない(運用者の事前確認・自動試験用) */
  checkOnly: boolean;
  log: (line: string) => void;
  deps?: Partial<CutoverDeps>;
  root?: string;
}

export interface CutoverResult {
  exitCode: number;
  migrated: boolean;
  verified: boolean;
  markerWritten: boolean;
  started: boolean;
  problems: string[];
}

/** マーカーを原子的に作る: 同じディレクトリの一時ファイルへ書いて fsync → link(既存なら失敗=上書きしない) → 一時ファイルを消す */
export function writeMarkerAtomic(markerPath: string, marker: Marker): void {
  const tmp = `${markerPath}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "wx", 0o644);
  try {
    fs.writeSync(fd, `${JSON.stringify(marker, null, 2)}\n`);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.unlinkSync(tmp);
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.linkSync(tmp, markerPath); // 既に存在すれば EEXIST(既存マーカーを上書きしない)
  } finally {
    fs.unlinkSync(tmp);
  }
  const dfd = fs.openSync(path.dirname(markerPath), "r");
  try {
    fs.fsyncSync(dfd);
  } finally {
    fs.closeSync(dfd);
  }
}

export function readMarker(markerPath: string): Marker | null {
  if (!fs.existsSync(markerPath)) return null;
  const m = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker;
  if (m?.version !== 1) throw new Error("マーカーの形式が不明です");
  return m;
}

function markerMismatches(m: Marker, want: { sha: string; host: string; db: string; versions: string[] }): string[] {
  const out: string[] = [];
  if (m.sourceSha256 !== want.sha) out.push("移行元SHA-256");
  if (m.destHost !== want.host) out.push("移行先ホスト");
  if (m.destDatabase !== want.db) out.push("移行先DB名");
  if (!Array.isArray(m.schemaMigrations) || m.schemaMigrations.length !== want.versions.length || m.schemaMigrations.some((v, i) => v !== want.versions[i])) {
    out.push("スキーマ版(マーカーの版がリポジトリのmigrationと順序・内容まで完全一致しない)");
  }
  if (typeof m.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(m.evidenceDigest)) out.push("証跡ダイジェスト");
  if (typeof m.completedAt !== "string" || Number.isNaN(Date.parse(m.completedAt))) out.push("完了時刻");
  return out;
}

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of CHILD_STRIPPED_ENV) delete out[k];
  return out;
}

export function defaultStartNext(root: string): (env: NodeJS.ProcessEnv) => Promise<number> {
  return (env) =>
    new Promise<number>((resolve, reject) => {
      const bin = createRequire(path.join(root, "package.json")).resolve("next/dist/bin/next");
      const child: ChildProcess = spawn(process.execPath, [bin, "start"], { cwd: root, env, stdio: "inherit" });
      for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => child.kill(sig));
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
}

export async function runCutover(o: CutoverOptions): Promise<CutoverResult> {
  const root = o.root ?? process.cwd();
  const env = o.env;
  const res: CutoverResult = { exitCode: 0, migrated: false, verified: false, markerWritten: false, started: false, problems: [] };
  const secrets = [...secretsOf(env.APP_DATABASE_URL, env.TALMO_BATCH_DATABASE_URL), env.SESSION_SECRET, env[LEGACY_ACK_ENV]].filter((x): x is string => !!x);
  const log = (l: string) => o.log(redact(l, secrets));
  const fail = (code: number, msg: string): CutoverResult => {
    res.exitCode = code;
    res.problems.push(msg);
    log(`[cutover] 停止: ${msg}(マーカー作成なし・Next起動なし)`);
    return res;
  };
  const deps: CutoverDeps = {
    migrate: runLegacyMigration,
    verify: verifyLegacyData,
    verifyRestart: (i) => verifyRestartReadiness(i, root),
    startNext: defaultStartNext(root),
    now: () => new Date(),
    ...o.deps,
  };

  // 1. 必須envと禁止env(fail-closed)
  const missing = REQUIRED_ENV.filter((k) => !env[k]);
  if (missing.length) return fail(2, `必須の環境変数が未設定です: ${missing.join(", ")}`);
  if (env.DATABASE_URL) return fail(2, "DATABASE_URL(管理ロール)が設定されています。実行時には渡さないでください");
  const sha = env.TALMO_SOURCE_SHA256!.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) return fail(2, "TALMO_SOURCE_SHA256 は64桁の16進です");
  const source = env.TALMO_SOURCE_SQLITE_PATH!;
  const markerPath = env.TALMO_CUTOVER_MARKER_PATH!;
  if (!path.isAbsolute(source) || !path.isAbsolute(markerPath)) return fail(2, "移行元パスとマーカーのパスは絶対パスで指定してください");
  if (path.resolve(markerPath) === path.resolve(source) || path.resolve(markerPath).startsWith(`${path.resolve(source)}-`)) return fail(2, "マーカーのパスがSQLiteファイルと衝突します");
  const host = env.TALMO_EXPECT_DB_HOST!;
  const db = env.TALMO_EXPECT_DB_NAME!;
  try {
    const app = parseTarget(env.APP_DATABASE_URL, "APP_DATABASE_URL", { host, database: db });
    const batch = parseTarget(env.TALMO_BATCH_DATABASE_URL, "TALMO_BATCH_DATABASE_URL", { host, database: db });
    if (decodeURIComponent(app.url.username) !== APP_ROLE) return fail(2, `APP_DATABASE_URL のユーザーは ${APP_ROLE} である必要があります`);
    if (decodeURIComponent(batch.url.username) !== BATCH_ROLE) return fail(2, `TALMO_BATCH_DATABASE_URL のユーザーは ${BATCH_ROLE} である必要があります`);
  } catch (e) {
    return fail(2, e instanceof Error ? e.message : String(e));
  }
  if (!fs.existsSync(path.dirname(markerPath))) return fail(2, "マーカーの置き場所(ディレクトリ)がありません");
  const versions = repoMigrations(root).map((m) => m.name);
  const common = { sourcePath: source, expectSha256: sha, destUrl: env.TALMO_BATCH_DATABASE_URL, expectHost: host, expectDatabase: db };

  let marker: Marker | null;
  try {
    marker = readMarker(markerPath);
  } catch (e) {
    return fail(2, `マーカーを読めません: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (marker) {
    // 2回目以降: マーカー照合 → 読み取り専用の起動可否確認(データの完全一致は要求しない。切替後の正当な更新を許容する)
    const bad = markerMismatches(marker, { sha, host, db, versions });
    if (bad.length) return fail(3, `マーカーと現在の設定が一致しません: ${bad.join(", ")}`);
    log("[cutover] マーカーあり。移行はせず、移行元ファイル・接続・migration履歴・legacy表定義を読み取り専用で確認します");
    let rv: RestartCheck;
    try {
      rv = await deps.verifyRestart({ ...common, markerSha256: marker.sourceSha256 });
    } catch (e) {
      return fail(5, `起動前の確認が例外で終了: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!rv.ok) return fail(5, `起動前の確認に失敗しました: ${rv.problems.slice(0, 5).join(" / ")}`);
    res.verified = true;
    log("[cutover] 起動前の確認に合格(証跡ダイジェストは初回移行時のマーカーの値を保持)");
  } else {
    // 初回: 既存ツールで移行(確認値はツールが接続先・SHAと照合する)
    log("[cutover] マーカーなし(初回)。不変バックアップを移行します");
    let m: MigrationResult;
    try {
      m = await deps.migrate({ ...common, apply: true, ack: env[LEGACY_ACK_ENV], log });
    } catch (e) {
      return fail(4, `移行ツールが例外で終了: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (m.exitCode !== 0 || !m.committed) return fail(4, `移行に失敗しました(終了コード ${m.exitCode}): ${m.problems.slice(0, 3).join(" / ")}`);
    res.migrated = true;

    let v: VerifyResult;
    try {
      v = await deps.verify(common);
    } catch (e) {
      return fail(5, `検証が例外で終了: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!v.ok || !v.summary) return fail(5, `検証に失敗しました: ${v.error ?? v.diffs.slice(0, 5).join(" / ")}`);
    res.verified = true;
    log("[cutover] 検証合格(移行元と移行先が完全に一致)");

    const created: Marker = {
      version: 1,
      sourceSha256: sha,
      destHost: host,
      destDatabase: db,
      schemaMigrations: versions,
      evidenceDigest: combinedDigest(v.summary),
      completedAt: deps.now().toISOString(),
    };
    try {
      writeMarkerAtomic(markerPath, created);
    } catch (e) {
      return fail(6, `マーカーを作成できません: ${e instanceof Error ? e.message : String(e)}`);
    }
    res.markerWritten = true;
    log("[cutover] マーカーを作成しました");
  }

  if (o.checkOnly) {
    log("[cutover] --check-only: Next は起動しません");
    return res;
  }
  log("[cutover] Next を起動します(移行用の資格情報は子プロセスに渡しません)");
  res.started = true;
  res.exitCode = await deps.startNext(childEnv(env));
  return res;
}
