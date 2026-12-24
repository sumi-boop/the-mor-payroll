import {
  type Actor,
  type Db,
  HttpError,
  atomic,
  auditLog,
  scoped,
  serializeOn,
  employeeStoreIds,
  isUniqueViolation,
  requireEmployeeId,
} from "../authz";
import { tenantDb } from "../tenant";
import { addDays, jstDateOf } from "../time";
import { type QrPayload, qrSecretFrom, verifyQrToken } from "../punchQr";
import { sessionStateAt } from "../punchDb";
import { invalidSessionMessage } from "./punchDisplay";
import { effectivePunches } from "../slotPunch";

export const PUNCH_TYPES = ["clock_in", "break_start", "break_end", "clock_out"] as const;
export type PunchType = (typeof PUNCH_TYPES)[number];
export type PunchState = "off" | "working" | "break";

/** 前回の出勤から何時間経ったら「退勤の打刻漏れ」とみなして次の出勤打刻を許すか */
export const STALE_SESSION_HOURS = 20;
/** 公開シフトの出勤・退勤時刻から、これを超えてずれた打刻は店長確認に回す(分。ちょうど60分は対象外) */
export const REVIEW_WINDOW_MINUTES = 60;

export type EventLike = { type: string; occurredAt: Date };

export function punchStateOf(last: EventLike | null, now: Date, lastClockIn: Date | null): PunchState {
  if (!last || last.type === "clock_out") return "off";
  if (lastClockIn && now.getTime() - lastClockIn.getTime() > STALE_SESSION_HOURS * 3600 * 1000) return "off";
  return last.type === "break_start" ? "break" : "working";
}

const ALLOWED: Record<PunchState, PunchType[]> = {
  off: ["clock_in"],
  working: ["break_start", "clock_out"],
  break: ["break_end"],
};

export function allowedPunches(state: PunchState): PunchType[] {
  return ALLOWED[state];
}

export type ShiftLike = { date: string; startAt: Date; endAt: Date };
export type ReviewReason = "no_shift" | "out_of_window";

/**
 * 公開済みシフトと打刻時刻を比べ、店長確認が要るか判定する(純粋関数)。休憩の打刻は対象外。
 * - 出勤: 出勤日と翌日(日またぎの早い出勤)のシフトの開始時刻のうち最も近いものとの差。シフトがなければ no_shift。
 * - 退勤: 出勤した日(workDate)のシフトの終了時刻との差。シフトがなければ no_shift。
 * ずれが REVIEW_WINDOW_MINUTES を超えたら out_of_window。実際に働いた時刻の申告は、従来の修正申請で行う。
 */
export function reviewFor(type: PunchType, at: Date, workDate: string, shifts: ShiftLike[]): { reason: ReviewReason; deviationMinutes: number | null } | null {
  if (type === "break_start" || type === "break_end") return null;
  const candidates =
    type === "clock_in"
      ? shifts.filter((s) => s.date === workDate || s.date === addDays(workDate, 1)).map((s) => s.startAt)
      : shifts.filter((s) => s.date === workDate).map((s) => s.endAt);
  if (candidates.length === 0) return { reason: "no_shift", deviationMinutes: null };
  const deviation = Math.min(...candidates.map((c) => Math.abs(at.getTime() - c.getTime()))) / 60000;
  if (deviation > REVIEW_WINDOW_MINUTES) return { reason: "out_of_window", deviationMinutes: Math.round(deviation) };
  return null;
}

async function lastSession(db: Db, employeeId: string, now: Date) {
  const today = jstDateOf(now);
  const where = { employeeId, workDate: { in: [today, addDays(today, -1)] } };
  const raw = await db.timeEvent.findMany({ where, orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }] });
  const corrections = await db.attendanceCorrection.findMany({ where: { ...where, status: "approved", shiftSlotId: { not: null } } });
  const events = effectivePunches(raw, corrections);
  const recent = events.at(-1);
  if (recent?.storeId) {
    const clockIn = [...events].reverse().find((e) => e.type === "clock_in" && e.storeId === recent.storeId && e.workDate === recent.workDate);
    return { last: { ...recent, storeId: recent.storeId }, clockIn, events };
  }
  const last = await db.timeEvent.findFirst({
    where: { employeeId },
    orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
  });
  if (!last) return { last: null, clockIn: null, events };
  const clockIn = await db.timeEvent.findFirst({
    where: { employeeId, type: "clock_in", workDate: last.workDate, storeId: last.storeId },
    orderBy: { occurredAt: "desc" },
  });
  return { last, clockIn, events };
}

async function getPunchStateImpl(db: Db, actor: Actor, now: Date = new Date()) {
  const employeeId = requireEmployeeId(actor);
  const { last, clockIn, events } = await lastSession(db, employeeId, now);
  const state = punchStateOf(last, now, clockIn?.occurredAt ?? null);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const stores = await db.store.findMany({ where: { id: { in: storeIds } }, orderBy: { name: "asc" } });
  const links = await db.employeeStore.findMany({ where: { employeeId } });
  return {
    state,
    // 打刻はQRを読み取ったときだけ(画面・APIとも直接の打刻はできない)。この値は表示用で、押せる操作は previewQrPunch が返す
    qrRequired: true,
    allowed: allowedPunches(state),
    currentStoreId: state === "off" ? null : (last?.storeId ?? null),
    stores: stores.map((s) => ({ id: s.id, name: s.name, kind: links.find((l) => l.storeId === s.id)?.kind ?? "primary" })),
    events: events.map((e) => ({ id: e.id, type: e.type, storeId: e.storeId, workDate: e.workDate, occurredAt: e.occurredAt.toISOString() })),
  };
}

/** 記録済みの打刻の応答(再送のとき)。店長確認の有無は記録済みの確認から引く */
async function recordedResult(db: Db, ev: { id: string; type: string; occurredAt: Date }, duplicate: boolean) {
  const review = await db.punchReview.findUnique({ where: { timeEventId: ev.id }, select: { reason: true } });
  return { duplicate: duplicate as boolean, id: ev.id, type: ev.type, occurredAt: ev.occurredAt.toISOString(), needsReview: !!review, reviewReason: (review?.reason ?? null) as string | null };
}

const MSG_QR_INVALID = "QRコードが正しくありません。店舗の画面のQRをもう一度読み取ってください";
const MSG_QR_EXPIRED = "QRコードの期限が切れました。店舗の画面のQRをもう一度読み取ってください";
const MSG_FORBIDDEN_STORE = "この店舗では打刻できません";

/**
 * QRの検証(署名・期限・法人)と、表示セッション・従業員の有効性の確認。書き込みはしない。
 * 署名・期限・法人・店舗端末・本人・所属店舗のどれが欠けても、同じ種類の拒否(存在有無を悟らせない)にする。
 */
function resolveQr(actor: Actor, token: unknown, now: Date, opts: { checkExpiry: boolean }): QrPayload {
  let secret: string;
  try {
    secret = qrSecretFrom();
  } catch {
    throw new HttpError(503, "打刻の設定が完了していません。管理者に連絡してください");
  }
  const v = verifyQrToken(token, now, secret, { checkExpiry: opts.checkExpiry });
  if (!v.ok) throw new HttpError(v.reason === "expired" ? 410 : 400, v.reason === "expired" ? MSG_QR_EXPIRED : MSG_QR_INVALID);
  if (v.payload.c !== actor.companyId) throw new HttpError(403, MSG_FORBIDDEN_STORE);
  return v.payload;
}

/** 従業員本人の有効性(在籍・同じ法人)と、QRの店舗が所属・応援先であること。表示セッションの有効性(停止・期限・発行者の権限)もDBで確認する */
async function assertPunchAllowed(db: Db, actor: Actor, employeeId: string, qr: QrPayload, now: Date) {
  // 法人条件付きrepositoryを通して引く(別法人・存在しない従業員は同じ null)
  const emp = await tenantDb(db, actor).employees.get(employeeId);
  if (!emp || emp.status !== "active" || (emp.resignDate && emp.resignDate.getTime() <= now.getTime())) {
    throw new HttpError(403, "現在は打刻できません。店長に確認してください");
  }
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  if (!storeIds.includes(qr.s)) throw new HttpError(403, MSG_FORBIDDEN_STORE);
  const session = await sessionStateAt(db, qr.d, now);
  if (!session || session.company_id !== qr.c || session.store_id !== qr.s) throw new HttpError(400, MSG_QR_INVALID);
  if (!session.valid) throw new HttpError(410, invalidSessionMessage(session.reason));
  return { employeeName: emp.name, storeName: session.store_name };
}

/**
 * QRを読み取った直後の確認(書き込まない)。ログイン済みの従業員本人・店舗名・いま押せる操作を返す。
 * 勤務中の休憩・退勤は、その勤務の店舗のQRでだけ押せる(別の店舗のQRでは押せる操作なし)。
 */
async function previewQrPunchImpl(db: Db, actor: Actor, input: { token: string }, now: Date = new Date()) {
  const employeeId = requireEmployeeId(actor);
  const qr = resolveQr(actor, input.token, now, { checkExpiry: true });
  const { employeeName, storeName } = await assertPunchAllowed(db, actor, employeeId, qr, now);
  const { last, clockIn } = await lastSession(db, employeeId, now);
  const state = punchStateOf(last, now, clockIn?.occurredAt ?? null);
  const otherStore = state !== "off" && last!.storeId !== qr.s;
  return {
    store: { id: qr.s, name: storeName },
    employeeName,
    state,
    allowed: otherStore ? [] : allowedPunches(state),
    otherStoreInProgress: otherStore,
    expiresAt: new Date(qr.exp * 1000).toISOString(),
    serverTime: now.toISOString(),
  };
}

/**
 * QR打刻の確定。打刻時刻はサーバー時刻で記録し、端末の時計は信用しない。
 * 確定時に再検証するもの: 本人の有効性・法人・所属/応援店舗・QRの署名と期限・店舗端末(表示セッション)の有効性・打刻順序・勤務店舗との一致・勤怠締め。
 * requestKey(1回の操作ごとに端末が発行)が同じ再送は、新しい行を作らず最初の結果を返す(期限切れ後の再送でも同じ)。
 * 勤怠(打刻)・店長確認・監査(店舗端末IDつき)は1つの原子的な単位で保存する。どれかが失敗すれば全て保存しない。
 */
async function punchByQrImpl(db: Db, actor: Actor, input: { token: string; type: string; requestKey: string }, now: Date = new Date()) {
  const employeeId = requireEmployeeId(actor);
  if (!PUNCH_TYPES.includes(input.type as PunchType)) throw new HttpError(400, "打刻の種類が正しくありません");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(input.requestKey)) throw new HttpError(400, "リクエストキーが正しくありません");
  const type = input.type as PunchType;

  // 同じ従業員の打刻を直列化する: 再送(同じ requestKey)の同時送信でも、後続は先行のコミット後に「再送」と判定される
  await serializeOn(db, `punch:${actor.companyId}:${employeeId}`);

  // 署名の確認(期限はまだ見ない)→ 通信の再送なら、記録済みの結果を返す
  const signed = resolveQr(actor, input.token, now, { checkExpiry: false });
  const dup = await db.timeEvent.findUnique({ where: { employeeId_requestKey: { employeeId, requestKey: input.requestKey } } });
  if (dup) {
    if (dup.type !== type || dup.storeId !== signed.s) throw new HttpError(409, "このリクエストキーは別の打刻に使われています");
    return recordedResult(db, dup, true);
  }

  // 新規の打刻: 期限まで含めて検証
  const qr = resolveQr(actor, input.token, now, { checkExpiry: true });
  await assertPunchAllowed(db, actor, employeeId, qr, now);
  await serializeOn(db, `attendance:${actor.companyId}:${qr.s}`);

  const { last, clockIn } = await lastSession(db, employeeId, now);
  const state = punchStateOf(last, now, clockIn?.occurredAt ?? null);
  if (!allowedPunches(state).includes(type)) {
    throw new HttpError(409, state === "off" ? "出勤打刻が必要です" : "この打刻はできません(現在の状態と合いません)");
  }

  let workDate: string;
  if (type === "clock_in") {
    workDate = jstDateOf(now);
  } else {
    // 休憩・退勤は出勤した店舗・出勤日に紐付ける(日またぎでも1勤務として保持)。別の店舗のQRでは確定できない
    if (last!.storeId !== qr.s) throw new HttpError(409, "勤務中の店舗のQRで打刻してください");
    workDate = last!.workDate;
  }
  const closed = await db.attendanceClose.findFirst({ where: { storeId: qr.s, periodStart: { lte: workDate }, periodEnd: { gte: workDate } }, select: { id: true } });
  if (closed) throw new HttpError(409, "この日の勤怠は締め済みです。店長へ連絡してください");

  const shifts =
    type === "clock_in" || type === "clock_out"
      ? await db.shiftAssignment.findMany({
          where: { employeeId, storeId: qr.s, date: { in: [workDate, addDays(workDate, 1)] }, period: { status: "published" }, isDraft: false },
          select: { date: true, startAt: true, endAt: true },
        })
      : [];
  const review = reviewFor(type, now, workDate, shifts);

  try {
    // 同じ requestKey の同時送信は一意制約で弾かれる。PostgreSQLはエラー後にトランザクションが中断するため SAVEPOINT で囲み、再照会できるようにする
    const ev = await atomic(db, async (t) => {
      const created = await t.timeEvent.create({
        data: { companyId: actor.companyId, employeeId, storeId: qr.s, type, workDate, occurredAt: now, requestKey: input.requestKey, deviceSessionId: qr.d },
      });
      if (review) {
        await t.punchReview.create({
          data: { companyId: actor.companyId, timeEventId: created.id, employeeId, storeId: qr.s, workDate, reason: review.reason, deviationMinutes: review.deviationMinutes },
        });
      }
      // 監査にはトークンを残さない。店舗端末ID(表示セッション)と確認要否だけ
      await auditLog(t, actor, `punch_${type}`, "TimeEvent", created.id, `device=${qr.d};store=${qr.s};review=${review?.reason ?? "none"}`);
      return created;
    });
    return { duplicate: false as boolean, id: ev.id, type: ev.type, occurredAt: ev.occurredAt.toISOString(), needsReview: !!review, reviewReason: (review?.reason ?? null) as string | null };
  } catch (e) {
    if (isUniqueViolation(e)) {
      const again = await db.timeEvent.findUnique({ where: { employeeId_requestKey: { employeeId, requestKey: input.requestKey } } });
      if (again) return recordedResult(db, again, true);
    }
    throw e;
  }
}

// 公開入口: 呼び出し元の接続(ルート接続でもトランザクションでも)を、Actorの検証済み法人コンテキストで実行する
export const getPunchState = scoped(getPunchStateImpl);
export const previewQrPunch = scoped(previewQrPunchImpl);
export const punchByQr = scoped(punchByQrImpl);
