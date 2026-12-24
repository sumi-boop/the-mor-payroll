/** 本人情報: 暗号化・入力検証・CSV・CSRF・レート制限(DB不要の単体試験) */
import { describe, it, expect, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { PiiCryptoError, decryptPii, encryptPii, isPiiEncryptionConfigured, currentKeyVersion } from "./pii";
import { EMPTY_PROFILE, buildCsv, completenessOf, csvCell, isComplete, missingLabels, saveProfileInput, toView } from "./privateProfile";
import { isSameOriginRequest } from "./csrf";
import { checkRateLimit, resetRateLimits } from "./rateLimit";

const key = () => randomBytes(32).toString("base64");
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NODE_ENV: "test", TALMO_PII_ENCRYPTION_KEY_V1: key(), ...extra });
const B = { companyId: "c1", employeeId: "e1" };
const SECRET = { name: "試験 太郎", accountNumber: "0012345", address: "東京都千代田区1-1" };

describe("暗号化(AES-256-GCM)", () => {
  it("往復でき、保存形式は v1.<nonce>.<tag>.<ct>。平文を含まない", () => {
    const e = env();
    const { encryptedPayload, keyVersion } = encryptPii(SECRET, B, e);
    expect(keyVersion).toBe(1);
    expect(encryptedPayload).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
    expect(encryptedPayload).not.toContain("0012345");
    expect(decryptPii(encryptedPayload, keyVersion, B, e)).toEqual(SECRET);
  });
  it("同じ内容でも毎回 nonce と暗号文が変わる", () => {
    const e = env();
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) seen.add(encryptPii(SECRET, B, e).encryptedPayload.split(".")[1]);
    expect(seen.size).toBe(50);
    expect(encryptPii(SECRET, B, e).encryptedPayload).not.toBe(encryptPii(SECRET, B, e).encryptedPayload);
  });
  it("AADが違う(別の従業員・別の法人・別の鍵版)と復号できない。別行への暗号文のコピーが通らない", () => {
    const e = env({ TALMO_PII_ENCRYPTION_KEY_V2: key() });
    const { encryptedPayload } = encryptPii(SECRET, B, e);
    expect(() => decryptPii(encryptedPayload, 1, { companyId: "c1", employeeId: "e2" }, e)).toThrow(PiiCryptoError);
    expect(() => decryptPii(encryptedPayload, 1, { companyId: "c2", employeeId: "e1" }, e)).toThrow(PiiCryptoError);
    // 同じ鍵でも鍵版(AAD)が違えば復号できない
    const same = key();
    const e2 = env({ TALMO_PII_ENCRYPTION_KEY_V1: same, TALMO_PII_ENCRYPTION_KEY_V2: same });
    const enc = encryptPii(SECRET, B, e2).encryptedPayload;
    expect(() => decryptPii(enc, 2, B, e2)).toThrow(PiiCryptoError);
  });
  it("改ざん(暗号文・タグ・nonce)は復号に失敗する。エラー文に平文・鍵は含まれない", () => {
    const e = env();
    const parts = encryptPii(SECRET, B, e).encryptedPayload.split(".");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const i of [1, 2, 3]) {
      const t = [...parts];
      t[i] = flip(t[i]);
      let msg = "";
      try {
        decryptPii(t.join("."), 1, B, e);
      } catch (x) {
        expect(x).toBeInstanceOf(PiiCryptoError);
        expect((x as PiiCryptoError).kind).toBe("decrypt");
        msg = (x as Error).message;
      }
      expect(msg).not.toBe("");
      expect(msg).not.toContain("0012345");
      expect(msg).not.toContain(e.TALMO_PII_ENCRYPTION_KEY_V1!);
    }
    expect(() => decryptPii("not-a-payload", 1, B, e)).toThrow(PiiCryptoError);
  });
  it("誤った鍵では復号できない", () => {
    const enc = encryptPii(SECRET, B, env()).encryptedPayload;
    expect(() => decryptPii(enc, 1, B, env())).toThrow(PiiCryptoError);
  });
  it("鍵の欠損・不正長・不正形式は fail closed(暗号化も復号もしない)。メッセージに鍵を含めない", () => {
    const bad = ["", "short", randomBytes(16).toString("base64"), randomBytes(33).toString("base64"), "!".repeat(44), key().slice(0, 43)];
    for (const k of bad) {
      const e: NodeJS.ProcessEnv = { NODE_ENV: "test", ...(k ? { TALMO_PII_ENCRYPTION_KEY_V1: k } : {}) };
      expect(isPiiEncryptionConfigured(e)).toBe(false);
      expect(() => encryptPii(SECRET, B, e)).toThrow(PiiCryptoError);
      try {
        encryptPii(SECRET, B, e);
      } catch (x) {
        expect((x as PiiCryptoError).kind).toBe("config");
        if (k) expect((x as Error).message).not.toContain(k);
      }
    }
    expect(() => encryptPii(SECRET, B, { NODE_ENV: "test" })).toThrow(/暗号鍵/);
  });
  it("鍵ローテーション: 現行版で暗号化し、旧版の行も旧版の鍵で復号できる。現行版の鍵が無ければ新規保存できない", () => {
    const k1 = key();
    const k2 = key();
    const old = encryptPii(SECRET, B, { NODE_ENV: "test", TALMO_PII_ENCRYPTION_KEY_V1: k1 });
    const e = { NODE_ENV: "test", TALMO_PII_ENCRYPTION_KEY_V1: k1, TALMO_PII_ENCRYPTION_KEY_V2: k2, TALMO_PII_CURRENT_KEY_VERSION: "2" } as NodeJS.ProcessEnv;
    expect(currentKeyVersion(e)).toBe(2);
    expect(decryptPii(old.encryptedPayload, old.keyVersion, B, e)).toEqual(SECRET); // 旧版は読める
    const renew = encryptPii(decryptPii(old.encryptedPayload, old.keyVersion, B, e), B, e); // 更新=現行鍵で再暗号化
    expect(renew.keyVersion).toBe(2);
    expect(decryptPii(renew.encryptedPayload, 2, B, e)).toEqual(SECRET);
    expect(() => encryptPii(SECRET, B, { NODE_ENV: "test", TALMO_PII_ENCRYPTION_KEY_V1: k1, TALMO_PII_CURRENT_KEY_VERSION: "2" })).toThrow(PiiCryptoError);
    expect(() => currentKeyVersion({ TALMO_PII_CURRENT_KEY_VERSION: "0" } as NodeJS.ProcessEnv)).toThrow(PiiCryptoError);
  });
});

const valid = {
  ...EMPTY_PROFILE, name: "試験 太郎", nameKana: "シケン タロウ", birthDate: "1990-04-01",
  postalCode: "100-0001", prefecture: "東京都", city: "千代田区", street: "千代田1-1", stationName: "東京",
  phone: "03-1234-5678", email: "a@example.com",
  bankCode: "0001", bankName: "みずほ", branchCode: "001", branchName: "本店", accountType: "ordinary" as const, accountNumber: "0012345", accountHolderKana: "シケン タロウ",
  expectedVersion: 0,
};

describe("入力検証(Zod strict)", () => {
  it("正常な入力は正規化される(郵便番号・電話はハイフン除去、口座番号は先頭ゼロを保持した文字列)", () => {
    const r = saveProfileInput.parse(valid);
    expect(r.postalCode).toBe("1000001");
    expect(r.phone).toBe("0312345678");
    expect(r.accountNumber).toBe("0012345");
    expect(typeof r.accountNumber).toBe("string");
    expect(saveProfileInput.parse({ ...valid, accountNumber: "０１２３４５６７", bankCode: "０００１" }).accountNumber).toBe("01234567"); // 全角数字
  });
  it("形式の不正を拒否する", () => {
    const bad: Record<string, unknown> = {
      postalCode: "12345", phone: "123", email: "x", bankCode: "123", branchCode: "1234", accountNumber: "123", accountType: "savings",
      birthDate: "2030-01-01", nameKana: "しけん", accountHolderKana: "山田", name: "あ".repeat(61),
    };
    for (const [k, v] of Object.entries(bad)) expect(saveProfileInput.safeParse({ ...valid, [k]: v }).success, k).toBe(false);
    expect(saveProfileInput.safeParse({ ...valid, accountNumber: "123456789" }).success).toBe(false); // 9桁
    expect(saveProfileInput.safeParse({ ...valid, birthDate: "1990-02-30" }).success).toBe(false);
  });
  it("未知のキー(マイナンバー・法人ID・従業員ID・権限)は拒否される(保存されない)", () => {
    for (const extra of [{ myNumber: "123456789012" }, { mynumber: "1" }, { individualNumber: "1" }, { companyId: "x" }, { employeeId: "x" }, { role: "payroll" }, { dependents: [] }])
      expect(saveProfileInput.safeParse({ ...valid, ...extra }).success, Object.keys(extra)[0]).toBe(false);
  });
  it("本人向けの表示には完全な口座番号が含まれない", () => {
    const v = toView(saveProfileInput.parse(valid) as never);
    expect(JSON.stringify(v)).not.toContain("0012345");
    expect(v).toMatchObject({ bankAccountLast4: "2345", bankAccountConfigured: true });
  });
  it("完了状況(bitset)", () => {
    expect(completenessOf(EMPTY_PROFILE)).toBe(0);
    expect(completenessOf(saveProfileInput.parse(valid) as never)).toBe(31);
    expect(completenessOf({ ...(saveProfileInput.parse(valid) as never as typeof EMPTY_PROFILE), currentSameAsResident: false })).toBe(31 - 2);
  });
  it("住所は任意: 空のまま保存でき、未入力・未完了にならない。入力した住所の検証は残り、旧データ(bit 2なし)も完了のまま", () => {
    const blank = saveProfileInput.parse({ ...valid, postalCode: "", prefecture: "", city: "", street: "", building: "" });
    expect(blank.postalCode).toBe("");
    const c = completenessOf(blank as never);
    expect(c).toBe(31 - 2); // bit 2 は「住所入力済み」の参考のまま
    expect(isComplete(c)).toBe(true);
    expect(missingLabels(c)).toEqual([]);
    expect(missingLabels(1 | 4 | 16)).toEqual([]); // 旧データ
    expect(isComplete(31)).toBe(true);
    expect(missingLabels(0)).not.toContain("住所");
    expect(missingLabels(0)).toEqual(["氏名・カナ・生年月日", "最寄駅", "振込口座"]);
    expect(saveProfileInput.safeParse({ ...valid, postalCode: "12345" }).success).toBe(false);
    expect(saveProfileInput.safeParse({ ...valid, currentSameAsResident: false, currentPostalCode: "abc" }).success).toBe(false);
  });
});

describe("CSV", () => {
  it("先頭が = + - @ タブ CR LF のセルは無害化される。二重引用符はエスケープ", () => {
    for (const v of ["=1+1", "+81", "-1", "@SUM(A1)", "\tx", "\rx", "\nx"]) expect(csvCell(v), JSON.stringify(v)).toBe(`"'${v}"`);
    expect(csvCell('a"b')).toBe('"a""b"');
    expect(csvCell("普通")).toBe('"普通"');
  });
  it("UTF-8 BOM付き・CRLF。既定は口座列なし、口座を含める指定のときだけ口座番号が出る", () => {
    const p = saveProfileInput.parse({ ...valid, name: "=HYPERLINK(1)" }) as never;
    const plain = buildCsv([{ employeeNumber: "A-1", profile: p }], { includeBank: false });
    expect([...plain.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const t = plain.subarray(3).toString("utf8");
    expect(t).toContain("\r\n");
    expect(t).toContain(`"'=HYPERLINK(1)"`);
    expect(t).not.toContain("0012345");
    expect(t).not.toContain("口座");
    const full = buildCsv([{ employeeNumber: "A-1", profile: p }], { includeBank: true }).subarray(3).toString("utf8");
    expect(full).toContain('"0012345"');
    expect(full).toContain("普通");
  });
});

describe("同一オリジン確認", () => {
  const h = (o: Record<string, string>) => ({ get: (n: string) => o[n.toLowerCase()] ?? null });
  it("Origin の host が一致すれば許可、違えば拒否。Originが無ければ Sec-Fetch-Site で判定", () => {
    expect(isSameOriginRequest(h({ host: "talmo.example", origin: "https://talmo.example" }))).toBe(true);
    expect(isSameOriginRequest(h({ host: "talmo.example", origin: "https://evil.example" }))).toBe(false);
    expect(isSameOriginRequest(h({ host: "talmo.example", origin: "null" }))).toBe(false);
    expect(isSameOriginRequest(h({ host: "talmo.example", origin: "https://talmo.example.evil.example" }))).toBe(false);
    expect(isSameOriginRequest(h({ host: "talmo.example", "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(isSameOriginRequest(h({ host: "talmo.example", "sec-fetch-site": "same-origin" }))).toBe(true);
    expect(isSameOriginRequest(h({ "x-forwarded-host": "talmo.example", host: "internal:3000", origin: "https://talmo.example" }))).toBe(true);
  });
});

describe("レート制限", () => {
  beforeEach(() => resetRateLimits());
  it("窓内の上限を超えると429。利用者・操作ごとに別に数え、窓が過ぎれば戻る", () => {
    for (let i = 0; i < 3; i++) checkRateLimit("u1", "x", 3, 1000, 0);
    expect(() => checkRateLimit("u1", "x", 3, 1000, 10)).toThrow(/多すぎ/);
    expect(() => checkRateLimit("u2", "x", 3, 1000, 10)).not.toThrow();
    expect(() => checkRateLimit("u1", "y", 3, 1000, 10)).not.toThrow();
    expect(() => checkRateLimit("u1", "x", 3, 1000, 1500)).not.toThrow();
  });
});
