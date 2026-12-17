import { describe, expect, it, vi } from "vitest";
import { checkPassword, normalizeLoginId, PASSWORD_MIN_LENGTH } from "@/lib/auth/passwordPolicy";
import { TOKEN_RE, hashIfWellFormed, hashToken, newToken } from "@/lib/auth/secretToken";
import { signScheduler, verifySchedulerSignature } from "@/lib/notify/schedulerAuth";
import { createResendProvider } from "@/lib/notify/email/resend";
import { createCaptureProvider, clearCapturedEmails, getCapturedEmails } from "@/lib/notify/email/capture";
import { EmailSendError, registerEmailProvider, resolveEmailProvider } from "@/lib/notify/email";
import * as M from "@/lib/notify/messages";
import { notifyConfigStatus, schedulerSecret } from "@/lib/notify/config";
import { normalizeVerifier } from "@/lib/auth/accountFlows";
import { deriveInvitationStatus } from "@/lib/talmo/services/accounts";
import { inviteLinkPath, resetLinkPath } from "@/lib/notify/links";

describe("パスワード方針", () => {
  it("12文字未満・72バイト超・制御文字・前後の空白を拒否する", () => {
    expect(checkPassword("Ab3$xyz").ok).toBe(false);
    expect(checkPassword("a".repeat(PASSWORD_MIN_LENGTH - 1)).ok).toBe(false);
    expect(checkPassword("Zq7!".repeat(19)).ok).toBe(false); // 76バイト
    expect(checkPassword("Valid-horse-staple\u0007").ok).toBe(false);
    expect(checkPassword(" valid-horse-staple-9").ok).toBe(false);
  });
  it("漏えいしやすい語・繰り返し・連番・ID/氏名を含むものを拒否する", () => {
    for (const p of ["password1234", "Password!2026", "123456789012", "qwertyuiop12", "aaaaaaaaaaaa", "abababababab", "abcdefghijkl", "talmo-talmo-1"]) {
      expect(checkPassword(p).ok, p).toBe(false);
    }
    expect(checkPassword("tanaka-hanako-77x", { loginId: "tanaka-hanako" }).ok).toBe(false);
    expect(checkPassword("田中太郎-sunrise-91", { names: ["田中太郎"] }).ok).toBe(false);
  });
  it("長く推測されにくいものは文字種の強制なしで許可する", () => {
    expect(checkPassword("correct horse battery staple").ok).toBe(true);
    expect(checkPassword("m7Qe-lunar-pickle-42").ok).toBe(true);
  });
  it("エラー文にパスワードそのものを含めない", () => {
    const r = checkPassword("password1234");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).not.toContain("password1234");
  });
  it("ログインIDの正規化", () => {
    expect(normalizeLoginId("  Hanako_T@Example.com ")).toBe("hanako_t@example.com");
    expect(normalizeLoginId("ab")).toBeNull();
    expect(normalizeLoginId("bad id")).toBeNull();
    expect(normalizeLoginId("日本語のid")).toBeNull();
  });
});

describe("秘密トークン", () => {
  it("暗号学的乱数32バイト(43文字base64url)、衝突せず、hashは平文と異なる", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { token, hash } = newToken();
      expect(TOKEN_RE.test(token)).toBe(true);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).toBe(hashToken(token));
      expect(hash).not.toContain(token);
      seen.add(token);
    }
    expect(seen.size).toBe(200);
  });
  it("形式の不正な入力はhash化せず null(DBへ渡さない)", () => {
    for (const bad of [undefined, null, 42, "", "short", "x".repeat(44), "a b".padEnd(43, "a"), "../".padEnd(43, "a")]) expect(hashIfWellFormed(bad)).toBeNull();
    const { token, hash } = newToken();
    expect(hashIfWellFormed(token)).toBe(hash);
  });
  it("リンクのトークンはクエリではなくfragmentに載せる", () => {
    const { token } = newToken();
    for (const p of [inviteLinkPath(token), resetLinkPath(token)]) {
      expect(p).toContain(`#t=${token}`);
      expect(p).not.toContain("?");
    }
  });
});

describe("定時実行のHMAC認証", () => {
  const secret = "s".repeat(40);
  const now = Date.now();
  const ts = String(Math.floor(now / 1000));
  const body = "{}";
  const sig = signScheduler(secret, ts, body);
  it("正しい署名は通り、改ざん・別シークレット・古い時刻・未設定は拒否する", () => {
    expect(verifySchedulerSignature({ secret, timestamp: ts, signature: sig, rawBody: body, nowMs: now })).toBe(true);
    expect(verifySchedulerSignature({ secret, timestamp: ts, signature: sig, rawBody: '{"a":1}', nowMs: now })).toBe(false);
    expect(verifySchedulerSignature({ secret: "t".repeat(40), timestamp: ts, signature: sig, rawBody: body, nowMs: now })).toBe(false);
    expect(verifySchedulerSignature({ secret, timestamp: ts, signature: sig, rawBody: body, nowMs: now + 301_000 })).toBe(false);
    expect(verifySchedulerSignature({ secret, timestamp: String(Number(ts) - 400), signature: signScheduler(secret, String(Number(ts) - 400), body), rawBody: body, nowMs: now })).toBe(false);
    expect(verifySchedulerSignature({ secret: null, timestamp: ts, signature: sig, rawBody: body, nowMs: now })).toBe(false);
    expect(verifySchedulerSignature({ secret, timestamp: null, signature: sig, rawBody: body, nowMs: now })).toBe(false);
    expect(verifySchedulerSignature({ secret, timestamp: ts, signature: "zz", rawBody: body, nowMs: now })).toBe(false);
  });
  it("シークレットは32文字未満なら未設定扱い", () => {
    expect(schedulerSecret({ TALMO_SCHEDULER_SECRET: "short" })).toBeNull();
    expect(schedulerSecret({ TALMO_SCHEDULER_SECRET: secret })).toBe(secret);
    expect(schedulerSecret({})).toBeNull();
  });
});

describe("メール送信ドライバ", () => {
  it("未設定・未知のドライバ・本番でのcaptureは provider=null(黙って成功扱いにしない)", () => {
    expect(resolveEmailProvider({}).provider).toBeNull();
    expect(resolveEmailProvider({ TALMO_EMAIL_PROVIDER: "nope" }).status).toMatchObject({ configured: false, reason: "unknown_provider" });
    expect(resolveEmailProvider({ TALMO_EMAIL_PROVIDER: "capture", NODE_ENV: "production" }).status).toMatchObject({ configured: false, reason: "capture_in_production" });
    expect(resolveEmailProvider({ TALMO_EMAIL_PROVIDER: "resend" }).status).toMatchObject({ configured: false, reason: "missing_settings" });
    expect(resolveEmailProvider({ TALMO_EMAIL_PROVIDER: "capture", NODE_ENV: "test" }).provider?.name).toBe("capture");
  });
  it("ドライバは差し替え可能(registerEmailProvider)", () => {
    registerEmailProvider("custom-x", () => createCaptureProvider());
    expect(resolveEmailProvider({ TALMO_EMAIL_PROVIDER: "custom-x" }).status.configured).toBe(true);
  });
  it("captureは送らず溜め、失敗注入ができる", async () => {
    clearCapturedEmails();
    const ok = createCaptureProvider();
    await ok.send({ to: "a@example.com", subject: "s", text: "t", idempotencyKey: "k1" });
    expect(getCapturedEmails()).toHaveLength(1);
    const ng = createCaptureProvider({ failWith: () => "provider_http_500" });
    await expect(ng.send({ to: "a@example.com", subject: "s", text: "t", idempotencyKey: "k2" })).rejects.toBeInstanceOf(EmailSendError);
    clearCapturedEmails();
  });
  it("Resendドライバ: 冪等キー付きで送り、失敗の例外に宛先・本文・APIキーを含めない", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 }));
    const p = createResendProvider({ apiKey: "re_SECRETKEY", from: "TALMO <no-reply@example.com>", fetchImpl: f as unknown as typeof fetch });
    const r = await p.send({ to: "who@example.com", subject: "件名", text: "本文", idempotencyKey: "idem-1" });
    expect(r.providerMessageId).toBe("msg_1");
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBe("idem-1");

    const bad = createResendProvider({ apiKey: "re_SECRETKEY", from: "a@example.com", fetchImpl: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch });
    const err = await bad.send({ to: "who@example.com", subject: "件名", text: "本文", idempotencyKey: "i" }).catch((e) => e as Error);
    expect(err).toBeInstanceOf(EmailSendError);
    for (const secret of ["who@example.com", "re_SECRETKEY", "本文"]) expect(String((err as Error).message) + String((err as Error).stack ?? "")).not.toContain(secret);
    expect((err as Error).message).toBe("provider_http_503");
    const net = createResendProvider({ apiKey: "k", from: "a@example.com", fetchImpl: (async () => { throw new Error("ECONNRESET who@example.com"); }) as unknown as typeof fetch });
    await expect(net.send({ to: "who@example.com", subject: "s", text: "t", idempotencyKey: "i" })).rejects.toThrow("provider_network");
  });
});

describe("通知文面(自然な日本語・個人情報なし)", () => {
  it("給与明細公開は対象月だけで、金額・氏名・口座を含まない。リンクは認証後の画面", () => {
    const m = M.payslipPublished({ targetMonth: "2026-12", version: 1 });
    expect(m.title).toBe("給与明細が公開されました");
    expect(m.body).toContain("2026年12月分");
    expect(m.body + m.title).not.toMatch(/円|¥|\d{5,}|口座|支給|控除/);
    expect(m.linkPath.startsWith("/talmo/")).toBe(true);
    expect(M.payslipPublished({ targetMonth: "2026-12", version: 2 }).body).toContain("訂正版");
  });
  it("募集・公開・変更・修正申請の文面とリンク", () => {
    const r = M.recruitOpen({ storeName: "渋谷店", startDate: "2026-12-21", endDate: "2026-12-27", deadlineLocal: "2026-12-18T18:00" });
    expect(r.body).toContain("12月18日 18:00");
    expect(r.body).toContain("渋谷店");
    expect(M.shiftPublished({ storeName: "渋谷店", startDate: "2026-12-21", endDate: "2026-12-27", version: 1 }).type).toBe("shift_published");
    expect(M.shiftChanged({ storeName: "渋谷店", date: "2026-12-22" }).body).toContain("12月22日");
    expect(M.correctionDecided({ workDate: "2026-12-05", approved: true }).body).toContain("承認");
    expect(M.correctionDecided({ workDate: "2026-12-05", approved: false }).body).toContain("却下");
    for (const m of [r, M.correctionDecided({ workDate: "2026-12-05", approved: true })]) expect(m.linkPath).not.toMatch(/[?&](token|t|key)=/);
  });
  it("招待・再設定メールの雛形はリンクを後で差し込む前提で、パスワードを含まず、有効期間を伝える", () => {
    const i = M.invitationEmail({ companyName: "株式会社テスト" });
    const p = M.passwordResetEmail();
    expect(i.body).toContain(M.LINK_PLACEHOLDER);
    expect(p.body).toContain(M.LINK_PLACEHOLDER);
    expect(i.body).toContain("48時間");
    expect(p.body).toContain("30分");
    expect(i.body + p.body).not.toMatch(/https?:\/\//);
    expect(i.body + p.body + i.subject + p.subject).not.toMatch(/パスワードは[:：]|口座/);
  });
  it("通知メール本文: セキュリティ通知はopt-out不可の旨、通常は変更案内", () => {
    const sec = M.notificationEmailText({ body: "b", baseUrl: "https://t.example.com", linkPath: "/talmo/notifications", security: true });
    const norm = M.notificationEmailText({ body: "b", baseUrl: null, linkPath: null, security: false });
    expect(sec).toContain("受信設定にかかわらず");
    expect(sec).toContain("https://t.example.com/talmo/notifications");
    expect(norm).toContain("いつでも変更");
  });
});

describe("設定状態と招待ステータス", () => {
  it("設定が無いとき管理画面へ未設定として出せる", () => {
    const s = notifyConfigStatus({});
    expect(s.email.configured).toBe(false);
    expect(s.scheduler.secretConfigured).toBe(false);
    expect(s.secretLinksByEmail).toBe(false);
  });
  it("招待の状態: 未送信/送信済/期限切れ/使用済/取消", () => {
    const now = new Date("2026-12-17T00:00:00Z");
    const base = { acceptedAt: null, revokedAt: null, expiresAt: new Date("2026-12-18T00:00:00Z"), emailRegistered: true };
    expect(deriveInvitationStatus({ ...base, acceptedAt: now }, undefined, now).status).toBe("used");
    expect(deriveInvitationStatus({ ...base, revokedAt: now }, undefined, now).status).toBe("revoked");
    expect(deriveInvitationStatus({ ...base, expiresAt: now }, undefined, now).status).toBe("expired");
    expect(deriveInvitationStatus({ ...base, emailRegistered: false }, undefined, now).status).toBe("unsent");
    const blocked = deriveInvitationStatus(base, { status: "blocked", blockedReason: "provider_unconfigured", lastErrorCode: null }, now);
    expect(blocked.status).toBe("unsent");
    expect(blocked.detail).toContain("送信未設定");
    expect(blocked.detail).toContain("リンクをコピー");
    expect(deriveInvitationStatus(base, { status: "sent", blockedReason: null, lastErrorCode: null }, now).status).toBe("sent");
    expect(deriveInvitationStatus(base, { status: "failed", blockedReason: null, lastErrorCode: "provider_http_500" }, now).status).toBe("unsent");
  });
  it("本人確認の入力正規化", () => {
    expect(normalizeVerifier("birth_date", "1990年4月1日")).toBe("1990-04-01");
    expect(normalizeVerifier("birth_date", "１９９０/4/1")).toBe("1990-04-01");
    expect(normalizeVerifier("birth_date", "abc")).toBe("");
    expect(normalizeVerifier("employee_number", " Ａ００１ ")).toBe("A001");
  });
});
