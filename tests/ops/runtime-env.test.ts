import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { assertRuntimeEnv, formatIssues, RuntimeEnvError, validateRuntimeEnv } from "@/lib/config/runtimeEnv";
import { buildPgConfig, DB_DEFAULTS, describeUrl, readDbLimits, batchClientConfig } from "@/lib/config/dbConfig";

const k = () => randomBytes(32).toString("base64");
const secret = () => randomBytes(32).toString("hex");
const good = (): NodeJS.ProcessEnv =>
  ({
    NODE_ENV: "production",
    SESSION_SECRET: secret(),
    TALMO_PII_ENCRYPTION_KEY_V1: k(),
    TALMO_TOTP_ENCRYPTION_KEY_V1: k(),
    TALMO_SCHEDULER_SECRET: secret(),
    TALMO_PUNCH_QR_SECRET: secret(),
    TALMO_EMAIL_PROVIDER: "resend",
    APP_DATABASE_URL: "postgresql://talmo_app:pw@db.internal.example:5432/talmo?sslmode=verify-full",
  }) as unknown as NodeJS.ProcessEnv;
const codes = (e: NodeJS.ProcessEnv, o = {}) => validateRuntimeEnv(e, o).issues.filter((i) => i.severity === "error").map((i) => i.code);

describe("本番の起動時検査(fail closed)", () => {
  it("正しい設定は通る。本番以外は検査しない", () => {
    expect(codes(good())).toEqual([]);
    expect(validateRuntimeEnv({ NODE_ENV: "development" } as unknown as NodeJS.ProcessEnv).ok).toBe(true);
  });
  it("弱い/短い SESSION_SECRET を拒否する", () => {
    expect(codes({ ...good(), SESSION_SECRET: "short" })).toContain("session_secret_short");
    expect(codes({ ...good(), SESSION_SECRET: "a".repeat(40) })).toContain("session_secret_weak");
    expect(codes({ ...good(), SESSION_SECRET: "please-change-me-please-change-me-1234" })).toContain("session_secret_weak");
    const e = good();
    delete e.SESSION_SECRET;
    expect(codes(e)).toContain("session_secret_missing");
  });
  it("PII鍵・TOTP鍵の欠損・不正・弱い値・同一値を拒否する", () => {
    const e1 = good();
    delete e1.TALMO_TOTP_ENCRYPTION_KEY_V1;
    expect(codes(e1)).toContain("totp_key_invalid");
    expect(codes({ ...good(), TALMO_PII_ENCRYPTION_KEY_V1: "short" })).toContain("pii_key_invalid");
    expect(codes({ ...good(), TALMO_TOTP_ENCRYPTION_KEY_V1: Buffer.alloc(32, 7).toString("base64") })).toContain("totp_key_weak");
    const same = k();
    expect(codes({ ...good(), TALMO_PII_ENCRYPTION_KEY_V1: same, TALMO_TOTP_ENCRYPTION_KEY_V1: same })).toContain("totp_key_reused");
  });
  it("captureメール・未保護のscheduler を拒否する", () => {
    expect(codes({ ...good(), TALMO_EMAIL_PROVIDER: "capture" })).toContain("email_capture");
    const e = good();
    delete e.TALMO_SCHEDULER_SECRET;
    expect(codes(e)).toContain("scheduler_unprotected");
    expect(codes({ ...good(), TALMO_SCHEDULER_SECRET: "short" })).toContain("scheduler_secret_weak");
  });
  it("QR打刻の署名鍵(TALMO_PUNCH_QR_SECRET)の欠落・短い・単純・他の鍵との同一値を拒否する", () => {
    const e = good();
    delete e.TALMO_PUNCH_QR_SECRET;
    expect(codes(e)).toContain("punch_qr_secret_missing");
    expect(codes({ ...good(), TALMO_PUNCH_QR_SECRET: "   " })).toContain("punch_qr_secret_missing");
    expect(codes({ ...good(), TALMO_PUNCH_QR_SECRET: "short" })).toContain("punch_qr_secret_weak");
    expect(codes({ ...good(), TALMO_PUNCH_QR_SECRET: "a".repeat(40) })).toContain("punch_qr_secret_weak");
    expect(codes({ ...good(), TALMO_PUNCH_QR_SECRET: "please-change-me-please-change-me-1234" })).toContain("punch_qr_secret_weak");
    const shared = secret();
    expect(codes({ ...good(), SESSION_SECRET: shared, TALMO_PUNCH_QR_SECRET: shared })).toContain("punch_qr_secret_reused");
    expect(codes({ ...good(), TALMO_SCHEDULER_SECRET: shared, TALMO_PUNCH_QR_SECRET: shared })).toContain("punch_qr_secret_reused");
    // 本番以外では検査しない
    const dev = good();
    delete dev.TALMO_PUNCH_QR_SECRET;
    expect(validateRuntimeEnv({ ...dev, NODE_ENV: "development" }).ok).toBe(true);
    // 検査結果に鍵の値を出さない
    const text = formatIssues(validateRuntimeEnv({ ...good(), TALMO_PUNCH_QR_SECRET: "weak-qr-value-1" }, { production: true }).issues).join("\n");
    expect(text).toContain("punch_qr_secret_weak");
    expect(text).not.toContain("weak-qr-value-1");
  });
  it("TLSなしDB・別ロール・管理URLの持ち込みを拒否する", () => {
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@db.example:5432/talmo" })).toContain("app_db_tls_required");
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@db.example:5432/talmo?sslmode=prefer" })).toContain("app_db_tls_required");
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@db.example:5432/talmo?sslmode=disable" })).toContain("app_db_tls_required");
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://postgres:pw@db.example:5432/talmo?sslmode=require" })).toContain("app_db_wrong_role");
    expect(codes({ ...good(), DATABASE_URL: "postgresql://admin:pw@db.example/talmo?sslmode=require" })).toContain("admin_url_present");
    expect(codes({ ...good(), TALMO_BATCH_DATABASE_URL: "postgresql://talmo_batch:pw@db.example/talmo?sslmode=require" })).toContain("batch_url_present");
    expect(codes({ ...good(), TALMO_BATCH_DATABASE_URL: "postgresql://talmo_batch:pw@db.example/talmo?sslmode=require" }, { context: "wrapper" })).not.toContain("batch_url_present");
    const e = good();
    delete e.APP_DATABASE_URL;
    expect(codes(e)).toContain("app_db_url_missing");
  });
  it("ループバックはTLS検査の例外(ローカル検証用)。外部・内部とも require 以上が必須。require はCA未指定なら注意(証明書未検証)を出す", () => {
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@127.0.0.1:5432/talmo" })).toEqual([]);
    const r = validateRuntimeEnv({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@db.example/talmo?sslmode=require" });
    expect(r.ok).toBe(true);
    expect(r.issues.some((i) => i.code === "app_db_tls_unverified")).toBe(true);
    const r2 = validateRuntimeEnv({ ...good(), TALMO_DB_SSL_CA_PEM: "-----BEGIN CERTIFICATE-----x", APP_DATABASE_URL: "postgresql://talmo_app:pw@db.example/talmo?sslmode=verify-full" });
    expect(r2.issues.some((i) => i.code === "app_db_tls_unverified")).toBe(false);
    // 検証なしの指定・綴り誤りは暗号化と認めない
    for (const m of ["no-verify", "requier", "prefer", "allow", "disable"]) expect(codes({ ...good(), APP_DATABASE_URL: `postgresql://talmo_app:pw@db.example/talmo?sslmode=${m}` }), m).toContain("app_db_tls_required");
  });
  it("Render内部ホスト(dpg-…)も同じ: sslmode=require 以上のみ。disable は、旧オプトイン用の環境変数・期待ホスト一致があっても拒否(平文の例外は存在しない)", () => {
    const url = "postgresql://talmo_app:pw@dpg-abc123-a/talmo?sslmode=disable";
    expect(codes({ ...good(), APP_DATABASE_URL: url })).toContain("app_db_tls_required");
    expect(codes({ ...good(), APP_DATABASE_URL: url, TALMO_EXPECT_DB_HOST: "dpg-abc123-a", TALMO_ALLOW_PLAINTEXT_INTERNAL_DB: "true" })).toContain("app_db_tls_required");
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@dpg-abc123-a/talmo" })).toContain("app_db_tls_required");
    expect(codes({ ...good(), APP_DATABASE_URL: "postgresql://talmo_app:pw@dpg-abc123-a/talmo?sslmode=require" })).toEqual([]);
    // 例外の仕組みがソースに残っていない
    const src = fs.readFileSync("src/lib/config/runtimeEnv.ts", "utf8") + fs.readFileSync("scripts/lib/managed-db.ts", "utf8");
    expect(src).not.toMatch(/PLAINTEXT|plaintextInternal|internalPlain/);
  });
  it("ランダムに生成した秘密が、偶然 1234 や abcd を含んでも拒否しない(語の見本だけを弾く)", () => {
    const s = "9f3a1234c7d2abcd0000e5b16a48f9d27c3b8e1a5d4f60718293a4b5c6d7e8f9";
    expect(codes({ ...good(), SESSION_SECRET: s, TALMO_SCHEDULER_SECRET: s.split("").reverse().join("") })).toEqual([]);
  });
  it("プール/タイムアウトが範囲外なら拒否する", () => {
    expect(codes({ ...good(), DB_POOL_MAX: "500" })).toContain("db_limits_invalid");
    expect(codes({ ...good(), DB_STATEMENT_TIMEOUT_MS: "abc" })).toContain("db_limits_invalid");
    expect(codes({ ...good(), DB_APPLICATION_NAME: "bad name!" })).toContain("db_limits_invalid");
  });
  it("assertRuntimeEnv は例外を投げ、メッセージ・issue に秘密の値を含めない", () => {
    const e = { ...good(), SESSION_SECRET: "weakweakweakweakweakweakweakweakweakweak", TALMO_EMAIL_PROVIDER: "capture" };
    try {
      assertRuntimeEnv(e);
      throw new Error("should fail");
    } catch (err) {
      expect(err).toBeInstanceOf(RuntimeEnvError);
      const text = String((err as Error).message) + formatIssues((err as RuntimeEnvError).issues).join("\n");
      for (const v of [e.SESSION_SECRET, e.TALMO_PII_ENCRYPTION_KEY_V1, e.TALMO_TOTP_ENCRYPTION_KEY_V1, e.TALMO_SCHEDULER_SECRET, "pw@"]) expect(text).not.toContain(v as string);
    }
  });
});

describe("DB接続の上限と安全な既定値", () => {
  it("既定値は web/worker/batch で異なり、タイムアウトが有効", () => {
    for (const p of ["web", "worker", "batch"] as const) {
      const d = DB_DEFAULTS[p];
      expect(d.statementTimeoutMs).toBeGreaterThan(0);
      expect(d.lockTimeoutMs).toBeGreaterThan(0);
      expect(d.idleInTransactionTimeoutMs).toBeGreaterThan(0);
      expect(d.poolMax).toBeGreaterThan(0);
      expect(d.applicationName).toMatch(/^talmo/);
    }
    expect(new Set(Object.values(DB_DEFAULTS).map((d) => d.applicationName)).size).toBe(3);
  });
  it("環境変数で上書きでき、不正値は problems に出る", () => {
    const r = readDbLimits({ DB_POOL_MAX: "7", DB_APPLICATION_NAME: "talmo-x" } as unknown as NodeJS.ProcessEnv, "web");
    expect(r.limits.poolMax).toBe(7);
    expect(r.limits.applicationName).toBe("talmo-x");
    expect(r.problems).toEqual([]);
    expect(readDbLimits({ DB_POOL_MAX: "0" } as unknown as NodeJS.ProcessEnv, "web").problems).toHaveLength(1);
  });
  it("pg設定にタイムアウト・application_name・TLSが反映される。パスワードは describeUrl に出ない", () => {
    const { limits } = readDbLimits({} as NodeJS.ProcessEnv, "web");
    const c = buildPgConfig("postgresql://talmo_app:p%40Zq9@db.example:6543/talmo?sslmode=verify-full", limits);
    expect(c.statement_timeout).toBe(limits.statementTimeoutMs);
    expect(c.lock_timeout).toBe(limits.lockTimeoutMs);
    expect(c.idle_in_transaction_session_timeout).toBe(limits.idleInTransactionTimeoutMs);
    expect(c.application_name).toBe(limits.applicationName);
    expect(c.max).toBe(limits.poolMax);
    expect(c.password).toBe("p@Zq9");
    expect(c.ssl).toMatchObject({ rejectUnauthorized: true });
    // require は暗号化(CAを渡せばそのCAで検証)。検証なしの指定(no-verify)や綴り誤りは受け付けない
    expect(buildPgConfig("postgresql://u:p@db/x?sslmode=require", limits).ssl).toMatchObject({ rejectUnauthorized: false });
    expect(buildPgConfig("postgresql://u:p@db/x?sslmode=require", limits, { caPem: "CA" }).ssl).toMatchObject({ rejectUnauthorized: true, ca: "CA" });
    expect(() => buildPgConfig("postgresql://u:p@db/x?sslmode=no-verify", limits)).toThrow();
    expect(() => buildPgConfig("postgresql://u:p@db/x?sslmode=requier", limits)).toThrow(); // 綴り誤りを平文接続へ黙って落とさない
    expect(buildPgConfig("postgresql://u:p@127.0.0.1/x", limits).ssl).toBe(false);
    expect(JSON.stringify(describeUrl("postgresql://talmo_app:p%40Zq9@db.example:6543/talmo?sslmode=require"))).not.toContain("Zq9");
    expect(() => buildPgConfig("mysql://x", limits)).toThrow();
    expect(batchClientConfig("postgresql://u:p@127.0.0.1/x", {} as NodeJS.ProcessEnv)).toBeTruthy();
  });
});
