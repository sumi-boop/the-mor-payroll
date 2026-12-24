/**
 * 通知(in-app + メールoutbox + 定時スキャン)。業務サービスの成功と同じトランザクションで一意キー付きに積まれること、
 * 本人・法人の境界、オプトイン、保留(provider未設定)、再試行、保持期間を、アプリ通常ロール(talmo_app)の実DBで確認する。
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll } from "vitest";
import { db, freshWorld, workShift, MONTH, PAY_DATE, type World, admin, disconnectAll } from "./fixture";
import { HttpError } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as shift from "@/lib/talmo/services/shift";
import * as att from "@/lib/talmo/services/attendance";
import * as pay from "@/lib/talmo/services/payroll";
import * as notif from "@/lib/talmo/services/notifications";
import { dispatchOutbox } from "@/lib/notify/dispatch";
import { runSchedulerTick } from "@/lib/notify/scheduler";
import { purgeExpired, scanShiftDeadlines, claimDeliveries } from "@/lib/notify/notifyDb";
import { clearCapturedEmails, getCapturedEmails } from "@/lib/notify/email";
import { createCaptureProvider } from "@/lib/notify/email/capture";
import { sealContactEmail } from "@/lib/notify/secretMail";

let w: World;
beforeAll(() => {
  process.env.TALMO_PUBLIC_BASE_URL = "https://talmo.test.example";
});
beforeEach(async () => {
  w = await freshWorld();
  clearCapturedEmails();
});
afterAll(async () => {
  delete process.env.TALMO_PUBLIC_BASE_URL;
  await disconnectAll();
});

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};
const mine = (userId: string, type?: string) => admin.notification.findMany({ where: { recipientUserId: userId, ...(type ? { type } : {}) }, orderBy: { createdAt: "asc" } });
const withContact = async (userId: string, employeeId: string, email: string, verified = true) => {
  const s = sealContactEmail(email, w.d.companyA.id, employeeId);
  await admin.userContact.create({ data: { companyId: w.d.companyA.id, userId, employeeId, encryptedEmail: s.encrypted, keyVersion: s.keyVersion, emailVerifiedAt: verified ? new Date() : null } });
};

describe("業務イベントからの通知(同一トランザクション・一意キー)", () => {
  it("募集開始: 店舗の所属・応援の在籍従業員(アカウントあり)へ。他店舗・他法人には届かない。締切が文面に入る", async () => {
    await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-21", endDate: "2026-12-27", submitDeadline: "2026-12-18T18:00" });
    for (const u of [w.d.users.uEmp1, w.d.users.uEmp2, w.d.users.uEmp4]) {
      const n = await mine(u.id, "shift_recruit_open");
      expect(n, u.loginId).toHaveLength(1);
      expect(n[0].body).toContain("12月18日 18:00");
      expect(n[0].linkPath).toBe("/talmo/employee?tab=prefs");
    }
    expect(await mine(w.d.users.uEmp3.id)).toHaveLength(0); // 駅前店のみ
    expect(await mine(w.d.users.uEmpB.id)).toHaveLength(0);
    expect(await mine(w.d.users.mgr1.id)).toHaveLength(0);
  });

  it("業務が失敗(拒否)したときは通知も残らない(同じトランザクション)", async () => {
    await rejects(shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-27", endDate: "2026-12-21" }), 400);
    await rejects(shift.createPeriod(db, w.mgr2, { storeId: w.d.store1.id, startDate: "2026-12-21", endDate: "2026-12-27" }), 403);
    expect(await admin.notification.count()).toBe(0);
    expect(await admin.notificationDelivery.count()).toBe(0);
  });

  it("シフト公開: 公開版ごとに1通。変更は公開後だけ、対象従業員にだけ。同じ版の再通知はしない", async () => {
    const p = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-21", endDate: "2026-12-27" });
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-22", startTime: "10:00", endTime: "18:00" });
    expect(await admin.notification.count({ where: { type: "shift_changed" } })).toBe(0); // 未公開の編集は通知しない
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    expect(await admin.notification.count({ where: { type: "shift_published" } })).toBe(3); // emp1/2/4
    const a = await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp2.id, date: "2026-12-23", startTime: "10:00", endTime: "18:00", reason: "人員調整", draft: false });
    expect(a.version).toBeGreaterThan(1);
    const ch = await mine(w.d.users.uEmp2.id, "shift_changed");
    expect(ch).toHaveLength(1);
    expect(ch[0].body).toContain("12月23日");
    expect(await mine(w.d.users.uEmp1.id, "shift_changed")).toHaveLength(0);
    expect(await mine(w.d.users.uEmp4.id, "shift_changed")).toHaveLength(0);
  });

  it("修正申請の承認・却下は申請者本人だけに通知される", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-07", "09:00", "", { noOut: true });
    await workShift(w.emp4, w.d.store1.id, "2026-12-08", "09:00", "", { noOut: true });
    const c1 = await att.submitCorrection(db, w.emp1, { storeId: w.d.store1.id, workDate: "2026-12-07", reason: "退勤押し忘れ", clockOut: "2026-12-07T18:00" });
    const c2 = await att.submitCorrection(db, w.emp4, { storeId: w.d.store1.id, workDate: "2026-12-08", reason: "退勤押し忘れ", clockOut: "2026-12-08T18:00" });
    await att.decideCorrection(db, w.mgr1, { id: c1.id, decision: "approve" });
    await att.decideCorrection(db, w.mgr1, { id: c2.id, decision: "reject", note: "実際は18時前に退勤" });
    const n1 = await mine(w.d.users.uEmp1.id, "correction_decided");
    const n4 = await mine(w.d.users.uEmp4.id, "correction_decided");
    expect(n1).toHaveLength(1);
    expect(n4).toHaveLength(1);
    expect(n1[0].body).toContain("承認");
    expect(n4[0].body).toContain("却下");
    expect(n4[0].body).not.toContain("実際は18時前"); // 店長の所見(本文)は通知に載せない
    expect(await admin.notification.count({ where: { type: "correction_decided" } })).toBe(2);
  });

  it("給与明細公開: 明細がある従業員本人にだけ。金額・氏名・口座を通知にも配信履歴にも出さない", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await workShift(w.emp2, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await att.closeAttendance(db, w.mgr2, { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    const terms: [string, object][] = [
      [w.d.emp1.id, { payType: "hourly", hourlyWage: 1200, commuteAllowance: 3000 }],
      [w.d.emp2.id, { payType: "hourly", hourlyWage: 1100, commuteAllowance: 0 }],
      [w.d.emp3.id, { payType: "monthly", monthlyAmount: 250000, commuteAllowance: 10000 }],
      [w.d.emp4.id, { payType: "hourly", hourlyWage: 1000, commuteAllowance: 0 }],
    ];
    for (const [employeeId, t] of terms) await pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...(t as object) } as Parameters<typeof pay.setPayTerm>[2]);
    for (const e of await admin.employee.findMany({ where: { companyId: w.d.companyA.id } })) {
      const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
      for (const kind of kinds) {
        const amountful = kind === "incomeTax" && e.id === w.d.emp3.id;
        await pay.setDeduction(db, w.payA, amountful ? { employeeId: e.id, targetMonth: MONTH, kind, state: "amount", amount: 5000 } : { employeeId: e.id, targetMonth: MONTH, kind, state: kind === "residentTax" ? "not_applicable" : "confirmed_zero" });
      }
    }
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(await admin.notification.count({ where: { type: "payslip_published" } })).toBe(0); // 下書きでは通知しない
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    const all = await admin.notification.findMany({ where: { type: "payslip_published" } });
    expect(all.length).toBe(4);
    expect(new Set(all.map((n) => n.recipientUserId))).toEqual(new Set([w.d.users.uEmp1, w.d.users.uEmp2, w.d.users.uEmp3, w.d.users.uEmp4].map((u) => u.id)));
    const lines = await admin.payrollRunLine.findMany({ where: { runId: run.id } });
    const secrets = lines.flatMap((l) => [String(l.totalPayment), String(l.netPayment), String(l.baseSalary)]).filter((s) => s.length >= 4);
    const text = JSON.stringify(all) + JSON.stringify(await admin.notificationDelivery.findMany());
    for (const s of secrets) expect(text, `金額 ${s}`).not.toContain(s);
    expect(text).not.toMatch(/試験 (一|二|三|四)郎|ダミー銀行/);
    // 本人の画面からは自分の通知だけ。リンクは認証後の自分の明細画面
    const mineList = await notif.listMyNotifications(db, w.emp1, {});
    expect(mineList.items.map((n) => n.type)).toContain("payslip_published");
    expect(mineList.items.find((n) => n.type === "payslip_published")!.linkPath).toBe("/talmo/employee?tab=slips");
    // 再確定は別のrun(版)として別キー、同じrunの再実行では増えない
    await pay.finalizeRun(db, w.payA, { runId: run.id }).catch(() => undefined); // 再実行しても通知は増えない
    expect(await admin.notification.count({ where: { type: "payslip_published" } })).toBe(4);
  });

  it("同じ一意キーの二重投入は1件(DBの一意制約)。アカウントの無い・無効な利用者には作らない", async () => {
    const { enqueueNotification } = await import("@/lib/notify/notifyDb");
    const args = { type: "shift_changed", dedupeKey: "dup-1", userIds: [w.d.users.uEmp1.id, w.d.users.uEmp2.id], title: "t", body: "b", linkPath: "/talmo/employee?tab=shift" };
    const a = await db.$transaction((tx) => enqueueNotification(tx, args)).catch(async () => null);
    // 通常は法人コンテキスト内でだけ実行できる(コンテキスト無しは拒否)
    expect(a).toBeNull();
    const { withTenant } = await import("@/lib/talmo/tenantContext");
    const n1 = await withTenant(db, { companyId: w.d.companyA.id, userId: w.d.users.payA.id }, (tx) => enqueueNotification(tx, args));
    const n2 = await withTenant(db, { companyId: w.d.companyA.id, userId: w.d.users.payA.id }, (tx) => enqueueNotification(tx, args));
    expect([n1, n2]).toEqual([2, 0]);
    await admin.user.update({ where: { id: w.d.users.uEmp2.id }, data: { isActive: false } });
    const n3 = await withTenant(db, { companyId: w.d.companyA.id, userId: w.d.users.payA.id }, (tx) => enqueueNotification(tx, { ...args, dedupeKey: "dup-2" }));
    expect(n3).toBe(1);
    // 他法人の利用者IDを混ぜても作られない
    const n4 = await withTenant(db, { companyId: w.d.companyA.id, userId: w.d.users.payA.id }, (tx) => enqueueNotification(tx, { ...args, dedupeKey: "dup-3", userIds: [w.d.users.uEmpB.id] }));
    expect(n4).toBe(0);
    expect(await mine(w.d.users.uEmpB.id)).toHaveLength(0);
  });
});

describe("従業員のお知らせ(未読一覧・既読・ページング・境界)", () => {
  async function seed(n: number) {
    const { enqueueNotification } = await import("@/lib/notify/notifyDb");
    const { withTenant } = await import("@/lib/talmo/tenantContext");
    for (let i = 0; i < n; i++) {
      await withTenant(db, { companyId: w.d.companyA.id, userId: w.d.users.payA.id }, (tx) =>
        enqueueNotification(tx, { type: "shift_changed", dedupeKey: `p-${i}`, userIds: [w.d.users.uEmp1.id, w.d.users.uEmp2.id], title: `通知${i}`, body: "本文", linkPath: "/talmo/employee?tab=shift" })
      );
    }
  }

  it("新しい順にページングでき、重複・欠落なし。未読数と未読のみの絞り込み", async () => {
    await seed(25);
    const p1 = await notif.listMyNotifications(db, w.emp1, { limit: 10 });
    const p2 = await notif.listMyNotifications(db, w.emp1, { limit: 10, cursor: p1.nextCursor! });
    const p3 = await notif.listMyNotifications(db, w.emp1, { limit: 10, cursor: p2.nextCursor! });
    const ids = [...p1.items, ...p2.items, ...p3.items].map((n) => n.id);
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);
    expect(p3.nextCursor).toBeNull();
    expect(p1.unreadCount).toBe(25);
    await notif.markRead(db, w.emp1, { ids: [ids[0], ids[1]] });
    expect((await notif.listMyNotifications(db, w.emp1, { unreadOnly: true, limit: 50 })).items).toHaveLength(23);
    expect((await notif.unreadCount(db, w.emp1)).unreadCount).toBe(23);
    expect((await notif.listMyNotifications(db, w.emp1, { limit: 1000 })).items.length).toBeLessThanOrEqual(50);
  });

  it("他人の通知は読めず既読にもできない(0件)。他法人も同様。全件既読は自分の分だけ", async () => {
    await seed(3);
    const other = (await admin.notification.findFirstOrThrow({ where: { recipientUserId: w.d.users.uEmp2.id } })).id;
    expect((await notif.markRead(db, w.emp1, { ids: [other] })).updated).toBe(0);
    expect((await notif.markRead(db, w.empB, { ids: [other] })).updated).toBe(0);
    expect((await admin.notification.findUniqueOrThrow({ where: { id: other } })).readAt).toBeNull();
    expect((await notif.listMyNotifications(db, w.empB, {})).items).toHaveLength(0);
    expect((await notif.markRead(db, w.emp1, { all: true })).updated).toBe(3);
    expect(await admin.notification.count({ where: { recipientUserId: w.d.users.uEmp2.id, readAt: null } })).toBe(3);
    await rejects(notif.markRead(db, w.emp1, {}), 400);
  });

  it("アプリ通常ロールは通知の本文・宛先を書き換えられず、readAt以外のUPDATE/DELETE/INSERTは拒否される", async () => {
    await seed(1);
    const id = (await admin.notification.findFirstOrThrow({ where: { recipientUserId: w.d.users.uEmp1.id } })).id;
    await expect(db.$executeRawUnsafe(`UPDATE notifications SET title = 'x' WHERE id = '${id}'`)).rejects.toThrow();
    await expect(db.$executeRawUnsafe(`DELETE FROM notifications WHERE id = '${id}'`)).rejects.toThrow();
    await expect(db.$executeRawUnsafe(`INSERT INTO notifications (id, "companyId", "recipientUserId", type, title, body, "dedupeKey", "expiresAt") VALUES ('z','${w.d.companyA.id}','${w.d.users.uEmp1.id}','shift_changed','t','b','k', now())`)).rejects.toThrow();
    expect(await notif.listMyNotifications(db, w.emp1, {})).toBeTruthy();
  });

  it("APIとして従業員・店長・給与担当が自分の通知を取得でき、no-storeなURLにトークン等を持たない", async () => {
    await seed(2);
    const r = await dispatch(db, w.emp1, "GET", "notifications", new URLSearchParams(), undefined);
    expect((r as unknown as { data: { items: unknown[] } }).data.items).toHaveLength(2);
    await dispatch(db, w.payA, "GET", "notifications", new URLSearchParams(), undefined);
    await rejects(dispatch(db, w.emp1, "GET", "notification-admin/overview", new URLSearchParams(), undefined), 403);
    await rejects(dispatch(db, w.mgr1, "GET", "notification-admin/deliveries", new URLSearchParams(), undefined), 403);
  });
});

describe("メール通知: オプトイン・セキュリティ通知・保留・再試行", () => {
  async function publishOnce() {
    const p = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-21", endDate: "2026-12-27" });
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    return p;
  }

  it("既定ではメールは作られない(オプトイン制)。本人が種別ごとに切り替えると以降の通知にメールが付く", async () => {
    await withContact(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    await publishOnce();
    expect(await admin.notificationDelivery.count({ where: { channel: "email", recipientUserId: w.d.users.uEmp1.id } })).toBe(0);
    const prefs = await notif.getPreferences(db, w.emp1);
    expect(prefs.emailContact).toBe("verified");
    expect(prefs.items.every((i) => !i.emailEnabled)).toBe(true);
    expect(prefs.items.some((i) => i.type.startsWith("security"))).toBe(false); // セキュリティ通知は設定項目に出さない
    await rejects(notif.savePreferences(db, w.emp1, { items: [{ type: "security_password_changed", emailEnabled: false }] }), 400);
    await notif.savePreferences(db, w.emp1, { items: [{ type: "shift_published", emailEnabled: true }] });
    const p2 = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-28", endDate: "2027-01-03" });
    await shift.publishPeriod(db, w.mgr1, { periodId: p2.id });
    const mails = await admin.notificationDelivery.findMany({ where: { channel: "email", recipientUserId: w.d.users.uEmp1.id } });
    expect(mails).toHaveLength(1);
    expect(mails[0].kind).toBe("shift_published");
    expect(mails[0].status).toBe("queued");
    // 他人の設定は見えず、書き換わらない
    expect((await notif.getPreferences(db, w.emp2)).items.every((i) => !i.emailEnabled)).toBe(true);
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    const sent = getCapturedEmails();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("emp1@example.com");
    expect(sent[0].text).toContain("https://talmo.test.example/talmo/employee");
    expect(sent[0].text).not.toMatch(/[?&](token|t)=|#t=/);
  });

  it("provider未設定: in-appは成功、メールはblocked(provider_unconfigured)で管理画面に見える。設定後に送られる", async () => {
    await withContact(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    await notif.savePreferences(db, w.emp1, { items: [{ type: "shift_published", emailEnabled: true }] });
    await publishOnce();
    expect((await notif.listMyNotifications(db, w.emp1, {})).items.some((n) => n.type === "shift_published")).toBe(true);
    const res = await dispatchOutbox({ db, provider: null });
    expect(res.configured).toBe(false);
    const d = await admin.notificationDelivery.findFirstOrThrow({ where: { channel: "email", recipientUserId: w.d.users.uEmp1.id } });
    expect(d).toMatchObject({ status: "blocked", blockedReason: "provider_unconfigured" });
    const ov = await notif.notifyOverview(db, w.payA);
    expect(ov.config.email.configured).toBe(false);
    expect(ov.scheduler.secretConfigured).toBe(false);
    expect(ov.scheduler.state).toBe("unconfigured");
    expect(ov.scheduler.lastTickAt).toBeNull();
    const list = await notif.listDeliveries(db, w.payA, { status: "blocked" });
    expect(list.items.some((i) => i.id === d.id && i.blockedLabel)).toBe(true);
    // 設定後: 保留が送信待ちに戻り、送られる
    const ok = await dispatchOutbox({ db, provider: createCaptureProvider() });
    expect(ok.sent).toBe(1);
    expect((await admin.notificationDelivery.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("sent");
  });

  it("宛先が未登録・未確認ならメールは blocked(no_email)。セキュリティ通知はopt-out不可で常にメールが作られる", async () => {
    await notif.savePreferences(db, w.emp2, { items: [{ type: "shift_published", emailEnabled: true }] });
    await publishOnce();
    const d = await admin.notificationDelivery.findFirstOrThrow({ where: { channel: "email", recipientUserId: w.d.users.uEmp2.id } });
    expect(d).toMatchObject({ status: "blocked", blockedReason: "no_email" });
    const { enqueueNotification } = await import("@/lib/notify/notifyDb");
    const { withTenant } = await import("@/lib/talmo/tenantContext");
    await withContact(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    await withTenant(db, { companyId: w.d.companyA.id, userId: w.d.users.payA.id }, (tx) =>
      enqueueNotification(tx, { type: "security_password_changed", dedupeKey: "sec-1", userIds: [w.d.users.uEmp1.id], title: "パスワードが変更されました", body: "本人でない場合は管理者へ連絡してください。", linkPath: "/talmo/notifications" })
    );
    const s = await admin.notificationDelivery.findFirstOrThrow({ where: { kind: "security_password_changed", channel: "email" } });
    expect(s.status).toBe("queued");
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    expect(getCapturedEmails().some((m) => m.text.includes("受信設定にかかわらず"))).toBe(true);
  });

  it("送信失敗は指数バックオフで再試行され、上限でfailed。給与担当は管理画面から再試行でき、他法人・他ロールはできない", async () => {
    await withContact(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    await notif.savePreferences(db, w.emp1, { items: [{ type: "shift_published", emailEnabled: true }] });
    await publishOnce();
    const bad = createCaptureProvider({ failWith: () => "provider_http_503" });
    const t0 = Date.now();
    const r1 = await dispatchOutbox({ db, provider: bad, now: new Date(t0) });
    expect(r1.retried).toBe(1);
    const r2 = await dispatchOutbox({ db, provider: bad, now: new Date(t0 + 1000) }); // バックオフ中は確保されない
    expect(r2.claimed).toBe(0);
    let t = t0;
    for (let i = 0; i < 6; i++) {
      t += 3 * 3600_000;
      await dispatchOutbox({ db, provider: bad, now: new Date(t) });
    }
    const d = await admin.notificationDelivery.findFirstOrThrow({ where: { channel: "email", recipientUserId: w.d.users.uEmp1.id } });
    expect(d.status).toBe("failed");
    expect(d.lastErrorCode).toBe("provider_http_503");
    await rejects(notif.retryDelivery(db, w.payB, { id: d.id }), 409);
    await rejects(notif.retryDelivery(db, w.mgr1, { id: d.id }), 403);
    await notif.retryDelivery(db, w.payA, { id: d.id });
    await dispatchOutbox({ db, provider: createCaptureProvider(), now: new Date(t + 3600_000) });
    expect((await admin.notificationDelivery.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("sent");
    expect(getCapturedEmails()).toHaveLength(1);
  });

  it("配信の多重実行: 並行ワーカーでも同じ配信は1回だけ確保・送信される", async () => {
    for (const [u, e, m] of [[w.d.users.uEmp1, w.d.emp1, "a@example.com"], [w.d.users.uEmp2, w.d.emp2, "b@example.com"], [w.d.users.uEmp4, w.d.emp4, "c@example.com"]] as const) {
      await withContact(u.id, e.id, m);
      await notif.savePreferences(db, u.id === w.d.users.uEmp1.id ? w.emp1 : u.id === w.d.users.uEmp2.id ? w.emp2 : w.emp4, { items: [{ type: "shift_published", emailEnabled: true }] });
    }
    await publishOnce();
    await Promise.all([1, 2, 3, 4].map(() => dispatchOutbox({ db, provider: createCaptureProvider() })));
    expect(getCapturedEmails()).toHaveLength(3);
    expect(new Set(getCapturedEmails().map((m) => m.idempotencyKey)).size).toBe(3);
    expect((await claimDeliveries(db, new Date(), 10)).length).toBe(0);
  });

  it("配信履歴の管理画面: 給与担当だけがページングで見られ、宛先メール・本文の秘密は出ない。他法人は見えない", async () => {
    await withContact(w.d.users.uEmp1.id, w.d.emp1.id, "emp1@example.com");
    await publishOnce();
    const page1 = await notif.listDeliveries(db, w.payA, { limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await notif.listDeliveries(db, w.payA, { limit: 2, cursor: page1.nextCursor! });
    expect(page2.items[0].id).not.toBe(page1.items[0].id);
    expect(JSON.stringify(page1) + JSON.stringify(page2)).not.toContain("emp1@example.com");
    expect((await notif.listDeliveries(db, w.payB, {})).items).toHaveLength(0);
    await rejects(notif.listDeliveries(db, w.emp1, {}), 403);
    await expect(db.$queryRawUnsafe(`SELECT "secretPayload" FROM notification_deliveries`)).rejects.toThrow();
  });
});

describe("締切の定時通知(再実行しても1件)", () => {
  async function periodWithDeadline(deadline: string) {
    return shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-21", endDate: "2026-12-27", submitDeadline: deadline });
  }
  const jst = (s: string) => new Date(`${s}:00+09:00`);

  it("締切24時間前の通知は未提出者だけ。多重実行・再実行でも1件。締切後は『締切』を通知し、店長には提出状況の要約を送る", async () => {
    const p = await periodWithDeadline("2026-12-18T18:00");
    await shift.submitPreferences(db, w.emp1, { periodId: p.id, items: [{ date: "2026-12-22", kind: "off" }] });
    const before = jst("2026-12-17T17:00");
    expect((await scanShiftDeadlines(db, before)).reminders).toBe(0); // まだ24時間より前
    const at = jst("2026-12-17T19:00");
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => scanShiftDeadlines(db, at)));
    expect(results.reduce((a, r) => a + r.reminders, 0)).toBeGreaterThan(0);
    const rem = await admin.notification.findMany({ where: { type: "shift_deadline_reminder" } });
    const to = rem.map((n) => n.recipientUserId);
    expect(to).toContain(w.d.users.uEmp2.id);
    expect(to).toContain(w.d.users.uEmp4.id);
    expect(to).not.toContain(w.d.users.uEmp1.id); // 提出済み
    expect(new Set(rem.map((n) => `${n.recipientUserId}`)).size).toBe(rem.length);
    const n0 = await admin.notification.count();
    await scanShiftDeadlines(db, jst("2026-12-17T20:00"));
    expect(await admin.notification.count()).toBe(n0); // 再実行で増えない
    // 締切後
    await scanShiftDeadlines(db, jst("2026-12-18T18:30"));
    await scanShiftDeadlines(db, jst("2026-12-18T19:30"));
    const closed = await admin.notification.findMany({ where: { type: "shift_deadline_closed" } });
    expect(closed.map((n) => n.recipientUserId)).toContain(w.d.users.mgr1.id);
    expect(closed.map((n) => n.recipientUserId)).not.toContain(w.d.users.mgr2.id);
    expect(new Set(closed.map((n) => n.recipientUserId)).size).toBe(closed.length);
    const mgrMsg = closed.find((n) => n.recipientUserId === w.d.users.mgr1.id)!;
    expect(mgrMsg.body).toMatch(/\d+名/);
    expect(mgrMsg.body).not.toContain("試験");
  });

  it("公開済みの期間・他法人の期間・締切未設定の期間には出ない。締切を変更すると新しいキーで再通知できる", async () => {
    const p = await periodWithDeadline("2026-12-18T18:00");
    await shift.createPeriod(db, w.mgr2, { storeId: w.d.store2.id, startDate: "2026-12-21", endDate: "2026-12-27" }); // 締切なし
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    await admin.notification.deleteMany({});
    await scanShiftDeadlines(db, jst("2026-12-17T19:00"));
    expect(await admin.notification.count()).toBe(0);
    const p2 = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-28", endDate: "2027-01-03", submitDeadline: "2026-12-25T18:00" });
    await scanShiftDeadlines(db, jst("2026-12-24T19:00"));
    const first = await admin.notification.count({ where: { type: "shift_deadline_reminder" } });
    expect(first).toBeGreaterThan(0);
    await shift.setSubmitDeadline(db, w.mgr1, { periodId: p2.id, submitDeadline: "2026-12-26T18:00" });
    await scanShiftDeadlines(db, jst("2026-12-25T19:00"));
    expect(await admin.notification.count({ where: { type: "shift_deadline_reminder" } })).toBe(first * 2);
    await rejects(shift.setSubmitDeadline(db, w.mgr2, { periodId: p2.id, submitDeadline: null }), 403);
  });

  it("定時実行(tick): スキャン→配信→保持期間の削除を行い、最終実行時刻が管理画面に出る。二重実行でも通知は増えない", async () => {
    await periodWithDeadline("2026-12-18T18:00");
    const now = jst("2026-12-17T19:00");
    const a = await runSchedulerTick(db, { now, dispatch: { provider: null } });
    const b = await runSchedulerTick(db, { now, dispatch: { provider: null } });
    expect(a.deadlines.reminders).toBeGreaterThan(0);
    expect(b.deadlines.reminders).toBe(0);
    const ov = await notif.notifyOverview(db, w.payA, { now: new Date(now.getTime() + 60_000) });
    expect(ov.scheduler.lastTickAt).toBeTruthy();
    expect(ov.scheduler.state).toBe("unconfigured"); // cron署名用のシークレット未設定は管理画面に「未設定」と出す
    process.env.TALMO_SCHEDULER_SECRET = "s".repeat(40);
    try {
      expect((await notif.notifyOverview(db, w.payA, { now: new Date(now.getTime() + 60_000) })).scheduler.state).toBe("ok");
      expect((await notif.notifyOverview(db, w.payA, { now: new Date(now.getTime() + 3 * 3600_000) })).scheduler.state).toBe("stale");
    } finally {
      delete process.env.TALMO_SCHEDULER_SECRET;
    }
  });
});

describe("保持期間と削除方針", () => {
  it("期限を過ぎた通知・完了済み配信だけが削除され、期限内・未完了の配信は残る", async () => {
    const p = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-21", endDate: "2026-12-27" });
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    const total = await admin.notification.count();
    expect(total).toBeGreaterThan(0);
    const keep = await purgeExpired(db, new Date(Date.now() + 100 * 24 * 3600_000));
    expect(keep.notifications).toBe(0);
    expect(await admin.notification.count()).toBe(total);
    const gone = await purgeExpired(db, new Date(Date.now() + 200 * 24 * 3600_000));
    expect(gone.notifications).toBe(total);
    expect(await admin.notification.count()).toBe(0);
    expect(await admin.notificationDelivery.count({ where: { channel: "in_app" } })).toBe(0);
  });
});
