import { appPrisma, testPrisma, resetDb, disconnectAll } from "../testDb";
import { seedDemo, seedDemoBankProfiles, type Demo } from "@/lib/talmo/demoData";
import { randomBytes } from "node:crypto";
import { loadActor, type Actor } from "@/lib/talmo/authz";
import { punchByQr } from "@/lib/talmo/services/punch";
import { signQrToken } from "@/lib/talmo/punchQr";
import { newToken } from "@/lib/auth/secretToken";
import { addDays, parseJst } from "@/lib/talmo/time";

// QR署名鍵(試験専用の使い捨て。値はどこにも保存しない)
process.env.TALMO_PUNCH_QR_SECRET ||= randomBytes(32).toString("hex");

/** サービス・API・repository を呼ぶ接続。アプリ通常ロール(talmo_app)なのでRLSが効く */
export const db = appPrisma;
/** 試験データの投入・削除・結果の直接確認用。管理ロールでRLSの対象外。サービスには渡さない */
export const admin = testPrisma;
export { disconnectAll };
export const MONTH = "2026-12";
export const PAY_DATE = "2026-12-25";

export type World = {
  d: Demo;
  emp1: Actor; emp2: Actor; emp3: Actor; emp4: Actor; empB: Actor;
  mgr1: Actor; mgr2: Actor; mgrB: Actor;
  payA: Actor; payB: Actor;
};

/**
 * 給与の振込先は本人の暗号化口座が唯一の原本なので、試験の既定では全従業員に架空の暗号化口座を登録する。
 * 鍵は試験専用の使い捨て(実行ごとに生成。既に設定されていればそれを使う)。未登録の試験は skipBank で除く。
 */
export async function freshWorld(opts: { skipBank?: boolean } = {}): Promise<World> {
  await resetDb();
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
  const d = await seedDemo(admin);
  if (!opts.skipBank) await seedDemoBankProfiles(admin, d);
  const a = (id: string) => loadActor(db, id);
  return {
    d,
    emp1: await a(d.users.uEmp1.id), emp2: await a(d.users.uEmp2.id), emp3: await a(d.users.uEmp3.id),
    emp4: await a(d.users.uEmp4.id), empB: await a(d.users.uEmpB.id),
    mgr1: await a(d.users.mgr1.id), mgr2: await a(d.users.mgr2.id), mgrB: await a(d.users.mgrB.id),
    payA: await a(d.users.payA.id), payB: await a(d.users.payB.id),
  };
}

let seq = 0;
export const key = () => `req-${Date.now()}-${++seq}-abcdef`;

export type Display = { id: string; companyId: string; storeId: string; deviceToken: string };

/** 店舗の QR表示セッション(管理ロールで作る試験データ)。at の1時間前に開始し、既定は at の11時間後まで(最長12時間の制約内) */
export async function openDisplay(storeId: string, at: Date = new Date(), opts: { issuerId?: string; endsInHours?: number } = {}): Promise<Display> {
  const store = await admin.store.findUniqueOrThrow({ where: { id: storeId } });
  const manager = await admin.storeManager.findFirst({ where: { storeId, companyId: store.companyId } });
  const issuerId = opts.issuerId ?? manager?.userId ?? (await admin.user.findFirstOrThrow({ where: { companyId: store.companyId, role: "payroll" } })).id;
  const { token, hash } = newToken();
  const s = await admin.punchDisplaySession.create({
    data: {
      companyId: store.companyId, storeId, issuedById: issuerId, tokenHash: hash,
      createdAt: new Date(at.getTime() - 3600_000), expiresAt: new Date(at.getTime() + (opts.endsInHours ?? 11) * 3600_000),
    },
  });
  return { id: s.id, companyId: s.companyId, storeId, deviceToken: token };
}

/** 表示セッションが発行したQRのトークン(署名鍵は試験専用) */
export function qrTokenFor(d: Pick<Display, "id" | "companyId" | "storeId">, at: Date = new Date()): string {
  return signQrToken({ companyId: d.companyId, storeId: d.storeId, sessionId: d.id }, at, process.env.TALMO_PUNCH_QR_SECRET!).token;
}

/**
 * QR打刻(サービスの確定処理)。従来の punch と同じ呼び方で使える: storeId省略時は直近の打刻の店舗(なければ最初の所属店舗)。
 * display を渡さなければ、その店舗の表示セッションを at を含む時間帯で新しく作る。
 */
export async function qrPunch(actor: Actor, input: { type: string; requestKey?: string; storeId?: string }, at?: Date, display?: Display) {
  const now = at ?? new Date();
  let storeId = input.storeId;
  if (!storeId) {
    const last = await admin.timeEvent.findFirst({ where: { employeeId: actor.employeeId! }, orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }] });
    storeId = last?.storeId ?? (await admin.employeeStore.findFirstOrThrow({ where: { employeeId: actor.employeeId! } })).storeId;
  }
  const d = display ?? (await openDisplay(storeId, now));
  return punchByQr(db, actor, { token: qrTokenFor({ ...d, storeId }, now), type: input.type, requestKey: input.requestKey ?? key() }, at);
}

/** 確認待ちの打刻をすべて確認済みにする(管理ロール)。勤怠の締め・給与の試験で、確認待ちが締めを止めないようにするための試験用の整理 */
export async function confirmAllPunchReviews() {
  for (const r of await admin.punchReview.findMany({ where: { status: "pending" } })) {
    const payroll = await admin.user.findFirstOrThrow({ where: { companyId: r.companyId, role: "payroll" } });
    await admin.punchReview.update({ where: { id: r.id }, data: { status: "confirmed", decidedById: payroll.id, decidedAt: new Date() } });
  }
}

/** 打刻1勤務(出勤→休憩→退勤)。outDate省略時は同日。日またぎは outDate を翌日にする。確認待ち(シフトとの差)は既定で確認済みにする(leaveReviews で残す) */
export async function workShift(
  actor: Actor,
  storeId: string,
  date: string,
  inTime: string,
  outTime: string,
  opts: { breakStart?: string; breakEnd?: string; outDate?: string; noOut?: boolean; leaveReviews?: boolean } = {}
) {
  await qrPunch(actor, { type: "clock_in", storeId }, parseJst(date, inTime));
  if (opts.breakStart && opts.breakEnd) {
    await qrPunch(actor, { type: "break_start", storeId }, parseJst(date, opts.breakStart));
    await qrPunch(actor, { type: "break_end", storeId }, parseJst(date, opts.breakEnd));
  }
  if (!opts.noOut) {
    await qrPunch(actor, { type: "clock_out", storeId }, parseJst(opts.outDate ?? date, outTime));
  }
  if (!opts.leaveReviews) await confirmAllPunchReviews();
}

export { addDays };
