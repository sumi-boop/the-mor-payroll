/**
 * 動的QR打刻(実DB。アプリ通常ロール talmo_app + RLS。架空データのみ)。
 * 許可される操作・拒否・期限・停止・権限・所属と法人の境界・複数人・二重打刻・日またぎ・店長確認・勤怠締め・トランザクション整合性を、
 * 通常の入力(正しい手順と、してはいけない手順)で確認する。侵入や脆弱性の悪用を再現するコードは含まない。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { admin, db, disconnectAll, freshWorld, key, openDisplay, qrPunch, qrTokenFor, workShift, type Display, type World } from "./fixture";
import { rawClient } from "../testDb";
import { type Actor, HttpError } from "@/lib/talmo/authz";
import { ROUTES, dispatch, requiresStepUp } from "@/lib/talmo/api";
import { withTenant } from "@/lib/talmo/tenantContext";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import * as shift from "@/lib/talmo/services/shift";
import * as att from "@/lib/talmo/services/attendance";
import * as punchSvc from "@/lib/talmo/services/punch";
import * as displaySvc from "@/lib/talmo/services/punchDisplay";
import { QR_TTL_SEC, verifyQrToken } from "@/lib/talmo/punchQr";
import { parseJst } from "@/lib/talmo/time";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
  resetRateLimits();
  delete process.env.TALMO_PUBLIC_BASE_URL; // 公開URLは、必要な試験だけが設定する
});
afterAll(async () => {
  await disconnectAll();
});

async function rejects(p: Promise<unknown>, status: number) {
  try {
    await p;
  } catch (e) {
    expect(e, String(e)).toBeInstanceOf(HttpError);
    expect((e as HttpError).status, (e as HttpError).message).toBe(status);
    return (e as HttpError).message;
  }
  throw new Error(`HTTP ${status} で拒否されるはずが成功した`);
}

const T = parseJst("2026-12-07", "09:00");
const after = (base: Date, sec: number) => new Date(base.getTime() + sec * 1000);
const SECRET_OK = () => process.env.TALMO_PUNCH_QR_SECRET!;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const events = (employeeId: string) => admin.timeEvent.findMany({ where: { employeeId }, orderBy: { occurredAt: "asc" } });

/** QR(at 発行)で、now に確定する。token の時刻と確定時刻を分けて指定できる */
function punchWith(actor: Actor, d: Pick<Display, "id" | "companyId" | "storeId">, type: string, now: Date, opts: { requestKey?: string; tokenAt?: Date } = {}) {
  return punchSvc.punchByQr(db, actor, { token: qrTokenFor(d, opts.tokenAt ?? now), type, requestKey: opts.requestKey ?? key() }, now);
}

/** 公開済みのシフトを作る(店長が作成・公開) */
async function publish(storeId: string, mgr: Actor, rows: { employeeId: string; date: string; start: string; end: string }[]) {
  const p = await shift.createPeriod(db, mgr, { storeId, startDate: "2026-12-01", endDate: "2026-12-31" });
  for (const r of rows) await shift.saveAssignment(db, mgr, { periodId: p.id, employeeId: r.employeeId, date: r.date, startTime: r.start, endTime: r.end });
  await shift.publishPeriod(db, mgr, { periodId: p.id });
}

describe("QRを使わない直接打刻は、API・サービス・DBのどこでも停止している", () => {
  it("直接打刻のAPIは、従業員にも店長にも403。何も記録されない。QR確認・確定のAPIだけが打刻の入口", async () => {
    const body = { type: "clock_in", requestKey: key(), storeId: w.d.store1.id };
    await rejects(dispatch(db, w.emp1, "POST", "employee/punch", new URLSearchParams(), body), 403);
    await rejects(dispatch(db, w.mgr1, "POST", "employee/punch", new URLSearchParams(), body), 403);
    expect(await admin.timeEvent.count()).toBe(0);
    expect(Object.keys(ROUTES).filter((r) => /punch/.test(r) && r.startsWith("POST employee/")).sort()).toEqual(["POST employee/punch", "POST employee/punch/confirm", "POST employee/punch/preview"]);
    expect((await punchSvc.getPunchState(db, w.emp1)).qrRequired).toBe(true);
  });

  it("アプリ通常ロールは、表示セッションのない打刻・他の店舗の表示セッション・停止済みの表示セッションでの打刻を、DBが拒否する", async () => {
    const base = { companyId: w.d.companyA.id, employeeId: w.d.emp1.id, storeId: w.d.store1.id, type: "clock_in", workDate: "2026-12-07", occurredAt: T };
    const insert = (extra: Record<string, unknown>) => withTenant(db, w.emp1, (tx) => tx.timeEvent.create({ data: { ...base, requestKey: key(), ...extra } }));
    await expect(insert({})).rejects.toThrow();
    const other = await openDisplay(w.d.store2.id, T);
    await expect(insert({ deviceSessionId: other.id })).rejects.toThrow();
    const stopped = await openDisplay(w.d.store1.id, T);
    await admin.punchDisplaySession.update({ where: { id: stopped.id }, data: { revokedAt: after(T, -60), revokedById: w.d.users.mgr1.id } });
    await expect(insert({ deviceSessionId: stopped.id })).rejects.toThrow();
    const expired = await openDisplay(w.d.store1.id, T, { endsInHours: 0.001 });
    await expect(insert({ deviceSessionId: expired.id, occurredAt: after(T, 3600) })).rejects.toThrow();
    expect(await admin.timeEvent.count()).toBe(0);
    // 有効な表示セッションなら、DBも受け付ける(上の拒否が表示セッションの有無・有効性によるものであることの確認)
    const ok = await openDisplay(w.d.store1.id, T);
    await expect(insert({ deviceSessionId: ok.id })).resolves.toMatchObject({ type: "clock_in" });
  });
});

describe("QR打刻の基本: 読み取り → 本人の確認 → 本人が確定 → サーバー時刻で記録", () => {
  it("確認画面は店舗名・本人名・いま押せる操作を返し(書き込まない)、確定で記録する。同じQRを使って休憩・退勤まで進める", async () => {
    await publish(w.d.store1.id, w.mgr1, [{ employeeId: w.d.emp1.id, date: "2026-12-07", start: "09:00", end: "18:00" }]);
    const d = await openDisplay(w.d.store1.id, T);
    const pv = await punchSvc.previewQrPunch(db, w.emp1, { token: qrTokenFor(d, T) }, T);
    expect(pv).toMatchObject({ store: { id: w.d.store1.id, name: "架空・本店" }, employeeName: "試験 一郎", state: "off", allowed: ["clock_in"], otherStoreInProgress: false });
    expect(await admin.timeEvent.count()).toBe(0);

    const r1 = await punchWith(w.emp1, d, "clock_in", after(T, 5));
    expect(r1).toMatchObject({ duplicate: false, type: "clock_in", needsReview: false });
    expect(r1.occurredAt).toBe(after(T, 5).toISOString()); // 打刻時刻はサーバー時刻(確定した時刻)
    expect((await punchSvc.previewQrPunch(db, w.emp1, { token: qrTokenFor(d, after(T, 10)) }, after(T, 10))).allowed).toEqual(["break_start", "clock_out"]);
    await punchWith(w.emp1, d, "break_start", parseJst("2026-12-07", "12:00"));
    await punchWith(w.emp1, d, "break_end", parseJst("2026-12-07", "13:00"));
    await punchWith(w.emp1, d, "clock_out", parseJst("2026-12-07", "18:00"));
    const evs = await events(w.d.emp1.id);
    expect(evs.map((e) => e.type)).toEqual(["clock_in", "break_start", "break_end", "clock_out"]);
    expect(evs.every((e) => e.deviceSessionId === d.id && e.storeId === w.d.store1.id && e.workDate === "2026-12-07")).toBe(true);
    expect(await admin.punchReview.count()).toBe(0);
  });

  it("勤怠(打刻)と監査は一緒に保存され、監査には店舗端末ID(表示セッション)が残る。トークン・個人名は監査にもDBにも残らない", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const token = qrTokenFor(d, T);
    const r = await punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, T);
    const logs = await admin.auditLog.findMany({ where: { targetId: r.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ action: "punch_clock_in", targetType: "TimeEvent", userId: w.d.users.uEmp1.id, companyId: w.d.companyA.id });
    expect(logs[0].detail).toContain(`device=${d.id}`);
    // 秘密の値(QRトークン・署名・表示端末のトークン)がどの表にも残らない
    const dump = JSON.stringify([await admin.auditLog.findMany(), await admin.timeEvent.findMany(), await admin.punchReview.findMany(), await admin.punchDisplaySession.findMany()]);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(token.split(".")[1]);
    expect(dump).not.toContain(d.deviceToken);
    expect(logs[0].detail).not.toMatch(/試験|一郎/);
  });
});

describe("QRの署名・期限・法人・店舗の検証", () => {
  it("有効期限(最長45秒): 44秒後は確定でき、45秒後は410(再読取を案内)。期限切れでは何も記録されない", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const token = qrTokenFor(d, T);
    const v = verifyQrToken(token, T, SECRET_OK());
    expect(v.ok && v.payload.exp - v.payload.iat).toBe(QR_TTL_SEC);
    const msg = await rejects(punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, after(T, QR_TTL_SEC)), 410);
    expect(msg).toContain("もう一度読み取って");
    await rejects(punchSvc.previewQrPunch(db, w.emp1, { token }, after(T, 600)), 410);
    expect(await admin.timeEvent.count()).toBe(0);
    await expect(punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, after(T, QR_TTL_SEC - 1))).resolves.toMatchObject({ duplicate: false });
  });

  it("署名が合わない・形式が違うQRは400。別法人のQRは403(存在有無を悟らせない)。何も記録されない", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const token = qrTokenFor(d, T);
    const [body, sig] = token.split(".");
    await rejects(punchSvc.punchByQr(db, w.emp1, { token: `${body}.${sig.slice(0, -1)}${sig.endsWith("A") ? "E" : "A"}`, type: "clock_in", requestKey: key() }, T), 400);
    await rejects(punchSvc.punchByQr(db, w.emp1, { token: "not-a-token", type: "clock_in", requestKey: key() }, T), 400);
    await rejects(punchSvc.punchByQr(db, w.emp1, { token: "", type: "clock_in", requestKey: key() }, T), 400);
    // 法人Bの従業員が、法人AのQRで打刻することはできない
    await rejects(punchSvc.punchByQr(db, w.empB, { token, type: "clock_in", requestKey: key() }, T), 403);
    await rejects(punchSvc.previewQrPunch(db, w.empB, { token }, T), 403);
    expect(await admin.timeEvent.count()).toBe(0);
  });

  it("所属・応援先でない店舗のQRでは打刻できない(403)。応援先の店舗のQRなら打刻できる", async () => {
    const d2 = await openDisplay(w.d.store2.id, T);
    await rejects(punchWith(w.emp2, d2, "clock_in", T), 403); // 試験二郎は本店のみ
    await rejects(punchSvc.previewQrPunch(db, w.emp2, { token: qrTokenFor(d2, T) }, T), 403);
    await expect(punchWith(w.emp1, d2, "clock_in", T)).resolves.toMatchObject({ duplicate: false }); // 試験一郎は駅前店の応援
    expect((await events(w.d.emp1.id))[0].storeId).toBe(w.d.store2.id);
  });

  it("QRに載せた店舗・法人は、表示セッションの店舗・法人と一致しなければ拒否する(署名が正しくても、実在しない表示セッションは400)", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    await rejects(punchWith(w.emp1, { ...d, id: "no-such-session" }, "clock_in", T), 400);
    await rejects(punchWith(w.emp1, { ...d, storeId: w.d.store2.id }, "clock_in", T), 400); // 表示セッションは本店のもの
    expect(await admin.timeEvent.count()).toBe(0);
  });

  it("勤務中の休憩・退勤は、その勤務の店舗のQRでだけ確定できる(別店舗のQRは409)。確認画面も押せる操作を出さない", async () => {
    const d1 = await openDisplay(w.d.store1.id, T);
    const d2 = await openDisplay(w.d.store2.id, T);
    await punchWith(w.emp1, d1, "clock_in", T);
    const pv = await punchSvc.previewQrPunch(db, w.emp1, { token: qrTokenFor(d2, after(T, 60)) }, after(T, 60));
    expect(pv).toMatchObject({ allowed: [], otherStoreInProgress: true, state: "working" });
    await rejects(punchWith(w.emp1, d2, "break_start", after(T, 60)), 409);
    await rejects(punchWith(w.emp1, d2, "clock_out", after(T, 60)), 409);
    await expect(punchWith(w.emp1, d1, "clock_out", after(T, 120))).resolves.toMatchObject({ duplicate: false });
  });

  it("打刻の順序: 出勤前の退勤・休憩中の退勤・勤務中の出勤は409", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    await rejects(punchWith(w.emp1, d, "clock_out", T), 409);
    await rejects(punchWith(w.emp1, d, "break_start", T), 409);
    await punchWith(w.emp1, d, "clock_in", after(T, 1));
    await rejects(punchWith(w.emp1, d, "clock_in", after(T, 2)), 409);
    await punchWith(w.emp1, d, "break_start", after(T, 3));
    await rejects(punchWith(w.emp1, d, "clock_out", after(T, 4)), 409);
    await rejects(punchSvc.punchByQr(db, w.emp1, { token: qrTokenFor(d, T), type: "lunch", requestKey: key() }, T), 400);
    await rejects(punchSvc.punchByQr(db, w.emp1, { token: qrTokenFor(d, T), type: "clock_in", requestKey: "x" }, T), 400);
  });
});

describe("退職者・無効なアカウントは打刻できない", () => {
  it("退職・休職の従業員、退職日を過ぎた従業員は403(確認画面も拒否)。在籍中なら打刻できる", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    // 退職: DBのトリガーが利用者アカウントを無効にする(戻しても自動では有効に戻らない)。無効な利用者は法人コンテキストに入れず、確認画面も打刻も403
    await admin.employee.update({ where: { id: w.d.emp2.id }, data: { status: "resigned" } });
    expect((await admin.user.findUniqueOrThrow({ where: { id: w.d.users.uEmp2.id } })).isActive).toBe(false);
    await rejects(punchWith(w.emp2, d, "clock_in", T), 403);
    await rejects(punchSvc.previewQrPunch(db, w.emp2, { token: qrTokenFor(d, T) }, T), 403);
    // 休職: アカウントは有効のままなので、打刻の検証(在籍状態)そのものが403にする
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "leave" } });
    expect((await admin.user.findUniqueOrThrow({ where: { id: w.d.users.uEmp4.id } })).isActive).toBe(true);
    await rejects(punchWith(w.emp4, d, "clock_in", T), 403);
    await rejects(punchSvc.previewQrPunch(db, w.emp4, { token: qrTokenFor(d, T) }, T), 403);
    // 在籍に戻しても、退職日(前日)を過ぎていれば403
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "active", resignDate: parseJst("2026-12-06", "00:00") } });
    await rejects(punchWith(w.emp4, d, "clock_in", T), 403);
    expect(await admin.timeEvent.count()).toBe(0);
    // 退職日がまだ先なら打刻できる
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { resignDate: parseJst("2026-12-31", "00:00") } });
    await expect(punchWith(w.emp4, d, "clock_in", T)).resolves.toMatchObject({ duplicate: false });
    // 退職の取り消し(在籍に戻す)は、アカウントも管理者が有効に戻したときだけ打刻できる
    await admin.employee.update({ where: { id: w.d.emp2.id }, data: { status: "active" } });
    await rejects(punchWith(w.emp2, d, "clock_in", T), 403);
    await admin.user.update({ where: { id: w.d.users.uEmp2.id }, data: { isActive: true } });
    await expect(punchWith(w.emp2, d, "clock_in", T)).resolves.toMatchObject({ duplicate: false });
  });

  it("無効化されたアカウントは、法人コンテキストに入れず打刻できない", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    await admin.user.update({ where: { id: w.d.users.uEmp4.id }, data: { isActive: false } });
    await expect(punchWith(w.emp4, d, "clock_in", T)).rejects.toThrow();
    expect(await admin.timeEvent.count()).toBe(0);
  });
});

describe("同じ表示中のQRを複数人が使える・同じ打刻の再送は二重登録しない", () => {
  it("同じ表示セッション・同じQRを、複数の従業員が使って打刻できる。人ごとに1件ずつ記録される", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const token = qrTokenFor(d, T);
    const people = [w.emp1, w.emp2, w.emp4];
    const results = await Promise.all(people.map((a) => punchSvc.punchByQr(db, a, { token, type: "clock_in", requestKey: key() }, after(T, 3))));
    expect(results.every((r) => !r.duplicate)).toBe(true);
    expect(new Set(results.map((r) => r.id)).size).toBe(3);
    expect(await admin.timeEvent.count()).toBe(3);
    expect((await admin.timeEvent.findMany()).every((e) => e.deviceSessionId === d.id)).toBe(true);
    // 同じ従業員が、同じQRのまま続けて休憩を押してもよい(状態が合えば)
    await expect(punchSvc.punchByQr(db, w.emp1, { token, type: "break_start", requestKey: key() }, after(T, 20))).resolves.toMatchObject({ duplicate: false });
  });

  it("同じ requestKey の再送(同時5回を含む)は1件のまま。QRの期限が切れた後の再送も、記録済みの結果を返す", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const token = qrTokenFor(d, T);
    const k = key();
    const rs = await Promise.all(Array.from({ length: 5 }, () => punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: k }, after(T, 2))));
    expect(rs.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(new Set(rs.map((r) => r.id)).size).toBe(1);
    const late = await punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: k }, after(T, 300)); // QRは期限切れ
    expect(late).toMatchObject({ duplicate: true, id: rs[0].id });
    expect(await admin.timeEvent.count()).toBe(1);
    expect(await admin.auditLog.count({ where: { action: "punch_clock_in" } })).toBe(1);
    // 同じキーを別の種類の打刻に使い回すことはできない
    await rejects(punchSvc.punchByQr(db, w.emp1, { token, type: "break_start", requestKey: k }, after(T, 5)), 409);
  });
});

describe("表示セッション: 開始・停止・最長12時間・権限", () => {
  it("開始: 担当店長・給与担当は成功し、他店の店長・別法人の給与担当・従業員は403。開始は追加認証(step-up)つきのAPI。表示セッションは最長12時間", async () => {
    expect(requiresStepUp("POST", "punch-display/start")).toBe(true);
    expect(requiresStepUp("POST", "punch-display/stop")).toBe(false);
    process.env.TALMO_PUBLIC_BASE_URL = "https://talmo.example.test";
    try {
      const a = await displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id }, T);
      expect(a.pairingUrl).toMatch(/^https:\/\/talmo\.example\.test\/punch-display#t=[A-Za-z0-9_-]{43}$/);
      const row = await admin.punchDisplaySession.findUniqueOrThrow({ where: { id: a.id } });
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(12 * 3600 * 1000);
      expect(row.tokenHash).toBe(sha(a.pairingUrl.split("#t=")[1])); // DBにはhashだけ
      expect(JSON.stringify(row)).not.toContain(a.pairingUrl.split("#t=")[1]);
      await expect(displaySvc.startDisplay(db, w.payA, { storeId: w.d.store2.id }, T)).resolves.toMatchObject({ storeId: w.d.store2.id });
      await rejects(displaySvc.startDisplay(db, w.mgr2, { storeId: w.d.store1.id }, T), 403);
      await rejects(displaySvc.startDisplay(db, w.payB, { storeId: w.d.store1.id }, T), 403);
      await rejects(displaySvc.startDisplay(db, w.mgrB, { storeId: w.d.store1.id }, T), 403);
      await rejects(displaySvc.startDisplay(db, w.emp1, { storeId: w.d.store1.id }, T), 403);
      await rejects(dispatch(db, w.emp1, "POST", "punch-display/start", new URLSearchParams(), { storeId: w.d.store1.id }), 403);
      await rejects(displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id, hours: 12.5 }, T), 400);
      await rejects(displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id, hours: 0 }, T), 400);
      // 公開URLが未設定なら、リンクを作れないので開始できない(セッションの作成と同じ処理の中で失敗するため残らない)
      delete process.env.TALMO_PUBLIC_BASE_URL;
      const before = await admin.punchDisplaySession.count();
      await rejects(displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id }, T), 503);
      expect(await admin.punchDisplaySession.count()).toBe(before);
    } finally {
      delete process.env.TALMO_PUBLIC_BASE_URL;
    }
  });

  it("同時に有効な表示は1店舗5台まで。停止すると枠が空く。一覧にトークンのhashは出ない", async () => {
    process.env.TALMO_PUBLIC_BASE_URL = "https://talmo.example.test";
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id }, T)).id);
    await rejects(displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id }, T), 409);
    const list = await displaySvc.listDisplays(db, w.mgr1, { storeId: w.d.store1.id }, T);
    expect(list).toHaveLength(5);
    expect(JSON.stringify(list)).not.toMatch(/tokenHash|[0-9a-f]{64}/);
    await displaySvc.stopDisplay(db, w.mgr1, { id: ids[0] }, T);
    expect(await displaySvc.listDisplays(db, w.mgr1, { storeId: w.d.store1.id }, T)).toHaveLength(4);
    await expect(displaySvc.startDisplay(db, w.mgr1, { storeId: w.d.store1.id }, T)).resolves.toBeTruthy();
    await rejects(displaySvc.listDisplays(db, w.mgr2, { storeId: w.d.store1.id }, T), 403);
  });

  it("停止: 担当店長・給与担当だけ。他店の店長・従業員は403。停止すると、QRの更新(発行)と打刻の確定の両方が拒否される(410)", async () => {
    const env = { TALMO_PUBLIC_BASE_URL: "https://talmo.example.test", TALMO_PUNCH_QR_SECRET: SECRET_OK() } as unknown as NodeJS.ProcessEnv;
    const d = await openDisplay(w.d.store1.id, T);
    const live = await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 1), env);
    expect(live.ok).toBe(true);
    const token = qrTokenFor(d, after(T, 1));
    await rejects(displaySvc.stopDisplay(db, w.mgr2, { id: d.id }, after(T, 2)), 403);
    await rejects(displaySvc.stopDisplay(db, w.emp1, { id: d.id }, after(T, 2)), 403);
    await rejects(displaySvc.stopDisplay(db, w.payB, { id: d.id }, after(T, 2)), 403);
    expect((await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 3), env)).ok).toBe(true); // 権限のない人の停止は効かない
    await displaySvc.stopDisplay(db, w.mgr1, { id: d.id }, after(T, 10));
    await displaySvc.stopDisplay(db, w.mgr1, { id: d.id }, after(T, 11)); // 再実行しても同じ結果
    expect(await admin.auditLog.count({ where: { action: "punch_display_stop", targetId: d.id } })).toBe(1);
    const after1 = await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 12), env);
    expect(after1).toMatchObject({ ok: false, status: 410 });
    await rejects(punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, after(T, 12)), 410);
    await rejects(punchSvc.previewQrPunch(db, w.emp1, { token }, after(T, 12)), 410);
    expect(await admin.timeEvent.count()).toBe(0);
    // 停止前の時刻での確定は有効だった時間帯として扱われる(停止は将来に向けて効く)
    await expect(punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, after(T, 5))).resolves.toMatchObject({ duplicate: false });
  });

  it("12時間を過ぎた表示セッションは、QRの発行も打刻の確定もできない。DBも12時間を超える表示セッションを作らせない", async () => {
    const env = { TALMO_PUBLIC_BASE_URL: "https://talmo.example.test", TALMO_PUNCH_QR_SECRET: SECRET_OK() } as unknown as NodeJS.ProcessEnv;
    const d = await openDisplay(w.d.store1.id, T, { endsInHours: 11 }); // createdAt = T-1h → 終了は T+11h(開始から12時間)
    const end = after(T, 11 * 3600);
    expect((await displaySvc.issueDeviceQr(db, d.deviceToken, after(end, -1), env)).ok).toBe(true);
    expect(await displaySvc.issueDeviceQr(db, d.deviceToken, end, env)).toMatchObject({ ok: false, status: 410 });
    await rejects(punchSvc.punchByQr(db, w.emp1, { token: qrTokenFor(d, end), type: "clock_in", requestKey: key() }, end), 410);
    const store = w.d.store1;
    await expect(
      admin.punchDisplaySession.create({ data: { companyId: store.companyId, storeId: store.id, issuedById: w.d.users.mgr1.id, tokenHash: sha("x"), createdAt: T, expiresAt: after(T, 12 * 3600 + 1) } })
    ).rejects.toThrow();
    // 発行したQRの有効期限は、表示セッションの終了を超えない
    const last = await displaySvc.issueDeviceQr(db, d.deviceToken, after(end, -10), env);
    expect(last.ok && new Date(last.expiresAt).getTime()).toBeLessThanOrEqual(end.getTime());
  });

  it("表示端末のトークンは、QRの発行にしか使えない。不正な形式・未登録は401。発行されたQRは自サービスのHTTPSリンクで、45秒以内に期限が切れる", async () => {
    const env = { TALMO_PUBLIC_BASE_URL: "https://talmo.example.test", TALMO_PUNCH_QR_SECRET: SECRET_OK() } as unknown as NodeJS.ProcessEnv;
    const d = await openDisplay(w.d.store1.id, T);
    const r = await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 1), env);
    if (!r.ok) throw new Error("発行できるはず");
    expect(r.url.startsWith("https://talmo.example.test/talmo/punch#t=")).toBe(true);
    expect(r).toMatchObject({ refreshSec: 30, storeName: "架空・本店" });
    expect(new Date(r.expiresAt).getTime() - after(T, 1).getTime()).toBeLessThanOrEqual(45_000);
    const qr = verifyQrToken(r.url.split("#t=")[1], after(T, 2), SECRET_OK());
    expect(qr.ok && qr.payload).toMatchObject({ c: w.d.companyA.id, s: w.d.store1.id, d: d.id });
    for (const bad of ["", "short", "A".repeat(43), "!".repeat(43), null, undefined, 123]) {
      expect(await displaySvc.issueDeviceQr(db, bad, after(T, 1), env), String(bad)).toMatchObject({ ok: false, status: 401 });
    }
    // 発行した結果(応答)に個人情報・従業員名は含まれない
    expect(JSON.stringify(r)).not.toMatch(/試験|店長|給与担当/);
  });

  it("発行者が権限を失うと(無効化・店長の担当解除・役割変更)、その表示セッションのQR発行と打刻は拒否される", async () => {
    const env = { TALMO_PUBLIC_BASE_URL: "https://talmo.example.test", TALMO_PUNCH_QR_SECRET: SECRET_OK() } as unknown as NodeJS.ProcessEnv;
    const d = await openDisplay(w.d.store1.id, T, { issuerId: w.d.users.mgr1.id });
    const token = qrTokenFor(d, T);
    expect((await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 1), env)).ok).toBe(true);
    // 店長の担当店舗を外す
    await admin.storeManager.deleteMany({ where: { userId: w.d.users.mgr1.id, storeId: w.d.store1.id } });
    expect(await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 2), env)).toMatchObject({ ok: false, status: 410 });
    const msg = await rejects(punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, after(T, 2)), 410);
    expect(msg).toContain("権限");
    await admin.storeManager.create({ data: { companyId: w.d.companyA.id, userId: w.d.users.mgr1.id, storeId: w.d.store1.id } });
    expect((await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 3), env)).ok).toBe(true);
    // アカウントの無効化
    await admin.user.update({ where: { id: w.d.users.mgr1.id }, data: { isActive: false } });
    expect(await displaySvc.issueDeviceQr(db, d.deviceToken, after(T, 4), env)).toMatchObject({ ok: false, status: 410 });
    await rejects(punchSvc.punchByQr(db, w.emp1, { token, type: "clock_in", requestKey: key() }, after(T, 4)), 410);
    expect(await admin.timeEvent.count()).toBe(0);
    // 給与担当が発行した表示は、給与担当である間は有効
    const dp = await openDisplay(w.d.store1.id, T, { issuerId: w.d.users.payA.id });
    expect((await displaySvc.issueDeviceQr(db, dp.deviceToken, after(T, 1), env)).ok).toBe(true);
    await admin.user.update({ where: { id: w.d.users.payA.id }, data: { role: "employee" } });
    expect(await displaySvc.issueDeviceQr(db, dp.deviceToken, after(T, 2), env)).toMatchObject({ ok: false, status: 410 });
  });

  it("アプリ通常ロールは、権限のない店舗の表示セッションを作れず、停止以外の変更(期限の延長・トークン差替)もできない(DBの権限)", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const mk = (storeId: string, issuedById: string) => ({ companyId: w.d.companyA.id, storeId, issuedById, tokenHash: sha(key()), createdAt: T, expiresAt: after(T, 3600) });
    // 従業員・他店の店長は作れない / 他人名義でも作れない
    await expect(withTenant(db, w.emp1, (tx) => tx.punchDisplaySession.create({ data: mk(w.d.store1.id, w.d.users.uEmp1.id) }))).rejects.toThrow();
    await expect(withTenant(db, w.mgr2, (tx) => tx.punchDisplaySession.create({ data: mk(w.d.store1.id, w.d.users.mgr2.id) }))).rejects.toThrow();
    await expect(withTenant(db, w.mgr1, (tx) => tx.punchDisplaySession.create({ data: mk(w.d.store1.id, w.d.users.payA.id) }))).rejects.toThrow();
    await expect(withTenant(db, w.mgr1, (tx) => tx.punchDisplaySession.create({ data: mk(w.d.store1.id, w.d.users.mgr1.id) }))).resolves.toBeTruthy();
    // 停止以外の更新(終了時刻の延長・店舗の付け替え)は、列の権限・トリガーで拒否される
    const c = await rawClient("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [w.d.companyA.id, w.d.users.mgr1.id]);
      await c.query("SAVEPOINT s1");
      await expect(c.query(`UPDATE punch_display_sessions SET "expiresAt" = "expiresAt" + interval '1 hour' WHERE id = $1`, [d.id])).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expect(c.query(`UPDATE punch_display_sessions SET "tokenHash" = $2 WHERE id = $1`, [d.id, sha("z")])).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK TO SAVEPOINT s1");
      await expect(c.query(`DELETE FROM punch_display_sessions WHERE id = $1`, [d.id])).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});

describe("公開シフトとの差・シフトなしは店長確認に回る(実際の時刻の申告は修正申請)", () => {
  it("シフトの60分以内は確認不要。60分を超える出勤・シフトのない出勤は確認待ちになり、打刻自体は記録される", async () => {
    await publish(w.d.store1.id, w.mgr1, [
      { employeeId: w.d.emp1.id, date: "2026-12-07", start: "10:00", end: "18:00" },
      { employeeId: w.d.emp2.id, date: "2026-12-07", start: "10:00", end: "19:00" },
    ]);
    const d = await openDisplay(w.d.store1.id, T);
    const near = await punchWith(w.emp1, d, "clock_in", parseJst("2026-12-07", "09:00")); // ちょうど60分前
    expect(near.needsReview).toBe(false);
    const far = await punchWith(w.emp2, d, "clock_in", parseJst("2026-12-07", "08:59")); // 61分前
    expect(far).toMatchObject({ needsReview: true, reviewReason: "out_of_window" });
    const noShift = await punchWith(w.emp4, d, "clock_in", parseJst("2026-12-07", "10:00"));
    expect(noShift).toMatchObject({ needsReview: true, reviewReason: "no_shift" });
    const reviews = await admin.punchReview.findMany({ orderBy: { createdAt: "asc" } });
    expect(reviews.map((r) => [r.employeeId, r.reason, r.deviationMinutes, r.status])).toEqual([
      [w.d.emp2.id, "out_of_window", 61, "pending"],
      [w.d.emp4.id, "no_shift", null, "pending"],
    ]);
    expect(await admin.timeEvent.count()).toBe(3);
    expect((await admin.auditLog.findMany({ where: { action: "punch_clock_in" } })).map((l) => /review=(\w+)/.exec(l.detail ?? "")![1]).sort()).toEqual(["no_shift", "none", "out_of_window"]);
  });

  it("確認待ちがある間は勤怠を締められない。担当店長が確認すると締められる。他店の店長・従業員は確認できず、確認は1回だけ", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    await punchWith(w.emp1, d, "clock_in", parseJst("2026-12-07", "09:00")); // シフトなし → 確認待ち
    await punchWith(w.emp1, d, "clock_out", parseJst("2026-12-07", "18:00")); // シフトなし → 確認待ち
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(board.rows[0].issues).toEqual(["punch_review"]);
    expect(board.pendingPunchReviews.map((r) => [r.type, r.reason])).toEqual([["clock_in", "no_shift"], ["clock_out", "no_shift"]]);
    expect(board.summary.needsReview).toBe(1);
    await rejects(att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" }), 409);

    await rejects(att.confirmPunchReview(db, w.mgr2, { id: board.pendingPunchReviews[0].id }), 403);
    await rejects(att.confirmPunchReview(db, w.emp1, { id: board.pendingPunchReviews[0].id }), 403);
    await rejects(att.confirmPunchReview(db, w.mgrB, { id: board.pendingPunchReviews[0].id }), 403);
    await att.confirmPunchReview(db, w.mgr1, { id: board.pendingPunchReviews[0].id });
    await rejects(att.confirmPunchReview(db, w.mgr1, { id: board.pendingPunchReviews[0].id }), 409);
    await rejects(att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" }), 409); // もう1件が残っている
    await att.confirmPunchReview(db, w.mgr1, { id: board.pendingPunchReviews[1].id });
    const closed = await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    expect(closed).toMatchObject({ alreadyClosed: false, recordCount: 1 });
    expect(await admin.auditLog.count({ where: { action: "punch_review_confirm" } })).toBe(2);
  });

  it("確認待ちの打刻の実際の時刻は、従来の修正申請で申告できる(承認すると実績に反映される)", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    await punchWith(w.emp1, d, "clock_in", parseJst("2026-12-07", "13:00"));
    await punchWith(w.emp1, d, "clock_out", parseJst("2026-12-07", "18:00"));
    const c = await att.submitCorrection(db, w.emp1, { storeId: w.d.store1.id, workDate: "2026-12-07", reason: "QRの読み取りが遅れた", clockIn: "2026-12-07T09:00", clockOut: "2026-12-07T18:00" });
    await att.decideCorrection(db, w.mgr1, { id: c.id, decision: "approve" });
    const b = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(b.rows[0]).toMatchObject({ source: "correction", workMinutes: 540 });
    expect(b.rows[0].issues).toContain("punch_review"); // 打刻の確認は別に必要
  });

  it("日またぎ(22:00〜翌06:00): 出勤日に紐付き、翌朝の退勤も同じ勤務として記録される。QRは翌朝の新しいQRでよい。シフトの範囲内なら確認不要", async () => {
    await publish(w.d.store1.id, w.mgr1, [{ employeeId: w.d.emp1.id, date: "2026-12-07", start: "22:00", end: "06:00" }]);
    const d = await openDisplay(w.d.store1.id, parseJst("2026-12-07", "21:00"), { endsInHours: 11 });
    const d2 = await openDisplay(w.d.store1.id, parseJst("2026-12-08", "05:00")); // 翌朝に開始された別の表示
    const a = await punchWith(w.emp1, d, "clock_in", parseJst("2026-12-07", "21:45"));
    expect(a.needsReview).toBe(false);
    await punchWith(w.emp1, d, "break_start", parseJst("2026-12-08", "01:00"));
    await rejects(punchWith(w.emp1, d2, "break_end", parseJst("2026-12-08", "01:45")), 410); // 表示d2は翌朝4時の開始より前(未開始)なので使えない
    await punchWith(w.emp1, d, "break_end", parseJst("2026-12-08", "01:45"));
    const out = await punchWith(w.emp1, d2, "clock_out", parseJst("2026-12-08", "06:05"));
    expect(out).toMatchObject({ duplicate: false, needsReview: false });
    const evs = await events(w.d.emp1.id);
    expect(evs.map((e) => [e.type, e.workDate])).toEqual([["clock_in", "2026-12-07"], ["break_start", "2026-12-07"], ["break_end", "2026-12-07"], ["clock_out", "2026-12-07"]]);
    const b = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(b.rows[0]).toMatchObject({ workDate: "2026-12-07", overnight: true, issues: [] });
    // 同じ従業員は、翌朝に次の勤務を始められる
    await expect(punchWith(w.emp1, d2, "clock_in", parseJst("2026-12-08", "06:10"))).resolves.toMatchObject({ duplicate: false });
  });
});

describe("既存の勤怠締め", () => {
  it("締め済みの期間の日には、QRで出勤を記録できない(409)。修正申請の経路は残る。締めた期間の外なら出勤できる", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-07", "09:00", "18:00");
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-10" });
    const d = await openDisplay(w.d.store1.id, parseJst("2026-12-08", "09:00"));
    await rejects(punchWith(w.emp1, d, "clock_in", parseJst("2026-12-08", "09:00")), 409);
    await expect(att.submitCorrection(db, w.emp1, { storeId: w.d.store1.id, workDate: "2026-12-08", reason: "QRが使えなかった", clockIn: "2026-12-08T09:00", clockOut: "2026-12-08T18:00" })).resolves.toMatchObject({ status: "pending" });
    const d2 = await openDisplay(w.d.store1.id, parseJst("2026-12-11", "09:00"));
    await expect(punchWith(w.emp1, d2, "clock_in", parseJst("2026-12-11", "09:00"))).resolves.toMatchObject({ duplicate: false });
  });
});

describe("トランザクション整合性: 打刻・確認・監査は全部保存されるか、全部保存されない", () => {
  it("成功すると打刻1・監査1(確認が要るときは確認1も)。拒否された打刻は何も残さない", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    await punchWith(w.emp1, d, "clock_in", T); // シフトなし → 確認あり
    expect([await admin.timeEvent.count(), await admin.punchReview.count(), await admin.auditLog.count({ where: { action: { startsWith: "punch_" } } })]).toEqual([1, 1, 1]);
    await rejects(punchWith(w.emp1, d, "clock_in", after(T, 5)), 409);
    await rejects(punchWith(w.emp1, d, "clock_out", after(T, 400), { tokenAt: T }), 410);
    expect([await admin.timeEvent.count(), await admin.punchReview.count(), await admin.auditLog.count({ where: { action: { startsWith: "punch_" } } })]).toEqual([1, 1, 1]);
  });

  it("監査の保存が失敗したら、打刻も確認も保存されない(同じ処理の中で全部ロールバックされる)。失敗の原因を取り除けば同じ操作が成功する", async () => {
    const d = await openDisplay(w.d.store1.id, T);
    const k = key();
    // 試験用の失敗の注入: 管理ロールで、この試験DBの監査ログへの追記を一時的に拒否するトリガーを置く(試験後に必ず外す)
    await admin.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.test_block_punch_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'punch_clock_in' THEN RAISE EXCEPTION 'injected failure for test'; END IF; RETURN NEW; END $$`);
    await admin.$executeRawUnsafe(`CREATE TRIGGER trg_test_block_punch_audit BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.test_block_punch_audit()`);
    try {
      await expect(punchWith(w.emp1, d, "clock_in", T, { requestKey: k })).rejects.toThrow();
      expect([await admin.timeEvent.count(), await admin.punchReview.count(), await admin.auditLog.count({ where: { action: "punch_clock_in" } })]).toEqual([0, 0, 0]);
    } finally {
      await admin.$executeRawUnsafe(`DROP TRIGGER IF EXISTS trg_test_block_punch_audit ON public.audit_logs`);
      await admin.$executeRawUnsafe(`DROP FUNCTION IF EXISTS public.test_block_punch_audit()`);
    }
    // 同じキーでの再送は、新規として成功する(失敗した試行は何も残していない)
    await expect(punchWith(w.emp1, d, "clock_in", T, { requestKey: k })).resolves.toMatchObject({ duplicate: false });
    expect([await admin.timeEvent.count(), await admin.punchReview.count(), await admin.auditLog.count({ where: { action: "punch_clock_in" } })]).toEqual([1, 1, 1]);
  });
});

describe("レート制限・入力検証(発行・確認・確定)", () => {
  it("QRの確認・確定・表示の開始は利用者ごとの1分あたりの上限がある。上限を超えると429", async () => {
    expect(ROUTES["POST employee/punch/preview"].limit).toBe(30);
    expect(ROUTES["POST employee/punch/confirm"].limit).toBe(20);
    expect(ROUTES["POST punch-display/start"].limit).toBe(10);
    const call = () => dispatch(db, w.emp1, "POST", "employee/punch/confirm", new URLSearchParams(), { token: "x".repeat(30), type: "clock_in", requestKey: key() });
    for (let i = 0; i < 20; i++) await rejects(call(), 400);
    await rejects(call(), 429);
    // 他の利用者の枠には影響しない
    await rejects(dispatch(db, w.emp2, "POST", "employee/punch/confirm", new URLSearchParams(), { token: "x".repeat(30), type: "clock_in", requestKey: key() }), 400);
  });

  it("入力が不正(長すぎるトークン・型違い・余計な法人ID)は400。法人・店舗はQRと本人から決まり、入力の法人IDは使われない", async () => {
    await rejects(dispatch(db, w.emp1, "POST", "employee/punch/preview", new URLSearchParams(), { token: "x".repeat(501) }), 400);
    await rejects(dispatch(db, w.emp1, "POST", "employee/punch/preview", new URLSearchParams(), { token: 123 }), 400);
    await rejects(dispatch(db, w.mgr1, "POST", "punch-display/start", new URLSearchParams(), { storeId: w.d.store1.id, companyId: w.d.companyB.id }), 400); // strict: 余計な項目は受け付けない
    // 従業員の役割でない利用者(給与担当)は打刻の入口に入れない
    await rejects(dispatch(db, w.payA, "POST", "employee/punch/confirm", new URLSearchParams(), { token: "x".repeat(30), type: "clock_in", requestKey: key() }), 403);
  });
});

describe("従来の打刻の試験補助(qrPunch)", () => {
  it("fixture の qrPunch は、表示セッションを用意して確定処理(punchByQr)を呼ぶだけ。直接の書き込み経路ではない", async () => {
    const r = await qrPunch(w.emp1, { type: "clock_in" }, T);
    const ev = await admin.timeEvent.findUniqueOrThrow({ where: { id: r.id } });
    expect(ev.deviceSessionId).toBeTruthy();
  });
});
