/**
 * DB接続の設定(接続プール上限・各種タイムアウト・application_name・TLS)。純粋関数(server-only なし)なので、Next・運用スクリプト・試験から共通で使う。
 *
 * 方針:
 *  - 値は環境変数で変えられるが、範囲を検査して不正値は「黙って既定にせず」エラーにする(本番では起動を止める)。
 *  - 既定は安全側: 文の実行時間・ロック待ち・トランザクション内の無操作に上限を付ける(暴走クエリ・ロック連鎖・接続リークの抑止)。
 *  - 接続文字列・パスワードはエラー文・ログに出さない。
 *  - TLS: URLの sslmode を明示的に解釈して pg の ssl 設定へ渡す(pgのバージョン差による意味の変化に依存しない)。
 */
import type { PoolConfig } from "pg";

export type DbProfile = "web" | "batch" | "worker";

export type DbLimits = {
  poolMax: number;
  idleTimeoutMs: number;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  applicationName: string;
};

type Spec = { env: string; key: keyof Omit<DbLimits, "applicationName">; min: number; max: number };
const SPECS: Spec[] = [
  { env: "DB_POOL_MAX", key: "poolMax", min: 1, max: 50 },
  { env: "DB_IDLE_TIMEOUT_MS", key: "idleTimeoutMs", min: 1_000, max: 600_000 },
  { env: "DB_CONNECTION_TIMEOUT_MS", key: "connectionTimeoutMs", min: 1_000, max: 60_000 },
  { env: "DB_STATEMENT_TIMEOUT_MS", key: "statementTimeoutMs", min: 1_000, max: 600_000 },
  { env: "DB_LOCK_TIMEOUT_MS", key: "lockTimeoutMs", min: 100, max: 60_000 },
  { env: "DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", key: "idleInTransactionTimeoutMs", min: 1_000, max: 600_000 },
];

/** 既定値。web は対話的なリクエスト用(短め)、batch は一回限りの移行・検証用(長めの文を許す)、worker は定時処理 */
export const DB_DEFAULTS: Record<DbProfile, DbLimits> = {
  web: { poolMax: 10, idleTimeoutMs: 30_000, connectionTimeoutMs: 10_000, statementTimeoutMs: 30_000, lockTimeoutMs: 5_000, idleInTransactionTimeoutMs: 60_000, applicationName: "talmo-web" },
  worker: { poolMax: 4, idleTimeoutMs: 30_000, connectionTimeoutMs: 10_000, statementTimeoutMs: 60_000, lockTimeoutMs: 5_000, idleInTransactionTimeoutMs: 60_000, applicationName: "talmo-worker" },
  batch: { poolMax: 4, idleTimeoutMs: 30_000, connectionTimeoutMs: 20_000, statementTimeoutMs: 300_000, lockTimeoutMs: 10_000, idleInTransactionTimeoutMs: 120_000, applicationName: "talmo-batch" },
};

const APP_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

export class DbConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`DB接続の設定が正しくありません: ${problems.join(" / ")}`);
    this.name = "DbConfigError";
  }
}

export function readDbLimits(env: NodeJS.ProcessEnv = process.env, profile: DbProfile = "web"): { limits: DbLimits; problems: string[] } {
  const limits: DbLimits = { ...DB_DEFAULTS[profile] };
  const problems: string[] = [];
  for (const s of SPECS) {
    const raw = env[s.env];
    if (raw === undefined || raw === "") continue;
    if (!/^\d{1,9}$/.test(raw.trim())) {
      problems.push(`${s.env} は整数で指定してください`);
      continue;
    }
    const n = Number(raw.trim());
    if (n < s.min || n > s.max) {
      problems.push(`${s.env} は ${s.min}〜${s.max} の範囲で指定してください`);
      continue;
    }
    limits[s.key] = n;
  }
  const name = env.DB_APPLICATION_NAME;
  if (name !== undefined && name !== "") {
    if (APP_NAME_RE.test(name)) limits.applicationName = name;
    else problems.push("DB_APPLICATION_NAME は英小文字・数字・._- の1〜63文字で指定してください");
  }
  return { limits, problems };
}

export type SslMode = "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full";
const SSL_MODES: SslMode[] = ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"];
export const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** URLのTLS指定。sslmode が無ければ ssl=true / ssl=1 を require 相当とみなし、どちらも無ければ null(指定なし) */
export function sslModeOf(url: URL): SslMode | null {
  const m = url.searchParams.get("sslmode");
  // 未知の値(綴り誤り等)は暗号化なしへ黙って落とさず、呼び出し側で拒否する(sslModeOf は null、buildPgConfig は例外)
  if (m !== null) return (SSL_MODES as string[]).includes(m) ? (m as SslMode) : null;
  const s = url.searchParams.get("ssl");
  if (s === "true" || s === "1") return "require";
  return null;
}

/** 通信が暗号化される指定か(require / verify-ca / verify-full)。disable・allow・prefer・指定なしは「暗号化を保証しない」 */
export const isEncryptedMode = (m: SslMode | null): boolean => m === "require" || m === "verify-ca" || m === "verify-full";

/**
 * 接続URLと上限から pg の接続設定を作る(connectionString は渡さず、項目ごとに渡す。pg が URL の sslmode を解釈し直さないようにするため)。
 * caPem は verify-ca / verify-full で使う信頼する認証局(任意。未指定ならOSの信頼ストア)。
 */
export function buildPgConfig(connectionUrl: string, limits: DbLimits, opts: { caPem?: string } = {}): PoolConfig {
  let url: URL;
  try {
    url = new URL(connectionUrl);
  } catch {
    throw new DbConfigError(["DB接続URLを解釈できません"]);
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new DbConfigError(["DB接続URLがPostgreSQLの形式ではありません"]);
  const mode = sslModeOf(url);
  if (mode === null && (url.searchParams.has("sslmode") || (url.searchParams.has("ssl") && !["true", "1", "false", "0"].includes(url.searchParams.get("ssl") ?? "")))) {
    throw new DbConfigError(["DB接続URLの sslmode / ssl の値が正しくありません(disable・allow・prefer・require・verify-ca・verify-full のいずれか)"]);
  }
  let ssl: PoolConfig["ssl"] = false;
  // require: libpq と同じ意味(TLSで暗号化する。CA(TALMO_DB_SSL_CA_PEM)を渡したときだけ、そのCAで証明書も検証する)。Render の内部・外部とも require 以上が必須
  // verify-ca / verify-full: 常に検証する(verify-full はホスト名も)。検証なしの指定(no-verify 等)・綴り誤りは受け付けない
  if (mode === "require") ssl = opts.caPem ? { rejectUnauthorized: true, ca: opts.caPem } : { rejectUnauthorized: false };
  else if (mode === "verify-full") ssl = { rejectUnauthorized: true, ...(opts.caPem ? { ca: opts.caPem } : {}) };
  else if (mode === "verify-ca") ssl = { rejectUnauthorized: true, checkServerIdentity: () => undefined, ...(opts.caPem ? { ca: opts.caPem } : {}) };
  else if (mode === "prefer" || mode === "allow") ssl = false; // 暗号化を保証しない指定。本番では起動時検査で拒否する

  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    ssl,
    max: limits.poolMax,
    idleTimeoutMillis: limits.idleTimeoutMs,
    connectionTimeoutMillis: limits.connectionTimeoutMs,
    statement_timeout: limits.statementTimeoutMs,
    lock_timeout: limits.lockTimeoutMs,
    idle_in_transaction_session_timeout: limits.idleInTransactionTimeoutMs,
    application_name: limits.applicationName,
  };
}

/** 運用スクリプト(1接続の pg.Client)用。接続文字列のままでよい(TLSはURLの指定に従う)。タイムアウトと application_name だけを足す */
export function batchClientConfig(connectionString: string, env: NodeJS.ProcessEnv = process.env, profile: DbProfile = "batch"): {
  connectionString: string; connectionTimeoutMillis: number; statement_timeout: number; lock_timeout: number; idle_in_transaction_session_timeout: number; application_name: string;
} {
  const { limits, problems } = readDbLimits(env, profile);
  if (problems.length) throw new DbConfigError(problems);
  return {
    connectionString,
    connectionTimeoutMillis: limits.connectionTimeoutMs,
    statement_timeout: limits.statementTimeoutMs,
    lock_timeout: limits.lockTimeoutMs,
    idle_in_transaction_session_timeout: limits.idleInTransactionTimeoutMs,
    application_name: limits.applicationName,
  };
}

/** 接続先の要約(秘密を含まない。ホスト・DB名・ユーザー・TLS指定だけ) */
export function describeUrl(raw: string | undefined): { host: string; port: string; database: string; user: string; sslmode: SslMode | null } | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return { host: u.hostname.replace(/^\[|\]$/g, ""), port: u.port || "5432", database: decodeURIComponent(u.pathname.replace(/^\//, "")), user: decodeURIComponent(u.username), sslmode: sslModeOf(u) };
  } catch {
    return null;
  }
}
