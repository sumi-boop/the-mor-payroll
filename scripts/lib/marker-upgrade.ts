/**
 * 切替マーカーの schemaMigrations 更新ツール(運用者用)。
 *
 * 背景: マーカーの schemaMigrations は初回移行時のリポジトリmigration列。後からmigrationが追加されると、
 * 起動ラッパー(cutover.ts)はマーカー不一致で停止する(終了コード3)。追加migrationは managed bootstrap が適用する。
 * このツールは「適用済みであることを読み取り専用で検証できた後に限り」マーカーの schemaMigrations だけを更新する。
 *
 *  - 更新候補: 既存マーカーの schemaMigrations が、リポジトリのmigration列の「厳密な先頭一致(真の接頭辞)」であるときだけ。
 *  - 保持・照合: 移行元SHA・移行先host/DB・証跡ダイジェスト・初回 completedAt は変更しない(SHA/host/DB は env と照合)。
 *  - 検証: 既存の verifyRestartReadiness(TALMO_BATCH_DATABASE_URL・読み取り専用)が、全migration履歴・legacy表定義・SQLite不変性に合格すること。
 *  - 既定は plan(ファイル変更なし)。--apply と強い確認値(TALMO_MARKER_UPGRADE_ACK)の両方が必要。
 *  - 更新は、同じディレクトリへ元ファイルのバックアップ(fsync・内容照合)→ 一時ファイルへ書込+fsync → rename で原子的置換 → ディレクトリfsync。
 *  - DBへは書かない(DDL/DMLなし。DROP/TRUNCATE/DELETEなし)。SQLiteも変更しない。秘密値は出力しない。
 */
import fs from "node:fs";
import path from "node:path";
import { verifyRestartReadiness, type Marker, type RestartCheck, type RestartCheckInput } from "./cutover";
import { BATCH_ROLE, describeTarget, parseTarget, redact, repoMigrations, secretsOf } from "./managed-db";

export const MARKER_UPGRADE_ACK_ENV = "TALMO_MARKER_UPGRADE_ACK";

const MARKER_KEYS = ["completedAt", "destDatabase", "destHost", "evidenceDigest", "schemaMigrations", "sourceSha256", "version"];

/** 確認値は 接続先・移行元SHA(先頭12桁)・更新前後のmigration件数と最終名に結び付く */
export function markerUpgradeAck(host: string, db: string, sha256: string, from: string[], to: string[]): string {
  return `UPGRADE-TALMO-CUTOVER-MARKER:${host}/${db}:${sha256.slice(0, 12)}:${from.length}->${to.length}:${to[to.length - 1]}`;
}

export interface UpgradeDeps {
  verifyRestart: (i: RestartCheckInput) => Promise<RestartCheck>;
  now: () => Date;
}

export interface UpgradeOptions {
  env: NodeJS.ProcessEnv;
  apply: boolean;
  log: (line: string) => void;
  deps?: Partial<UpgradeDeps>;
  root?: string;
}

export interface UpgradeResult {
  /** 0=成功(planの合格・適用・更新不要を含む) 2=設定不備 3=更新候補でない/確認値不備 5=検証不合格 6=書込失敗 */
  exitCode: number;
  candidate: boolean;
  verified: boolean;
  updated: boolean;
  backupPath?: string;
  problems: string[];
}

export function isStrictPrefix(prefix: unknown, full: string[]): prefix is string[] {
  return Array.isArray(prefix) && prefix.length > 0 && prefix.length < full.length && prefix.every((v, i) => typeof v === "string" && v === full[i]);
}

function fsyncDir(dir: string) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeNewFileSynced(file: string, data: Buffer | string, mode: number) {
  const fd = fs.openSync(file, "wx", mode); // 既存なら失敗(上書きしない)
  try {
    fs.writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw e;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* 既に閉じている */
    }
  }
}

/**
 * マーカーを原子的に置換する。
 * 1) 元ファイルの内容を再読込し、計画時と同一であることを確認(競合変更の検出)
 * 2) 同じディレクトリに元ファイルのバックアップを作成(wx・fsync・内容照合)
 * 3) 新内容を一時ファイルに書いて fsync → rename(同一FS内の原子的置換)→ ディレクトリ fsync
 * どこで失敗しても元マーカーは変更されない(rename より前に失敗する/rename は全か無か)。
 */
export function replaceMarkerAtomic(markerPath: string, original: Buffer, next: Marker, stamp: string): string {
  const dir = path.dirname(markerPath);
  const current = fs.readFileSync(markerPath);
  if (!current.equals(original)) throw new Error("マーカーが計画後に変更されています。最初からやり直してください");

  const backup = `${markerPath}.bak-${stamp}`;
  writeNewFileSynced(backup, original, 0o600);
  if (!fs.readFileSync(backup).equals(original)) {
    fs.rmSync(backup, { force: true });
    throw new Error("バックアップの内容が元ファイルと一致しません");
  }
  fsyncDir(dir);

  const tmp = `${markerPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeNewFileSynced(tmp, `${JSON.stringify(next, null, 2)}\n`, 0o644);
    fs.renameSync(tmp, markerPath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fsyncDir(dir);
  return backup;
}

export async function runMarkerUpgrade(o: UpgradeOptions): Promise<UpgradeResult> {
  const root = o.root ?? process.cwd();
  const env = o.env;
  const res: UpgradeResult = { exitCode: 0, candidate: false, verified: false, updated: false, problems: [] };
  const secrets = [...secretsOf(env.TALMO_BATCH_DATABASE_URL, env.APP_DATABASE_URL), env[MARKER_UPGRADE_ACK_ENV], env.SESSION_SECRET].filter((x): x is string => !!x);
  const log = (l: string) => o.log(redact(l, secrets));
  const fail = (code: number, msg: string): UpgradeResult => {
    res.exitCode = code;
    res.problems.push(msg);
    log(`[marker-upgrade] 停止: ${msg}(マーカーは変更していません)`);
    return res;
  };
  const deps: UpgradeDeps = { verifyRestart: (i) => verifyRestartReadiness(i, root), now: () => new Date(), ...o.deps };

  // 1. 入力(fail-closed)
  const required = ["TALMO_BATCH_DATABASE_URL", "TALMO_SOURCE_SQLITE_PATH", "TALMO_SOURCE_SHA256", "TALMO_EXPECT_DB_HOST", "TALMO_EXPECT_DB_NAME", "TALMO_CUTOVER_MARKER_PATH"];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) return fail(2, `必須の環境変数が未設定です: ${missing.join(", ")}`);
  if (env.DATABASE_URL) return fail(2, "DATABASE_URL(管理ロール)が設定されています。このツールには渡さないでください");
  const sha = env.TALMO_SOURCE_SHA256!.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) return fail(2, "TALMO_SOURCE_SHA256 は64桁の16進です");
  const markerPath = env.TALMO_CUTOVER_MARKER_PATH!;
  const source = env.TALMO_SOURCE_SQLITE_PATH!;
  if (!path.isAbsolute(markerPath) || !path.isAbsolute(source)) return fail(2, "移行元パスとマーカーのパスは絶対パスで指定してください");
  const host = env.TALMO_EXPECT_DB_HOST!;
  const db = env.TALMO_EXPECT_DB_NAME!;
  try {
    const t = parseTarget(env.TALMO_BATCH_DATABASE_URL, "TALMO_BATCH_DATABASE_URL", { host, database: db });
    if (decodeURIComponent(t.url.username) !== BATCH_ROLE) return fail(2, `TALMO_BATCH_DATABASE_URL のユーザーは ${BATCH_ROLE} である必要があります`);
    log(`[marker-upgrade] 接続先: ${describeTarget(t)}`);
  } catch (e) {
    return fail(2, e instanceof Error ? e.message : String(e));
  }

  // 2. マーカーを読み、更新候補か判定(元のバイト列を保持)
  let original: Buffer;
  let marker: Marker;
  try {
    const st = fs.lstatSync(markerPath);
    if (!st.isFile()) return fail(2, "マーカーが通常のファイルではありません");
    original = fs.readFileSync(markerPath);
    marker = JSON.parse(original.toString("utf8")) as Marker;
  } catch (e) {
    return fail(2, `マーカーを読めません: ${e instanceof Error ? e.message : String(e)}`);
  }
  const keys = marker && typeof marker === "object" ? Object.keys(marker).sort() : [];
  if (keys.join() !== MARKER_KEYS.join() || marker.version !== 1) return fail(3, "マーカーの形式が想定と一致しません(キー・version)");
  const bad: string[] = [];
  if (marker.sourceSha256 !== sha) bad.push("移行元SHA-256");
  if (marker.destHost !== host) bad.push("移行先ホスト");
  if (marker.destDatabase !== db) bad.push("移行先DB名");
  if (typeof marker.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(marker.evidenceDigest)) bad.push("証跡ダイジェスト");
  if (typeof marker.completedAt !== "string" || Number.isNaN(Date.parse(marker.completedAt))) bad.push("完了時刻");
  if (bad.length) return fail(3, `マーカーが現在の設定と一致しません: ${bad.join(", ")}`);

  const want = repoMigrations(root).map((m) => m.name);
  const have = marker.schemaMigrations;
  if (Array.isArray(have) && have.length === want.length && have.every((v, i) => v === want[i])) {
    log("[marker-upgrade] マーカーは既にリポジトリのmigration列と一致しています。更新不要です");
    return res;
  }
  if (!isStrictPrefix(have, want)) return fail(3, "マーカーの schemaMigrations がリポジトリのmigration列の厳密な先頭一致ではありません(更新対象外)");
  res.candidate = true;
  const added = want.slice(have.length);
  log(`[marker-upgrade] 更新候補: ${have.length}件 → ${want.length}件(追加: ${added.join(", ")})`);

  // 3. 読み取り専用の検証(全migration履歴・legacy定義・SQLite不変性)。不合格なら何も書かない
  let rv: RestartCheck;
  try {
    rv = await deps.verifyRestart({ sourcePath: source, expectSha256: sha, markerSha256: marker.sourceSha256, destUrl: env.TALMO_BATCH_DATABASE_URL, expectHost: host, expectDatabase: db });
  } catch (e) {
    return fail(5, `検証が例外で終了: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!rv.ok) return fail(5, `検証に失敗しました(追加migrationが未適用の可能性: managed bootstrap を先に実行): ${rv.problems.slice(0, 5).join(" / ")}`);
  res.verified = true;
  log("[marker-upgrade] 検証合格(全migration履歴・legacy表定義・SQLite不変性)");

  // 4. plan はここまで
  const ack = markerUpgradeAck(host, db, sha, have, want);
  if (!o.apply) {
    log("[marker-upgrade] plan: ファイルは変更していません。適用するには --apply と次の確認値が必要です:");
    log(`  ${MARKER_UPGRADE_ACK_ENV}='${ack}'`);
    return res;
  }
  if (env[MARKER_UPGRADE_ACK_ENV] !== ack) {
    res.exitCode = 3;
    res.problems.push("確認値が未設定または不一致");
    log(`[marker-upgrade] 拒否: ${MARKER_UPGRADE_ACK_ENV} が未設定または不一致です。値は「${ack}」(マーカーは変更していません)`);
    return res;
  }

  // 5. 適用: schemaMigrations 以外は元の値をそのまま保持
  const next: Marker = { ...marker, schemaMigrations: want };
  const stamp = deps.now().toISOString().replace(/[-:.]/g, "");
  try {
    res.backupPath = replaceMarkerAtomic(markerPath, original, next, `${stamp}-${have.length}to${want.length}`);
  } catch (e) {
    res.backupPath = undefined;
    return fail(6, `マーカーを更新できません: ${e instanceof Error ? e.message : String(e)}`);
  }
  res.updated = true;
  log(`[marker-upgrade] マーカーを更新しました。バックアップ: ${res.backupPath}`);
  log("[marker-upgrade] 次: 再デプロイして起動ラッパーが合格することを確認してください(手順書 §7-A)");
  return res;
}
