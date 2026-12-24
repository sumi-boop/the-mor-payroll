import { describe, it, expect } from "vitest";

vi_env();
function vi_env() { process.env.SESSION_SECRET = "phase-b-test-secret-phase-b-test-secret"; }

import { sessionBindingKey } from "@/lib/auth/passkeyDb";
import { PASSKEY_ALGORITHMS } from "@/lib/auth/passkey";

describe("パスキーのチャレンジの結び付き(セッション識別子 + 用途 + 利用者 + 両方の版)", () => {
  const base = { sid: "AAAAAAAAAAAAAAAAAAAAAA", authAt: 1_800_000_000, sessionVersion: 1, twoFactorVersion: 2 };
  it("同じ秒(同じ authAt)に始まった別のセッションは、結び付きが一致しない", () => {
    const a = sessionBindingKey("u1", "login", base);
    const b = sessionBindingKey("u1", "login", { ...base, sid: "BBBBBBBBBBBBBBBBBBBBBB" });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
  it("用途・利用者・どちらの版が違っても一致しない。同じ入力なら安定", () => {
    const k = sessionBindingKey("u1", "login", base);
    expect(sessionBindingKey("u1", "login", base)).toBe(k);
    expect(sessionBindingKey("u1", "step_up", base)).not.toBe(k);
    expect(sessionBindingKey("u2", "login", base)).not.toBe(k);
    expect(sessionBindingKey("u1", "login", { ...base, sessionVersion: 2 })).not.toBe(k);
    expect(sessionBindingKey("u1", "login", { ...base, twoFactorVersion: 3 })).not.toBe(k);
  });
  it("authAt は同一性に使わない(鮮度のみ)。識別子の無い古いセッションは null(再ログインが必要)", () => {
    expect(sessionBindingKey("u1", "login", { ...base, authAt: base.authAt + 1 })).toBe(sessionBindingKey("u1", "login", base));
    expect(sessionBindingKey("u1", "login", { ...base, sid: undefined })).toBeNull();
  });
  it("受け付けるアルゴリズムは ES256 / EdDSA / RS256 のみ", () => {
    expect([...PASSKEY_ALGORITHMS].sort((a, b) => a - b)).toEqual([-257, -8, -7]);
  });
});
