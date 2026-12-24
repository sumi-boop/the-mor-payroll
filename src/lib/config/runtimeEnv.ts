/**
 * 本番の起動時検査(fail closed)。弱い・不正・危険な設定のまま起動させない。純粋関数(server-only なし)。
 *
 * 検査(production のとき error。それ以外のときは検査しない):
 *  - SESSION_SECRET: 32文字以上・単純でない・見本/仮の語でない
 *  - PII暗号鍵(TALMO_PII_ENCRYPTION_KEY_V<現行版>)/ TOTP暗号鍵(TALMO_TOTP_ENCRYPTION_KEY_V<現行版>): 32 byteのbase64・弱い並びでない・PII鍵とTOTP鍵は別の値
 *  - メール: TALMO_EMAIL_PROVIDER=capture(送信せず捨てる試験用)は拒否
 *  - 定時実行: TALMO_SCHEDULER_SECRET が無い/短い/弱いと拒否(未保護の定時実行を作らない)
 *  - DB: APP_DATABASE_URL 必須・ユーザーは talmo_app・TLS(内部・外部とも sslmode=require 以上。ループバックのみ例外)・管理/移行URLを実行時に持ち込まない・
 *        APP と 管理/バッチ が同じ資格情報でない・接続プール/タイムアウトの値が範囲内
 *  - 公開URL(設定されていれば https)
 * 秘密の値はメッセージにもログにも出さない(環境変数の「名前」と理由だけ)。
 */
import { describeUrl, isEncryptedMode, LOOPBACK, readDbLimits } from "./dbConfig";
import { loadWebAuthnConfig } from "./webauthnEnv";

export type Issue = { code: string; severity: "error" | "warn"; message: string };
export type EnvCheck = { ok: boolean; production: boolean; issues: Issue[] };

export const APP_DB_ROLE = "talmo_app";

export function isProductionEnv(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "production" || env.TALMO_ENV === "production";
}

// 見本・仮の値によくある「語」(6文字以上)。乱数で生成した値に偶然含まれることはまずないので、誤検出(例: hex に 1234 や abcd が現れる)を避けるため短い並びは含めない。
// 単調な値(同じ文字の繰り返し・種類が少ない)は別に distinct 数で拒否する
const PLACEHOLDER = /(change.?me|changeit|secret|password|passwd|example|sample|dummy|default|placeholder)/i;

/** 値が単純すぎないか(同じ文字の繰り返し・種類が少ない・見本らしい語を含む) */
function weakString(v: string, minDistinct: number): boolean {
  return new Set(v).size < minDistinct || /^(.)\1+$/.test(v) || PLACEHOLDER.test(v);
}

function parseKey(raw: string | undefined): Buffer | null {
  if (!raw || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) return null;
  const b = Buffer.from(raw, "base64");
  return b.length === 32 ? b : null;
}

/** 32 byteの鍵として弱い(ほぼ同じ値の繰り返し・連番・種類が極端に少ない)か */
function weakKey(k: Buffer): boolean {
  if (new Set(k).size < 12) return true;
  let seq = 0;
  for (let i = 1; i < k.length; i++) if ((k[i] - k[i - 1] + 256) % 256 === 1) seq++;
  return seq >= 24;
}

function currentVersion(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 1;
  return /^[1-9]\d?$/.test(raw) ? Number(raw) : null;
}

function allKeys(env: NodeJS.ProcessEnv, prefix: string): Buffer[] {
  const out: Buffer[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (new RegExp(`^${prefix}_V\\d{1,2}$`).test(k)) {
      const b = parseKey(v);
      if (b) out.push(b);
    }
  }
  return out;
}

export type ValidateOptions = {
  /** 検査を強制する(省略時は NODE_ENV / TALMO_ENV から判定) */
  production?: boolean;
  /**
   * runtime: Next(アプリ本体)のプロセス。管理/バッチのDB URLを持ち込まない。
   * wrapper: 起動ラッパー(scripts/talmo-start.ts)。バッチ用URLは起動前確認のために持つ(Nextの子プロセスには渡さない)。
   */
  context?: "runtime" | "wrapper";
};

export function validateRuntimeEnv(env: NodeJS.ProcessEnv, opts: ValidateOptions = {}): EnvCheck {
  const production = opts.production ?? isProductionEnv(env);
  const context = opts.context ?? "runtime";
  const issues: Issue[] = [];
  const err = (code: string, message: string) => issues.push({ code, severity: "error", message });
  const warn = (code: string, message: string) => issues.push({ code, severity: "warn", message });
  if (!production) return { ok: true, production, issues };

  // --- セッション署名鍵 ---
  const ss = env.SESSION_SECRET;
  if (!ss) err("session_secret_missing", "SESSION_SECRET が未設定です");
  else if (ss.length < 32) err("session_secret_short", "SESSION_SECRET が短すぎます(32文字以上のランダムな値にしてください)");
  else if (weakString(ss, 12)) err("session_secret_weak", "SESSION_SECRET が単純・見本らしい値です(ランダムに生成した値にしてください)");

  // --- PII鍵 / TOTP鍵 ---
  const piiV = currentVersion(env.TALMO_PII_CURRENT_KEY_VERSION);
  const piiRaw = piiV === null ? undefined : env[`TALMO_PII_ENCRYPTION_KEY_V${piiV}`];
  const pii = parseKey(piiRaw);
  if (piiV === null) err("pii_key_version_invalid", "TALMO_PII_CURRENT_KEY_VERSION が正しくありません");
  else if (!pii) err("pii_key_invalid", `TALMO_PII_ENCRYPTION_KEY_V${piiV} が未設定または形式不正です(32 byteの標準base64)`);
  else if (weakKey(pii)) err("pii_key_weak", `TALMO_PII_ENCRYPTION_KEY_V${piiV} が弱い値です(乱数で生成してください)`);

  const totpV = currentVersion(env.TALMO_TOTP_CURRENT_KEY_VERSION);
  const totpRaw = totpV === null ? undefined : env[`TALMO_TOTP_ENCRYPTION_KEY_V${totpV}`];
  const totp = parseKey(totpRaw);
  if (totpV === null) err("totp_key_version_invalid", "TALMO_TOTP_CURRENT_KEY_VERSION が正しくありません");
  else if (!totp) err("totp_key_invalid", `TALMO_TOTP_ENCRYPTION_KEY_V${totpV} が未設定または形式不正です(32 byteの標準base64)`);
  else if (weakKey(totp)) err("totp_key_weak", `TALMO_TOTP_ENCRYPTION_KEY_V${totpV} が弱い値です(乱数で生成してください)`);
  if (totp && allKeys(env, "TALMO_PII_ENCRYPTION_KEY").some((k) => k.equals(totp))) {
    err("totp_key_reused", "TALMO_TOTP_ENCRYPTION_KEY がPII暗号鍵と同じ値です(用途ごとに別の鍵にしてください)");
  }
  if (ss && totpRaw && ss === totpRaw) err("totp_key_reused", "TALMO_TOTP_ENCRYPTION_KEY が SESSION_SECRET と同じ値です");

  // --- メール(captureは送信せず捨てる試験用) ---
  if ((env.TALMO_EMAIL_PROVIDER ?? "").trim().toLowerCase() === "capture") err("email_capture", "TALMO_EMAIL_PROVIDER=capture は本番では使えません(送信されずに成功に見えてしまいます)");

  // --- 定時実行 ---
  const sch = env.TALMO_SCHEDULER_SECRET?.trim();
  if (!sch) err("scheduler_unprotected", "TALMO_SCHEDULER_SECRET が未設定です(定時実行を署名で保護できません)");
  else if (sch.length < 32 || weakString(sch, 12)) err("scheduler_secret_weak", "TALMO_SCHEDULER_SECRET が短い・単純な値です(32文字以上のランダムな値にしてください)");

  // --- QR打刻の署名鍵(専用。他の鍵と別の値) ---
  const qr = env.TALMO_PUNCH_QR_SECRET;
  if (!qr || !qr.trim()) err("punch_qr_secret_missing", "TALMO_PUNCH_QR_SECRET が未設定です(QR打刻のQRを署名できません)");
  else if (qr.length < 32 || weakString(qr, 12)) err("punch_qr_secret_weak", "TALMO_PUNCH_QR_SECRET が短い・単純・見本らしい値です(32文字以上のランダムな値にしてください)");
  else if ([ss, env.TALMO_SCHEDULER_SECRET?.trim(), totpRaw, piiRaw].some((other) => other !== undefined && other === qr)) {
    err("punch_qr_secret_reused", "TALMO_PUNCH_QR_SECRET が他の鍵(SESSION_SECRET・定時実行・暗号鍵)と同じ値です(用途ごとに別の値にしてください)");
  }

  // --- DB ---
  const app = describeUrl(env.APP_DATABASE_URL);
  if (!env.APP_DATABASE_URL) err("app_db_url_missing", "APP_DATABASE_URL が未設定です(アプリ通常ロール talmo_app の接続先)");
  else if (!app) err("app_db_url_invalid", "APP_DATABASE_URL を解釈できません");
  else {
    if (app.user !== APP_DB_ROLE) err("app_db_wrong_role", `APP_DATABASE_URL のユーザーが ${APP_DB_ROLE} ではありません(管理・移行・バッチ用のロールで実行しないでください)`);
    // 内部ホスト(Render の dpg-…)・外部ホストとも、sslmode=require 以上が必須(平文の例外はない)。ループバック(手元の使い捨てDB)のみ除く
    if (!LOOPBACK.has(app.host)) {
      if (!isEncryptedMode(app.sslmode)) err("app_db_tls_required", "APP_DATABASE_URL にTLSの指定がありません(?sslmode=require 以上を指定してください。disable/allow/prefer・指定なしは不可)");
      else if (app.sslmode === "require" && !env.TALMO_DB_SSL_CA_PEM) warn("app_db_tls_unverified", "sslmode=require は暗号化しますがサーバー証明書を検証しません。可能なら verify-full + TALMO_DB_SSL_CA_PEM にしてください");
    }
  }
  const sameCred = (a: string | undefined, b: string | undefined) => {
    const x = describeUrl(a);
    const y = describeUrl(b);
    if (!x || !y) return false;
    try {
      return x.host === y.host && x.port === y.port && x.database === y.database && x.user === y.user && new URL(a!).password === new URL(b!).password;
    } catch {
      return false;
    }
  };
  if (env.DATABASE_URL) {
    err("admin_url_present", "DATABASE_URL(管理・マイグレーション用)が実行環境にあります。実行時には設定しないでください(migrationは運用端末・使い捨てジョブから実行)");
    if (sameCred(env.APP_DATABASE_URL, env.DATABASE_URL)) err("app_url_is_admin", "APP_DATABASE_URL が管理用URLと同じ資格情報です");
  }
  if (env.TALMO_BATCH_DATABASE_URL) {
    if (context === "runtime") err("batch_url_present", "TALMO_BATCH_DATABASE_URL(バッチ・移行用)がアプリ本体の環境にあります。起動ラッパーだけが持ち、アプリには渡さないでください");
    if (sameCred(env.APP_DATABASE_URL, env.TALMO_BATCH_DATABASE_URL)) err("app_url_is_batch", "APP_DATABASE_URL がバッチ用URLと同じ資格情報です");
  }
  const { problems } = readDbLimits(env, "web");
  for (const p of problems) err("db_limits_invalid", p);

  // --- 公開URL ---
  const base = env.TALMO_PUBLIC_BASE_URL?.trim();
  if (base && !/^https:\/\/[^/\s]+$/.test(base)) err("public_base_url_not_https", "TALMO_PUBLIC_BASE_URL は https の origin(パス・末尾スラッシュなし)にしてください");

  // --- パスキー(WebAuthn)。未設定は警告(パスキーが使えないだけ。TOTP・既存アカウントは従来どおり)。設定があって不正なら起動拒否 ---
  const wa = loadWebAuthnConfig(env);
  if (!wa.ok && wa.reason === "unset") warn("webauthn_unconfigured", "TALMO_WEBAUTHN_RP_ID / TALMO_WEBAUTHN_ORIGINS が未設定で、TALMO_PUBLIC_BASE_URL からも導けません(店長・給与担当のパスキーは使えません。認証アプリ(TOTP)は従来どおり使えます)");
  else if (!wa.ok) err("webauthn_config_invalid", `パスキーの設定が正しくありません(${wa.problems.join(", ")})。TALMO_WEBAUTHN_RP_ID は小文字のドメイン名、TALMO_WEBAUTHN_ORIGINS は RP ID と同じドメイン配下の https の origin(カンマ区切り)にしてください`);
  else if (base && !wa.config.origins.includes(base)) warn("webauthn_origin_vs_public_base", "TALMO_PUBLIC_BASE_URL が TALMO_WEBAUTHN_ORIGINS に含まれていません(公開URLでパスキーを使えません)");

  return { ok: !issues.some((i) => i.severity === "error"), production, issues };
}

export class RuntimeEnvError extends Error {
  constructor(readonly issues: Issue[]) {
    super(`起動できません。環境変数の設定を確認してください: ${issues.filter((i) => i.severity === "error").map((i) => i.code).join(", ")}`);
    this.name = "RuntimeEnvError";
  }
}

/** エラーがあれば例外(コードと名前だけ。値は含めない) */
export function assertRuntimeEnv(env: NodeJS.ProcessEnv, opts: ValidateOptions = {}): EnvCheck {
  const r = validateRuntimeEnv(env, opts);
  if (!r.ok) throw new RuntimeEnvError(r.issues);
  return r;
}

export function formatIssues(issues: Issue[]): string[] {
  return issues.map((i) => `[${i.severity === "error" ? "NG" : "注意"}] ${i.code}: ${i.message}`);
}
