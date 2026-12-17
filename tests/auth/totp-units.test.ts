import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { accountLabelFor, base32Decode, base32Encode, hotp, normalizeTotpInput, otpauthUri, totp, totpStep, verifyTotp } from "@/lib/auth/totp";
import { decryptTotpSecret, encryptTotpSecret, TotpCryptoError } from "@/lib/auth/totpCrypto";
import { generateRecoveryCode, generateRecoveryCodeSet, hashRecoveryCode, matchRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } from "@/lib/auth/recoveryCodes";

const ascii = (s: string) => Buffer.from(s, "ascii");

describe("RFC 4226 / RFC 6238 のテストベクトル", () => {
  it("HOTP(RFC 4226 Appendix D)", () => {
    const secret = ascii("12345678901234567890");
    const want = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    want.forEach((code, i) => expect(hotp(secret, i)).toBe(code));
  });

  it("TOTP(RFC 6238 Appendix B。SHA1/SHA256/SHA512、8桁)", () => {
    const s1 = ascii("12345678901234567890");
    const s256 = ascii("12345678901234567890123456789012");
    const s512 = ascii("1234567890123456789012345678901234567890123456789012345678901234");
    const cases: [number, string, string, string][] = [
      [59, "94287082", "46119246", "90693936"],
      [1111111109, "07081804", "68084774", "25091201"],
      [1111111111, "14050471", "67062674", "99943326"],
      [1234567890, "89005924", "91819424", "93441116"],
      [2000000000, "69279037", "90698825", "38618901"],
      [20000000000, "65353130", "77737706", "47863826"],
    ];
    for (const [t, a, b, c] of cases) {
      expect(totp(s1, t * 1000, 8, "sha1")).toBe(a);
      expect(totp(s256, t * 1000, 8, "sha256")).toBe(b);
      expect(totp(s512, t * 1000, 8, "sha512")).toBe(c);
    }
  });
});

describe("base32", () => {
  it("往復でき、RFC 4648 のベクトルと一致する", () => {
    expect(base32Encode(ascii("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString("ascii")).toBe("foobar");
    const b = randomBytes(20);
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
  });
  it("不正な文字を拒否する", () => {
    expect(() => base32Decode("AB1!")).toThrow();
  });
});

describe("verifyTotp(時計ずれ±1 step)", () => {
  const key = randomBytes(20);
  const now = 1_800_000_000_000;
  const step = totpStep(now);
  it("現在・前・次の step は通り、一致した step を返す", () => {
    expect(verifyTotp(key, totp(key, now), now)).toBe(step);
    expect(verifyTotp(key, totp(key, now - 30_000), now)).toBe(step - 1);
    expect(verifyTotp(key, totp(key, now + 30_000), now)).toBe(step + 1);
  });
  it("±2 step 以上ずれたコードは通らない", () => {
    expect(verifyTotp(key, totp(key, now - 60_000), now)).toBeNull();
    expect(verifyTotp(key, totp(key, now + 60_000), now)).toBeNull();
  });
  it("形式不正・別の鍵のコードは通らない。空白とハイフンは許容する", () => {
    expect(verifyTotp(key, "12345", now)).toBeNull();
    expect(verifyTotp(key, 123456, now)).toBeNull();
    expect(verifyTotp(key, totp(randomBytes(20), now), now)).toBeNull();
    const c = totp(key, now);
    expect(verifyTotp(key, `${c.slice(0, 3)} ${c.slice(3)}`, now)).toBe(step);
    expect(normalizeTotpInput("１２３４５６")).toBe("123456");
  });
});

describe("otpauth URI", () => {
  it("issuer は TALMO で、PII を含まない仮名のラベルを使う", () => {
    const label = accountLabelFor("payroll", "user-123");
    expect(label).toMatch(/^payroll-[0-9a-f]{6}$/);
    const uri = otpauthUri("JBSWY3DPEHPK3PXP", label);
    expect(uri.startsWith("otpauth://totp/TALMO:payroll-")).toBe(true);
    expect(uri).toContain("issuer=TALMO");
    expect(uri).toContain("period=30");
    expect(uri).toContain("digits=6");
    expect(uri).not.toContain("user-123");
  });
  it("不正なラベル・秘密を拒否する(メールアドレスなどは載せられない)", () => {
    expect(() => otpauthUri("JBSWY3DPEHPK3PXP", "a@example.com")).toThrow();
    expect(() => otpauthUri("not base32!", "x")).toThrow();
  });
});

describe("TOTP秘密の暗号化(PII鍵とは別)", () => {
  const key = randomBytes(32).toString("base64");
  const env = { TALMO_TOTP_ENCRYPTION_KEY_V1: key } as unknown as NodeJS.ProcessEnv;
  const who = { companyId: "c1", userId: "u1" };
  it("往復でき、暗号文に平文が含まれない", () => {
    const secret = base32Encode(randomBytes(20));
    const { encrypted, keyVersion } = encryptTotpSecret(secret, who, env);
    expect(keyVersion).toBe(1);
    expect(encrypted).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(encrypted).not.toContain(secret);
    expect(decryptTotpSecret(encrypted, keyVersion, who, env)).toBe(secret);
  });
  it("別の利用者・別の法人・別の鍵版・別の鍵では復号できない", () => {
    const { encrypted } = encryptTotpSecret("JBSWY3DPEHPK3PXP", who, env);
    expect(() => decryptTotpSecret(encrypted, 1, { companyId: "c1", userId: "u2" }, env)).toThrow(TotpCryptoError);
    expect(() => decryptTotpSecret(encrypted, 1, { companyId: "c2", userId: "u1" }, env)).toThrow(TotpCryptoError);
    expect(() => decryptTotpSecret(encrypted, 2, who, { ...env, TALMO_TOTP_ENCRYPTION_KEY_V2: key } as NodeJS.ProcessEnv)).toThrow(TotpCryptoError);
    const other = { TALMO_TOTP_ENCRYPTION_KEY_V1: randomBytes(32).toString("base64") } as unknown as NodeJS.ProcessEnv;
    expect(() => decryptTotpSecret(encrypted, 1, who, other)).toThrow(TotpCryptoError);
  });
  it("PII用の鍵だけでは動かない(TOTP鍵が無ければ fail closed)。エラーに鍵・秘密を含めない", () => {
    const piiOnly = { TALMO_PII_ENCRYPTION_KEY_V1: key } as unknown as NodeJS.ProcessEnv;
    try {
      encryptTotpSecret("JBSWY3DPEHPK3PXP", who, piiOnly);
      throw new Error("should fail");
    } catch (e) {
      expect(e).toBeInstanceOf(TotpCryptoError);
      expect(String((e as Error).message)).not.toContain(key);
    }
  });
  it("改ざんした暗号文は復号できない", () => {
    const { encrypted } = encryptTotpSecret("JBSWY3DPEHPK3PXP", who, env);
    const parts = encrypted.split(".");
    parts[3] = Buffer.from(Buffer.from(parts[3], "base64url").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64url");
    expect(() => decryptTotpSecret(parts.join("."), 1, who, env)).toThrow(TotpCryptoError);
  });
});

describe("回復コード", () => {
  it("10個・形式 XXXXX-XXXXX・紛らわしい文字なし・重複なし", async () => {
    const { plain, rows } = await generateRecoveryCodeSet();
    expect(plain).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(plain).size).toBe(RECOVERY_CODE_COUNT);
    for (const c of plain) expect(c).toMatch(/^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
    expect(rows).toHaveLength(RECOVERY_CODE_COUNT);
    for (const r of rows) {
      expect(r.salt).toMatch(/^[0-9a-f]{32}$/);
      expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(plain.some((p) => r.hash.includes(p.replace("-", "").toLowerCase()))).toBe(false);
    }
  });
  it("同じコードでも salt により hash が異なる", async () => {
    const c = generateRecoveryCode();
    const a = await hashRecoveryCode(c);
    const b = await hashRecoveryCode(c);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
  });
  it("入力の揺れ(小文字・空白・ハイフン無し)を許し、一致したコードの id を返す", async () => {
    const codes = [generateRecoveryCode(), generateRecoveryCode()];
    const cands = await Promise.all(codes.map(async (c, i) => ({ id: `id${i}`, ...(await (async () => { const h = await hashRecoveryCode(c); return { salt: h.salt, codeHash: h.hash }; })()) })));
    expect(await matchRecoveryCode(codes[1].toLowerCase().replace("-", " "), cands)).toBe("id1");
    expect(await matchRecoveryCode("AAAAA-AAAAA", cands)).toBeNull();
    expect(await matchRecoveryCode(12345, cands)).toBeNull();
    expect(normalizeRecoveryCode("O0O0O-I1I1I")).toBeNull();
  });
});
