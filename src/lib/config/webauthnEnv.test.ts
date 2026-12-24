import { describe, it, expect } from "vitest";
import { loadWebAuthnConfig } from "./webauthnEnv";

const env = (o: Record<string, string>) => ({ NODE_ENV: "production", ...o }) as NodeJS.ProcessEnv;

describe("loadWebAuthnConfig: TALMO_PUBLIC_BASE_URL fallback", () => {
  it("導出: 明示設定が両方無ければ公開URLのホストと origin を使う", () => {
    const r = loadWebAuthnConfig(env({ TALMO_PUBLIC_BASE_URL: "https://app.talmo.example.jp" }));
    expect(r).toEqual({ ok: true, config: { rpId: "app.talmo.example.jp", rpName: "TALMO", origins: ["https://app.talmo.example.jp"] } });
  });

  it("何も無ければ unset のまま", () => {
    expect(loadWebAuthnConfig(env({}))).toEqual({ ok: false, reason: "unset", problems: [] });
  });

  it.each(["http://talmo.example.jp", "https://talmo.example.jp/", "https://talmo.example.jp/x", "https://u:p@talmo.example.jp", "https://TALMO.example.jp", "https://a.example.jp,https://b.example.jp", "https://*.example.jp", "talmo.example.jp", "https://localhost", "https://203.0.113.5"])(
    "不正な公開URLは導かず無効: %s",
    (base) => {
      const r = loadWebAuthnConfig(env({ TALMO_PUBLIC_BASE_URL: base }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("invalid");
    },
  );

  it("明示した組が優先される", () => {
    const r = loadWebAuthnConfig(env({ TALMO_PUBLIC_BASE_URL: "https://other.example.jp", TALMO_WEBAUTHN_RP_ID: "talmo.example.jp", TALMO_WEBAUTHN_ORIGINS: "https://app.talmo.example.jp" }));
    expect(r).toMatchObject({ ok: true, config: { rpId: "talmo.example.jp", origins: ["https://app.talmo.example.jp"] } });
  });

  it("片方だけの明示設定は公開URLがあっても不正", () => {
    const base = "https://app.talmo.example.jp";
    const a = loadWebAuthnConfig(env({ TALMO_PUBLIC_BASE_URL: base, TALMO_WEBAUTHN_RP_ID: "talmo.example.jp" }));
    const b = loadWebAuthnConfig(env({ TALMO_PUBLIC_BASE_URL: base, TALMO_WEBAUTHN_ORIGINS: base }));
    expect(a).toMatchObject({ ok: false, reason: "invalid", problems: ["origins_missing"] });
    expect(b).toMatchObject({ ok: false, reason: "invalid", problems: ["rp_id_missing"] });
  });

  it("ローカル開発: 非本番の http://localhost は導ける。明示設定も従来どおり", () => {
    expect(loadWebAuthnConfig({ TALMO_PUBLIC_BASE_URL: "http://localhost:3000" } as NodeJS.ProcessEnv)).toMatchObject({ ok: true, config: { rpId: "localhost", origins: ["http://localhost:3000"] } });
    expect(loadWebAuthnConfig({ TALMO_WEBAUTHN_RP_ID: "localhost", TALMO_WEBAUTHN_ORIGINS: "http://localhost:3000" } as NodeJS.ProcessEnv).ok).toBe(true);
  });
});
