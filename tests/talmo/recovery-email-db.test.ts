/**
 * 連絡先・認証用の兼用メールアドレスの登録(個人ページ)。アプリ通常ロール(talmo_app)の実DB・RLSで確認する。
 * メールは実送信せず、試験用のキャプチャだけ。アドレスは example.invalid、鍵・パスワードは試験専用。
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { HttpError, loadActor, type Actor } from "@/lib/talmo/authz";
import { dispatch, requiresStepUpPrivileged } from "@/lib/talmo/api";
import { isPersonalRoute } from "@/lib/talmo/personalScope";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import * as acc from "@/lib/talmo/services/accounts";
import * as rec from "@/lib/talmo/services/recoveryEmail";
import * as profile from "@/lib/talmo/services/privateProfile";
import * as A from "@/lib/auth/accountFlows";
import { DEMO_PASSWORD } from "@/lib/talmo/demoData";
import { hashToken } from "@/lib/auth/secretToken";
import { decryptBlob } from "@/lib/talmo/pii";
import { SECRET_LINK_PURPOSE } from "@/lib/notify/dispatch-constants";
import { withTenant } from "@/lib/talmo/tenantContext";
import { recoveryEmailConfirmDb, recoveryEmailRequestDb } from "@/lib/auth/accountDb";
import { newToken } from "@/lib/auth/secretToken";
import { randomUUID } from "node:crypto";
import { sealContactEmail, sealSecretLink } from "@/lib/notify/secretMail";
import { dispatchOutbox } from "@/lib/notify/dispatch";
import { clearCapturedEmails, getCapturedEmails } from "@/lib/notify/email";
import { createCaptureProvider } from "@/lib/notify/email/capture";

let w: World;
const ENV_KEYS = ["APP_DATABASE_URL", "TALMO_PUBLIC_BASE_URL", "TALMO_EMAIL_PROVIDER", "TALMO_PII_ENCRYPTION_KEY_V1"] as const;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.APP_DATABASE_URL = process.env.TALMO_TEST_APP_URL;
  process.env.TALMO_PUBLIC_BASE_URL = "https://talmo.test.example";
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 = randomBytes(32).toString("base64");
});
beforeEach(async () => {
  w = await freshWorld({ skipBank: true });
  const hash = await bcrypt.hash(DEMO_PASSWORD, 4);
  await admin.user.updateMany({ data: { passwordHash: hash } });
  // 店長を従業員(emp4)に紐付ける(紐付き店長)。uEmp4 は外す
  await admin.user.update({ where: { id: w.d.users.uEmp4.id }, data: { employeeId: null } });
  await admin.user.update({ where: { id: w.d.users.mgr1.id }, data: { employeeId: w.d.emp4.id } });
  w = { ...w, emp1: await loadActor(db, w.d.users.uEmp1.id), emp2: await loadActor(db, w.d.users.uEmp2.id), mgr1: await loadActor(db, w.d.users.mgr1.id) };
  resetRateLimits();
  clearCapturedEmails();
  process.env.TALMO_EMAIL_PROVIDER = "capture";
});
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await disconnectAll();
});

const status = async (p: Promise<unknown>) => (await p.then(() => 0, (e) => (e instanceof HttpError ? e.status : -1)));
const call = (actor: Actor, method: "GET" | "POST", path: string, body?: unknown) => dispatch(db, actor, method, path, new URLSearchParams(), body);
const sendAndCapture = async () => {
  await dispatchOutbox({ db, provider: createCaptureProvider() });
  return getCapturedEmails();
};
const setContact = async (userId: string, employeeId: string, email: string) => {
  const s = sealContactEmail(email, w.d.companyA.id, employeeId);
  await admin.userContact.create({ data: { companyId: w.d.companyA.id, userId, employeeId, encryptedEmail: s.encrypted, keyVersion: s.keyVersion, emailVerifiedAt: new Date() } });
};
const request = (actor: Actor, email: string, currentPassword = DEMO_PASSWORD) => rec.requestRecoveryEmail(db, actor, { email, currentPassword });
const tokenOf = (mail: { text: string }) => /#t=([A-Za-z0-9_-]{43})/.exec(mail.text)![1];
const profileBody = (over: Record<string, unknown> = {}) => ({
  name: "試験 一郎", nameKana: "シケン イチロウ", birthDate: "1991-05-06", postalCode: "", prefecture: "", city: "", street: "", building: "", currentSameAsResident: true,
  currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "", lineName: "", stationName: "試験駅", email: "",
  bankCode: "", bankName: "", branchCode: "", branchName: "", accountType: "", accountNumber: "", accountHolderKana: "", expectedVersion: 0, ...over,
});
const myProfile = async (actor: Actor) => (await profile.getMyProfile(db, actor)) as { version: number; profile: { email: string; name: string; stationName: string } | null; emailManaged: boolean };

async function registered(actor: Actor, email: string, currentPassword = DEMO_PASSWORD) {
  expect((await request(actor, email, currentPassword)).outcome).toBe("queued");
  const mails = await sendAndCapture();
  clearCapturedEmails();
  const token = tokenOf(mails[mails.length - 1]);
  expect(mails[mails.length - 1].to).toBe(email);
  return token;
}

describe("連絡先・認証用メールの登録", () => {
  it("申請→確認メールは新しいアドレスにだけ届く。確認前は認証用の宛先もプロフィールも変わらない。リンクを開く(inspect)だけでは確定しない", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "old@example.invalid");
    await call(w.emp1, "POST", "employee/private-profile", profileBody({ email: "legacy@example.invalid" }));
    const r = await request(w.emp1, "New@Example.invalid");
    expect(r.outcome).toBe("queued");
    expect(JSON.stringify(r)).not.toMatch(/example\.invalid|#t=/);
    const mails = await sendAndCapture();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("new@example.invalid");
    expect(mails[0].text).toMatch(/https:\/\/talmo\.test\.example\/confirm-recovery-email#t=[A-Za-z0-9_-]{43}/);
    const token = tokenOf(mails[0]);

    const insp = await rec.inspectRecoveryEmailLink(db, w.emp1, { token });
    expect(insp.status).toBe("valid");
    expect((await rec.inspectRecoveryEmailLink(db, w.emp1, { token })).status).toBe("valid"); // 何度開いても確定しない
    const st = await rec.getRecoveryEmailStatus(db, w.emp1);
    expect(st).toMatchObject({ applicable: true, pending: true, shared: false });
    expect((await myProfile(w.emp1)).profile!.email).toBe("legacy@example.invalid"); // 旧自己申告は確認まで残る
    expect(await admin.userContact.count({ where: { profileLinkedAt: { not: null } } })).toBe(0);

    // DBには平文のアドレス・トークン・リンクがない
    const row = await admin.recoveryEmailProposal.findFirstOrThrow();
    expect(JSON.stringify(row)).not.toMatch(/new@example|#t=/);
    expect(row.tokenHash).toBe(hashToken(token));
    const logs = await admin.auditLog.findMany({ where: { action: { startsWith: "recovery_email" } } });
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toMatch(/example\.invalid|[A-Za-z0-9_-]{43}/);
  });

  it("確認(POST)で、認証用の宛先とプロフィールのメールが同じアドレスになる。プロフィールの他の項目は保つ。既存の再設定が新アドレスに届く", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "old@example.invalid");
    await call(w.emp1, "POST", "employee/private-profile", profileBody({ email: "legacy@example.invalid" }));
    const token = await registered(w.emp1, "new@example.invalid");
    expect((await rec.confirmRecoveryEmail(db, w.emp1, { token })).status).toBe("ok");
    const p = await myProfile(w.emp1);
    expect(p.profile).toMatchObject({ email: "new@example.invalid", name: "試験 一郎", stationName: "試験駅" });
    expect(p.emailManaged).toBe(true);
    expect(p.version).toBe(2);
    expect(await rec.getRecoveryEmailStatus(db, w.emp1)).toMatchObject({ pending: false, verified: true, shared: true });
    // 再利用(リプレイ)は拒否
    expect((await rec.confirmRecoveryEmail(db, w.emp1, { token })).status).toBe("used");
    // プロフィール編集では変わらない
    await call(w.emp1, "POST", "employee/private-profile", profileBody({ email: "attacker@example.invalid", stationName: "別駅", expectedVersion: 2 }));
    const after = await myProfile(w.emp1);
    expect(after.profile).toMatchObject({ email: "new@example.invalid", stationName: "別駅" });
    // 既存の再設定フローが新アドレスに届く
    expect((await acc.requestOwnPasswordReset(db, w.emp1)).outcome).toBe("queued");
    const mails = await sendAndCapture();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("new@example.invalid");
    const reset = /#t=([A-Za-z0-9_-]{43})/.exec(mails[0].text)![1];
    expect((await A.inspectPasswordReset(reset)).status).toBe("valid");
  });

  it("変更(置き換え): 確認までは旧アドレスが有効。確認で旧アドレス向けの再設定リンクが失効し、送信待ちの旧メールも取り消される", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "old@example.invalid");
    expect((await acc.requestOwnPasswordReset(db, w.emp1)).outcome).toBe("queued"); // 旧アドレス宛て(未送信のまま)
    const oldReset = await admin.passwordResetToken.findFirstOrThrow();
    expect((await request(w.emp1, "new@example.invalid")).outcome).toBe("queued");
    const mails = await sendAndCapture();
    // 旧再設定メールは旧アドレスへ送られるが、確認メールは新アドレスだけ
    expect(mails.map((m) => m.to).sort()).toEqual(["new@example.invalid", "old@example.invalid"]);
    const token = tokenOf(mails.find((m) => m.to === "new@example.invalid")!);
    expect((await admin.passwordResetToken.findUniqueOrThrow({ where: { id: oldReset.id } })).revokedAt).toBeNull(); // 確認前は有効のまま
    expect((await rec.confirmRecoveryEmail(db, w.emp1, { token })).status).toBe("ok");
    const revoked = await admin.passwordResetToken.findUniqueOrThrow({ where: { id: oldReset.id } });
    expect(revoked.revokeReason).toBe("recovery_email_changed");
  });

  it("確認前の送信待ちの旧再設定メールは、確認で取り消される(送られない)", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "old@example.invalid");
    expect((await acc.requestOwnPasswordReset(db, w.emp1)).outcome).toBe("queued");
    const token = await registeredWithoutSend(w.emp1, "new@example.invalid");
    expect((await rec.confirmRecoveryEmail(db, w.emp1, { token })).status).toBe("ok");
    const mails = await sendAndCapture();
    expect(mails.filter((m) => m.to === "old@example.invalid")).toHaveLength(0);
    expect(await admin.notificationDelivery.count({ where: { kind: "password_reset", status: "canceled" } })).toBe(1);
  });

  it("新しい申請は古い申請を失効させる(古いリンクは使えず、古い確認メールは取り消される)", async () => {
    await request(w.emp1, "a@example.invalid");
    const second = await registeredWithoutSend(w.emp1, "b@example.invalid");
    const mails = await sendAndCapture();
    expect(mails.map((m) => m.to)).toEqual(["b@example.invalid"]);
    const firstRow = await admin.recoveryEmailProposal.findFirstOrThrow({ where: { revokeReason: "superseded" } });
    expect(firstRow.confirmedAt).toBeNull();
    expect((await rec.confirmRecoveryEmail(db, w.emp1, { token: second })).status).toBe("ok");
  });

  it("本人以外は確認できない: 別利用者・別法人は wrong_account。トークンは消費されない", async () => {
    const token = await registered(w.emp1, "new@example.invalid");
    expect((await rec.confirmRecoveryEmail(db, w.emp2, { token })).status).toBe("wrong_account");
    expect((await rec.confirmRecoveryEmail(db, w.mgrB, { token })).status).toBe("wrong_account");
    expect((await rec.inspectRecoveryEmailLink(db, w.emp2, { token })).status).toBe("wrong_account");
    expect((await rec.confirmRecoveryEmail(db, w.emp1, { token })).status).toBe("ok");
  });

  it("期限(30分)切れ・パスワード変更後・無効化後は確定できない", async () => {
    const t1 = await registered(w.emp1, "new@example.invalid");
    const late = await withTenant(db, w.emp1, (tx) => recoveryEmailConfirmDb(tx, hashToken(t1), new Date(Date.now() + 31 * 60_000)));
    expect(late.status).toBe("expired");
    expect(late.encryptedEmail).toBeNull();
    const t2 = await registered(w.emp1, "n2@example.invalid");
    await admin.user.update({ where: { id: w.d.users.uEmp1.id }, data: { passwordHash: await bcrypt.hash("Another-Pass-9876!", 4) } });
    const actor = await loadActor(db, w.d.users.uEmp1.id);
    expect((await rec.confirmRecoveryEmail(db, actor, { token: t2 })).status).toBe("revoked");
    expect(await admin.userContact.count()).toBe(0);

    const t3 = await registered(actor, "n3@example.invalid", "Another-Pass-9876!");
    await admin.user.update({ where: { id: w.d.users.uEmp1.id }, data: { isActive: false } });
    expect(await status(rec.confirmRecoveryEmail(db, actor, { token: t3 }))).not.toBe(0);
    expect(await admin.userContact.count()).toBe(0);
  });

  it("同時の確認は1つだけ成功する(再試行・二重送信)。同時の申請でも有効な申請は1件", async () => {
    const token = await registered(w.emp1, "new@example.invalid");
    const results = await Promise.allSettled([1, 2, 3].map(() => rec.confirmRecoveryEmail(db, w.emp1, { token })));
    const oks = results.filter((r) => r.status === "fulfilled" && r.value.status === "ok");
    expect(oks).toHaveLength(1);
    expect((await myProfile(w.emp1)).profile!.email).toBe("new@example.invalid");

    resetRateLimits();
    await Promise.allSettled([request(w.emp2, "x1@example.invalid"), request(w.emp2, "x2@example.invalid"), request(w.emp2, "x3@example.invalid")]);
    const open = await admin.recoveryEmailProposal.count({ where: { userId: w.d.users.uEmp2.id, confirmedAt: null, revokedAt: null } });
    expect(open).toBe(1);
  });

  it("確認の同時実行: パスワード再設定の完了と並行しても、デッドロック等のDB失敗なく、どちらか一方だけが成功する", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "old@example.invalid");
    let pw = DEMO_PASSWORD;
    for (let i = 0; i < 4; i++) {
      const actor = await loadActor(db, w.d.users.uEmp1.id);
      resetRateLimits();
      clearCapturedEmails();
      await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
      const resetToken = tokenOf((await sendAndCapture()).at(-1)!);
      clearCapturedEmails();
      expect((await request(actor, `n${i}@example.invalid`, pw)).outcome).toBe("queued");
      const confirmToken = tokenOf((await sendAndCapture()).at(-1)!);
      clearCapturedEmails();

      const next = `Zx9-reset-Pass-${i}-qwe`;
      const [reset, confirm] = await Promise.allSettled([
        A.completePasswordReset({ token: resetToken, password: next, confirmPassword: next }),
        rec.confirmRecoveryEmail(db, actor, { token: confirmToken }),
      ]);
      // どちらも業務上の結果(成功またはHttpError/状態)で終わる。DBのデッドロック・直列化失敗で拒否されない
      expect(confirm.status, `iteration ${i}`).toBe("fulfilled");
      if (reset.status === "rejected") expect(reset.reason, `iteration ${i}`).toBeInstanceOf(HttpError);
      const resetOk = reset.status === "fulfilled";
      const confirmOk = confirm.status === "fulfilled" && confirm.value.status === "ok";
      expect(resetOk !== confirmOk, `iteration ${i}: exactly one wins`).toBe(true);
      if (resetOk) pw = next;
    }
  });

  it("パスワード確認の最中に認証情報(sessionVersion)が変わった申請は、DBがロック下で拒否し、何も作らない", async () => {
    const user = await admin.user.findUniqueOrThrow({ where: { id: w.d.users.uEmp1.id } });
    const { hash } = newToken();
    const id = randomUUID();
    const sealedEmail = sealContactEmail("stale@example.invalid", w.d.companyA.id, w.d.emp1.id);
    const sealedLink = sealSecretLink("https://talmo.test.example/confirm-recovery-email#t=x", "recovery_email_confirm", id);
    const args = {
      id, tokenHash: hash, now: new Date(), encryptedEmail: sealedEmail.encrypted, keyVersion: sealedEmail.keyVersion,
      subject: "s", body: "b", cipher: sealedLink.encrypted, cipherKeyVersion: sealedLink.keyVersion,
      expectedSessionVersion: user.sessionVersion, expectedTwoFactorVersion: user.twoFactorVersion, expectedEmployeeId: w.d.emp1.id,
    };
    // 検証後にパスワードが変わった(sessionVersion が増える)
    await admin.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash("Another-Pass-9876!", 4) } });
    expect(await withTenant(db, w.emp1, (tx) => recoveryEmailRequestDb(tx, args))).toBe("credentials_changed");
    expect(await withTenant(db, w.emp1, (tx) => recoveryEmailRequestDb(tx, { ...args, expectedSessionVersion: user.sessionVersion + 1, expectedTwoFactorVersion: user.twoFactorVersion + 1 }))).toBe("credentials_changed");
    expect(await admin.recoveryEmailProposal.count()).toBe(0);
    expect(await admin.notificationDelivery.count({ where: { kind: "recovery_email_confirm" } })).toBe(0);
  });

  it("メール送信の提供元が無効なら、申請は受け付けず(mail_unavailable)、状態の mailAvailable も false。何も作られない", async () => {
    delete process.env.TALMO_EMAIL_PROVIDER;
    expect((await rec.getRecoveryEmailStatus(db, w.emp1))).toMatchObject({ applicable: true, mailAvailable: false });
    expect((await request(w.emp1, "a@example.invalid")).outcome).toBe("mail_unavailable");
    expect(await admin.recoveryEmailProposal.count()).toBe(0);
    process.env.TALMO_EMAIL_PROVIDER = "capture";
    expect((await rec.getRecoveryEmailStatus(db, w.emp1))).toMatchObject({ mailAvailable: true });
  });

  it("現在のパスワードが違う・形式不正・未紐付けは申請できない。何も作られない", async () => {
    expect(await status(request(w.emp1, "new@example.invalid", "wrong-password-1"))).toBe(400);
    expect(await status(request(w.emp1, "not-an-email"))).toBe(400);
    expect(await status(call(w.emp1, "POST", "account/recovery-email/request", { email: "a@example.invalid", currentPassword: DEMO_PASSWORD, userId: "x" }))).toBe(400);
    const unlinked = await loadActor(db, w.d.users.payA.id);
    expect((await request(unlinked, "a@example.invalid")).outcome).toBe("no_employee");
    expect(await rec.getRecoveryEmailStatus(db, unlinked)).toEqual({ applicable: false, reason: "no_employee" });
    expect(await admin.recoveryEmailProposal.count()).toBe(0);
    process.env.TALMO_EMAIL_PROVIDER = "capture";
    const base = process.env.TALMO_PUBLIC_BASE_URL;
    delete process.env.TALMO_PUBLIC_BASE_URL;
    try {
      expect((await request(w.emp1, "a@example.invalid")).outcome).toBe("mail_unavailable");
    } finally {
      process.env.TALMO_PUBLIC_BASE_URL = base;
    }
    expect(await admin.recoveryEmailProposal.count()).toBe(0);
  });

  it("紐付き店長(claire相当): 登録できる。個人セッションの許可リストには入らず、step-up が必須(従業員は2FA有効時のみ)", async () => {
    expect(isPersonalRoute("POST", "account/recovery-email/request")).toBe(false);
    expect(isPersonalRoute("GET", "account/recovery-email")).toBe(false);
    expect(requiresStepUpPrivileged("POST", "account/recovery-email/request")).toBe(true);
    expect(requiresStepUpPrivileged("GET", "account/recovery-email")).toBe(false);
    const token = await registered(w.mgr1, "claire@example.invalid");
    expect((await rec.confirmRecoveryEmail(db, w.mgr1, { token })).status).toBe("ok");
    expect((await myProfile(w.mgr1)).profile!.email).toBe("claire@example.invalid");
    expect((await acc.requestOwnPasswordReset(db, w.mgr1)).outcome).toBe("queued");
    expect((await sendAndCapture()).map((m) => m.to)).toEqual(["claire@example.invalid"]);
  });

  it("表(recovery_email_proposals)は talmo_app から直接読み書きできない", async () => {
    await request(w.emp1, "new@example.invalid");
    await expect(db.$queryRawUnsafe(`SELECT "tokenHash" FROM public.recovery_email_proposals`)).rejects.toThrow();
  });
});

/** 申請し、送信はせずに(他のキュー中のメールを動かさずに)管理ロールで秘密リンクの暗号文からトークンを取り出す */
async function registeredWithoutSend(actor: Actor, email: string) {
  expect((await request(actor, email)).outcome).toBe("queued");
  const d = await admin.notificationDelivery.findFirstOrThrow({ where: { kind: "recovery_email_confirm", status: "queued" }, orderBy: { createdAt: "desc" } });
  const link = decryptBlob(d.secretPayload!, d.secretKeyVersion!, SECRET_LINK_PURPOSE, ["recovery_email_confirm", d.refId!]);
  return /#t=([A-Za-z0-9_-]{43})/.exec(link)![1];
}
