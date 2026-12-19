/**
 * 個人ページの「パスワード変更」(本人の認証用連絡先宛ての再設定) と、電話番号を使わなくなった個人情報の保存・個人ページの集計を、
 * アプリ通常ロール(talmo_app)の実DBで確認する。メールは実送信せず、試験用のキャプチャだけ(実メールアドレス・実値は使わない)。
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { HttpError, type Actor } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import * as acc from "@/lib/talmo/services/accounts";
import * as A from "@/lib/auth/accountFlows";
import { completePasswordResetDb } from "@/lib/auth/accountDb";
import { hashToken } from "@/lib/auth/secretToken";
import { sealContactEmail } from "@/lib/notify/secretMail";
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
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 = randomBytes(32).toString("base64"); // 試験専用の使い捨て鍵
});
beforeEach(async () => {
  w = await freshWorld({ skipBank: true });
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

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};
const setContact = async (userId: string, employeeId: string, email: string) => {
  const s = sealContactEmail(email, w.d.companyA.id, employeeId);
  await admin.userContact.create({ data: { companyId: w.d.companyA.id, userId, employeeId, encryptedEmail: s.encrypted, keyVersion: s.keyVersion, emailVerifiedAt: new Date() } });
};
const call = (actor: Actor, method: "GET" | "POST", path: string, body?: unknown) => dispatch(db, actor, method, path, new URLSearchParams(), body);
const sendAndCapture = async () => {
  await dispatchOutbox({ db, provider: createCaptureProvider() });
  return getCapturedEmails();
};

describe("本人宛てのパスワード再設定(個人ページ)", () => {
  it("送り先は本人の認証用連絡先(user_contacts)だけ。他人の連絡先・プロフィールの自己申告メールには送らない。トークンは本人の分", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    await setContact(w.d.users.uEmp2.id, w.d.emp2.id, "auth-emp2@example.invalid");
    // 自己申告のプロフィールのメール(連絡用)は別物。入力しても認証用の宛先にはならない
    await call(w.emp1, "POST", "employee/private-profile", {
      name: "試験 一郎", nameKana: "シケン イチロウ", birthDate: "1991-05-06", postalCode: "", prefecture: "", city: "", street: "", building: "", currentSameAsResident: true,
      currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "", lineName: "", stationName: "", email: "profile-only@example.invalid",
      bankCode: "", bankName: "", branchCode: "", branchName: "", accountType: "", accountNumber: "", accountHolderKana: "", expectedVersion: 0,
    });

    const r = await acc.requestOwnPasswordReset(db, w.emp1);
    expect(r.outcome).toBe("queued");
    const mails = await sendAndCapture();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("auth-emp1@example.invalid");
    expect(mails.map((m) => m.to)).not.toContain("profile-only@example.invalid");
    expect(mails[0].text).toMatch(/https:\/\/talmo\.test\.example\/reset-password#t=[A-Za-z0-9_-]{43}/);
    const rows = await admin.passwordResetToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: w.d.users.uEmp1.id, origin: "self", usedAt: null, revokedAt: null });
    expect(rows[0].createdById ?? null).toBeNull();
    // 応答にトークン・宛先は含まれない
    expect(JSON.stringify(r)).not.toMatch(/reset-password|@example/);
  });

  it("API: 宛先・ログインID・ユーザーIDを渡しても受け付けない(400)。何も作られない", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    for (const body of [{ email: "evil@example.invalid" }, { loginId: "emp-a2" }, { userId: w.d.users.uEmp2.id }]) {
      await rejects(call(w.emp1, "POST", "account/password-reset-request", body), 400);
    }
    expect(await admin.passwordResetToken.count()).toBe(0);
    expect((await sendAndCapture())).toHaveLength(0);
  });

  it("認証用メールが無い本人は no_contact(何も作らない)。メール送信の設定が無ければ mail_unavailable(何も作らない)。成功(queued)と混同しない", async () => {
    const none = await acc.requestOwnPasswordReset(db, w.emp1);
    expect(none.outcome).toBe("no_contact");
    expect(await admin.passwordResetToken.count()).toBe(0);

    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    const savedBase = process.env.TALMO_PUBLIC_BASE_URL;
    delete process.env.TALMO_PUBLIC_BASE_URL;
    try {
      const off = await acc.requestOwnPasswordReset(db, w.emp1);
      expect(off.outcome).toBe("mail_unavailable");
    } finally {
      process.env.TALMO_PUBLIC_BASE_URL = savedBase;
    }
    expect(await admin.passwordResetToken.count()).toBe(0);
  });

  it("本人申請は1時間に3回まで(rate_limited)。再申請で旧リンクは失効し、旧メールの未送信分は取り消される(新しい1通だけ届く)", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i++) outcomes.push((await acc.requestOwnPasswordReset(db, w.emp1)).outcome);
    expect(outcomes).toEqual(["queued", "queued", "queued", "rate_limited"]);
    const tokens = await admin.passwordResetToken.findMany({ orderBy: { createdAt: "asc" } });
    expect(tokens).toHaveLength(3);
    expect(tokens.filter((t) => t.revokedAt === null && t.usedAt === null)).toHaveLength(1); // 有効なのは最新の1件だけ
    expect(await sendAndCapture()).toHaveLength(1);
  });

  it("管理者が発行した有効なリンクは、本人の申請で無効にならない(admin_link_active)", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    await acc.issuePasswordReset(db, w.payA, { userId: w.d.users.uEmp1.id });
    const r = await acc.requestOwnPasswordReset(db, w.emp1);
    expect(r.outcome).toBe("admin_link_active");
    const rows = await admin.passwordResetToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].origin).toBe("admin");
    expect(rows[0].revokedAt).toBeNull();
  });

  it("別の従業員・別法人のリンクにならない。リンクは単回使用(完了後は再利用できない)で、既存の完了処理が使える", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    await acc.requestOwnPasswordReset(db, w.emp1);
    const mails = await sendAndCapture();
    const token = /#t=([A-Za-z0-9_-]{43})/.exec(mails[0].text)![1];
    // 他の従業員のコンテキストでは、本人(emp2)の連絡先が無いので何も起きない
    expect((await acc.requestOwnPasswordReset(db, w.emp2)).outcome).toBe("no_contact");
    const info = await A.inspectPasswordReset(token);
    expect(info).toMatchObject({ status: "valid", loginId: "emp-a1" });
    const hash = bcrypt.hashSync("m7Qe-lunar-pickle-42", 4);
    expect(await completePasswordResetDb(db, { tokenHash: hashToken(token), now: new Date(), passwordHash: hash })).toBe("ok");
    expect(await completePasswordResetDb(db, { tokenHash: hashToken(token), now: new Date(), passwordHash: hash })).toBe("used");
  });

  it("監査ログに操作名と対象だけが残る(宛先・トークンは入らない)", async () => {
    await setContact(w.d.users.uEmp1.id, w.d.emp1.id, "auth-emp1@example.invalid");
    await acc.requestOwnPasswordReset(db, w.emp1);
    const logs = await admin.auditLog.findMany({ where: { action: "password_reset_request", userId: w.d.users.uEmp1.id } });
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toMatch(/@example|#t=/);
  });
});

describe("個人情報: 電話番号を送らない保存で、旧電話番号を消さない", () => {
  const form = (over: Record<string, unknown> = {}) => ({
    name: "試験 一郎", nameKana: "シケン イチロウ", birthDate: "1991-05-06",
    postalCode: "1000001", prefecture: "東京都", city: "千代田区", street: "千代田1-2-3", building: "", currentSameAsResident: true,
    currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "",
    lineName: "", stationName: "東京", email: "", bankCode: "0001", bankName: "試験銀行", branchCode: "001", branchName: "本店", accountType: "ordinary",
    accountNumber: "0098765", accountHolderKana: "シケン イチロウ", expectedVersion: 0, ...over,
  });

  it("旧データの電話番号は、phone を送らない保存では残り(給与担当の口座なしCSVにも出る)、送れば従来どおり更新できる", async () => {
    await call(w.emp1, "POST", "employee/private-profile", form({ phone: "0312345678", expectedVersion: 0 }));
    const r = (await call(w.emp1, "POST", "employee/private-profile", form({ expectedVersion: 1, stationName: "新宿" }))) as { kind: "json"; data: { complete: boolean } };
    expect(r.data.complete).toBe(true); // 電話・メールが空でも完了
    const csv = (await call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [w.emp1.employeeId] })) as { kind: "binary"; body: Buffer };
    expect(csv.body.toString("utf8")).toContain('"0312345678"');
    await call(w.emp1, "POST", "employee/private-profile", form({ expectedVersion: 2, phone: "" }));
    const csv2 = (await call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [w.emp1.employeeId] })) as { kind: "binary"; body: Buffer };
    expect(csv2.body.toString("utf8")).not.toContain("0312345678");
  });

  it("旧データの保存済み完了状況(bit 8 の有無)にかかわらず、ホームの状況は必須4項目で判定する", async () => {
    await call(w.emp1, "POST", "employee/private-profile", form({ expectedVersion: 0 }));
    for (const c of [31, 23]) {
      await admin.employeePrivateProfile.updateMany({
        where: { employeeId: w.emp1.employeeId! },
        data: { completeness: c, version: { increment: 1 } },
      });
      const s = (await call(w.emp1, "GET", "employee/private-profile/status")) as { kind: "json"; data: { complete: boolean; items: { key: string }[] } };
      expect(s.data.complete, `completeness=${c}`).toBe(true);
      expect(s.data.items.map((i) => i.key)).toEqual(["identity", "address", "station", "bank"]);
    }
  });
});

describe("個人ページの集計の権限", () => {
  it("当月の勤務・現在の時給は本人の分だけ。他の従業員・別法人の値は返らない。月給・未設定は金額を出さない", async () => {
    const mine = (await call(w.emp1, "GET", "employee/month-summary")) as { kind: "json"; data: { applicable: boolean; workDays: number } };
    const other = (await call(w.empB, "GET", "employee/month-summary")) as { kind: "json"; data: { applicable: boolean; workDays: number } };
    expect(mine.data.applicable).toBe(true);
    expect(other.data.applicable).toBe(true);
    // 給与担当は従業員のルートを呼べない
    await rejects(call(w.payA, "GET", "employee/month-summary"), 403);
    await rejects(call(w.payA, "GET", "employee/current-wage"), 403);

    const wage = async (a: Actor) => ((await call(a, "GET", "employee/current-wage")) as { kind: "json"; data: Record<string, unknown> }).data;
    // 本人ごとに違う時給を置き、それぞれ自分の値だけが返ることを確認する(適用日が未来の条件は使わない)
    for (const [actor, companyId, yen] of [[w.emp1, w.d.companyA.id, 1234], [w.empB, w.d.companyB.id, 1999]] as const) {
      await admin.payTerm.deleteMany({ where: { employeeId: actor.employeeId! } });
      await admin.payTerm.create({ data: { companyId, employeeId: actor.employeeId!, effectiveFrom: "2000-01-01", payType: "hourly", hourlyWage: yen, commuteAllowance: 0 } });
      await admin.payTerm.create({ data: { companyId, employeeId: actor.employeeId!, effectiveFrom: "2999-01-01", payType: "hourly", hourlyWage: yen + 500, commuteAllowance: 0 } });
    }
    expect(await wage(w.emp1)).toMatchObject({ kind: "hourly", hourlyWage: 1234 });
    expect(await wage(w.empB)).toMatchObject({ kind: "hourly", hourlyWage: 1999 });
    await admin.payTerm.deleteMany({ where: { employeeId: w.emp1.employeeId! } });
    expect((await wage(w.emp1)).kind).toBe("unset");
    await admin.payTerm.create({ data: { companyId: w.d.companyA.id, employeeId: w.emp1.employeeId!, effectiveFrom: "2000-01-01", payType: "monthly", monthlyAmount: 250000, commuteAllowance: 0 } });
    const m = await wage(w.emp1);
    expect(m.kind).toBe("monthly");
    expect(JSON.stringify(m)).not.toContain("250000"); // 月給の金額は出さない
  });
});
