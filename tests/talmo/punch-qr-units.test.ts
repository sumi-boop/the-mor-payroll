/**
 * 動的QR打刻: QRトークン・リンク・店長確認の判定(純粋関数。DBなし)。
 * 正しい署名・期限・リンクが受け付けられ、期限切れ・改ざん・不正な形式・他の鍵の署名・http・パス付きの公開URLが拒否されることを、通常の入力で確認する。
 */
import { describe, expect, it } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import {
  PUNCH_QR_PATH,
  QR_REFRESH_SEC,
  QR_TTL_SEC,
  punchDisplayUrl,
  punchQrBaseUrl,
  punchQrUrl,
  qrSecretFrom,
  signQrToken,
  verifyQrToken,
} from "@/lib/talmo/punchQr";
import { REVIEW_WINDOW_MINUTES, reviewFor } from "@/lib/talmo/services/punch";
import { parseJst } from "@/lib/talmo/time";

const secret = randomBytes(32).toString("hex");
const other = randomBytes(32).toString("hex");
const ids = { companyId: "co-A-0001", storeId: "st-A-0001", sessionId: "ds-A-0001" };
const t0 = new Date("2026-12-17T01:00:00Z");
const at = (sec: number) => new Date(t0.getTime() + sec * 1000);

describe("QRトークンの署名と期限", () => {
  it("正しい署名・期限内のトークンは受け付けられ、中身は法人・店舗・表示セッション・時刻だけ(個人情報なし)", () => {
    const { token, expiresAt } = signQrToken(ids, t0, secret);
    const v = verifyQrToken(token, at(1), secret);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.payload).toMatchObject({ v: 1, c: ids.companyId, s: ids.storeId, d: ids.sessionId });
    expect(Object.keys(v.payload).sort()).toEqual(["c", "d", "exp", "iat", "s", "v"]);
    expect(expiresAt.getTime() - t0.getTime()).toBe(QR_TTL_SEC * 1000);
  });

  it("有効期限は最長45秒。更新間隔(30秒)より長く、発行側が長い期限を指定しても45秒に切り詰める", () => {
    expect(QR_REFRESH_SEC).toBe(30);
    expect(QR_TTL_SEC).toBe(45);
    const { token } = signQrToken(ids, t0, secret, 3600);
    const v = verifyQrToken(token, t0, secret);
    expect(v.ok && v.payload.exp - v.payload.iat).toBe(45);
  });

  it("期限の境界: 44秒後は有効、45秒後は期限切れ。署名だけ確認する用途(通信再送)では期限切れでも署名の正しさは確認できる", () => {
    const { token } = signQrToken(ids, t0, secret);
    expect(verifyQrToken(token, at(44), secret).ok).toBe(true);
    expect(verifyQrToken(token, at(45), secret)).toEqual({ ok: false, reason: "expired" });
    expect(verifyQrToken(token, at(600), secret)).toEqual({ ok: false, reason: "expired" });
    expect(verifyQrToken(token, at(600), secret, { checkExpiry: false }).ok).toBe(true);
  });

  it("発行時刻が未来(許容5秒を超える)のトークンは受け付けない", () => {
    const { token } = signQrToken(ids, at(60), secret);
    expect(verifyQrToken(token, t0, secret)).toEqual({ ok: false, reason: "not_yet_valid" });
    expect(verifyQrToken(token, at(56), secret).ok).toBe(true);
  });

  it("別の鍵の署名・改ざんされた中身・署名の欠落・不正な形式は、中身を読まずに拒否する", () => {
    const { token } = signQrToken(ids, t0, secret);
    const [body, sig] = token.split(".");
    expect(verifyQrToken(token, t0, other)).toEqual({ ok: false, reason: "bad_signature" });
    const forged = Buffer.from(JSON.stringify({ v: 1, c: "co-B-0001", s: ids.storeId, d: ids.sessionId, iat: 1_781_000_000, exp: 1_781_000_045 }), "utf8").toString("base64url");
    expect(verifyQrToken(`${forged}.${sig}`, t0, secret)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyQrToken(`${body}.${sig.slice(0, -1)}${sig.endsWith("A") ? "E" : "A"}`, t0, secret).ok).toBe(false);
    for (const bad of ["", "abc", `${body}`, `${body}.`, `.${sig}`, `${body}.${sig}.x`, null, undefined, 42, {}]) {
      expect(verifyQrToken(bad, t0, secret).ok, String(bad)).toBe(false);
    }
  });

  it("署名が正しくても、有効期間が最長を超える・版が違うペイロードは拒否する", () => {
    // 正しい鍵で署名された(=発行側の不具合を想定した)長すぎる有効期間
    const make = (p: object) => {
      const body = Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
      return `${body}.${createHmac("sha256", secret).update("talmo-punch-qr-v1\n").update(body).digest().toString("base64url")}`;
    };
    const iat = Math.floor(t0.getTime() / 1000);
    expect(verifyQrToken(make({ v: 1, c: "c", s: "s", d: "d", iat, exp: iat + 3600 }), t0, secret)).toEqual({ ok: false, reason: "malformed" });
    expect(verifyQrToken(make({ v: 2, c: "c", s: "s", d: "d", iat, exp: iat + 30 }), t0, secret)).toEqual({ ok: false, reason: "unsupported" });
    expect(verifyQrToken(make({ v: 1, c: "c", s: "s", d: "d", iat, exp: iat }), t0, secret)).toEqual({ ok: false, reason: "malformed" });
  });

  it("署名鍵は32文字以上が必須(未設定・短い値は使えない)", () => {
    expect(() => qrSecretFrom({} as NodeJS.ProcessEnv)).toThrow();
    expect(() => qrSecretFrom({ TALMO_PUNCH_QR_SECRET: "short" } as unknown as NodeJS.ProcessEnv)).toThrow();
    expect(qrSecretFrom({ TALMO_PUNCH_QR_SECRET: secret } as unknown as NodeJS.ProcessEnv)).toBe(secret);
  });
});

describe("QRのリンク(自サービスのHTTPSアドレスに固定・トークンはフラグメント)", () => {
  const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;
  it("リンクは https の自サービス + 固定パス + #t=<トークン>。トークンはクエリ・パスに置かない", () => {
    const { token } = signQrToken(ids, t0, secret);
    const url = punchQrUrl(token, env({ TALMO_PUBLIC_BASE_URL: "https://talmo.example.test" }));
    expect(url).toBe(`https://talmo.example.test${PUNCH_QR_PATH}#t=${token}`);
    const u = new URL(url);
    expect(u.protocol).toBe("https:");
    expect(u.search).toBe("");
    expect(u.pathname).toBe("/talmo/punch");
    expect(u.hash).toBe(`#t=${token}`);
    expect(punchDisplayUrl("D".repeat(43), env({ TALMO_PUBLIC_BASE_URL: "https://talmo.example.test" }))).toBe("https://talmo.example.test/punch-display#t=" + "D".repeat(43));
  });

  it("公開URLが未設定・http(本番)・パス/クエリ付き・別形式なら、リンクを作らない。非本番のループバックのhttpだけ許す", () => {
    expect(() => punchQrBaseUrl(env({}))).toThrow();
    expect(() => punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "http://talmo.example.test" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "https://talmo.example.test/app" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "https://talmo.example.test/" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "https://talmo.example.test?x=1" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "javascript:alert(1)" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "http://localhost:3000", NODE_ENV: "production" }))).toThrow();
    expect(punchQrBaseUrl(env({ TALMO_PUBLIC_BASE_URL: "http://localhost:3000", NODE_ENV: "development" }))).toBe("http://localhost:3000");
  });

  it("私設IPv4のhttpは、開発・非本番・LAN originと公開URLが完全一致のときだけ。本番や不一致・非私設・資格情報付きは拒否", () => {
    const lan = "http://192.168.0.10:3000";
    const ok = { NODE_ENV: "development", TALMO_PUBLIC_BASE_URL: lan, TALMO_DEV_QR_LAN_ORIGIN: lan };
    expect(punchQrBaseUrl(env(ok))).toBe(lan);
    expect(punchQrBaseUrl(env({ ...ok, TALMO_PUBLIC_BASE_URL: "http://10.1.2.3:3000", TALMO_DEV_QR_LAN_ORIGIN: "http://10.1.2.3:3000" }))).toBe("http://10.1.2.3:3000");
    // 本番では動かない
    expect(() => punchQrBaseUrl(env({ ...ok, NODE_ENV: "production" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ ...ok, TALMO_ENV: "production" }))).toThrow();
    expect(() => punchQrBaseUrl(env({ ...ok, NODE_ENV: "test" }))).toThrow();
    // 未指定・不一致・RFC1918以外・資格情報・パス
    expect(() => punchQrBaseUrl(env({ NODE_ENV: "development", TALMO_PUBLIC_BASE_URL: lan }))).toThrow();
    expect(() => punchQrBaseUrl(env({ ...ok, TALMO_DEV_QR_LAN_ORIGIN: "http://192.168.0.11:3000" }))).toThrow();
    for (const bad of ["http://172.32.0.1:3000", "http://8.8.8.8:3000", "http://192.169.0.1:3000", "http://user:pw@192.168.0.10:3000", "http://192.168.0.10:3000/x"]) {
      expect(() => punchQrBaseUrl(env({ ...ok, TALMO_PUBLIC_BASE_URL: bad, TALMO_DEV_QR_LAN_ORIGIN: bad }))).toThrow();
    }
  });
});

describe("店長確認の判定(公開シフトから60分を超える・シフトがない)", () => {
  const shift = (date: string, s: string, e: string) => ({ date, startAt: parseJst(date, s), endAt: parseJst(e < s ? date.replace(/\d+$/, (d) => String(Number(d) + 1).padStart(2, "0")) : date, e) });
  const day = "2026-12-07";
  const shifts = [shift(day, "10:00", "18:00")];

  it("出勤: ちょうど60分のずれまでは確認不要。61分で確認(out_of_window)。シフトがなければ no_shift", () => {
    expect(REVIEW_WINDOW_MINUTES).toBe(60);
    expect(reviewFor("clock_in", parseJst(day, "10:00"), day, shifts)).toBeNull();
    expect(reviewFor("clock_in", parseJst(day, "09:00"), day, shifts)).toBeNull();
    expect(reviewFor("clock_in", parseJst(day, "11:00"), day, shifts)).toBeNull();
    expect(reviewFor("clock_in", parseJst(day, "08:59"), day, shifts)).toEqual({ reason: "out_of_window", deviationMinutes: 61 });
    expect(reviewFor("clock_in", parseJst(day, "11:01"), day, shifts)).toEqual({ reason: "out_of_window", deviationMinutes: 61 });
    expect(reviewFor("clock_in", parseJst(day, "10:00"), day, [])).toEqual({ reason: "no_shift", deviationMinutes: null });
    // 別の日のシフトしかない
    expect(reviewFor("clock_in", parseJst(day, "10:00"), day, [shift("2026-12-09", "10:00", "18:00")])).toEqual({ reason: "no_shift", deviationMinutes: null });
  });

  it("退勤: 出勤した日のシフトの終了時刻との差で判定する。休憩の打刻は対象外", () => {
    expect(reviewFor("clock_out", parseJst(day, "18:00"), day, shifts)).toBeNull();
    expect(reviewFor("clock_out", parseJst(day, "19:00"), day, shifts)).toBeNull();
    expect(reviewFor("clock_out", parseJst(day, "19:01"), day, shifts)).toEqual({ reason: "out_of_window", deviationMinutes: 61 });
    expect(reviewFor("clock_out", parseJst(day, "18:00"), day, [])).toEqual({ reason: "no_shift", deviationMinutes: null });
    expect(reviewFor("break_start", parseJst(day, "03:00"), day, [])).toBeNull();
    expect(reviewFor("break_end", parseJst(day, "03:00"), day, shifts)).toBeNull();
  });

  it("日またぎ: 22:00〜翌06:00のシフトは、翌朝の退勤(出勤日のシフトの終了)と照合する。日付が変わる前の早い出勤は翌日0時開始のシフトと照合する", () => {
    const night = [shift(day, "22:00", "06:00")];
    expect(night[0].endAt.toISOString()).toBe(parseJst("2026-12-08", "06:00").toISOString());
    expect(reviewFor("clock_in", parseJst(day, "21:30"), day, night)).toBeNull();
    expect(reviewFor("clock_out", parseJst("2026-12-08", "06:10"), day, night)).toBeNull();
    expect(reviewFor("clock_out", parseJst("2026-12-08", "07:10"), day, night)).toEqual({ reason: "out_of_window", deviationMinutes: 70 });
    const earlyNext = [shift("2026-12-08", "00:30", "08:00")];
    expect(reviewFor("clock_in", parseJst(day, "23:40"), day, earlyNext)).toBeNull();
  });
});
