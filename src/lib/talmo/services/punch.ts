import {
  type Actor,
  type Db,
  HttpError,
  atomic,
  scoped,
  serializeOn,
  employeeStoreIds,
  isUniqueViolation,
  requireEmployeeId,
} from "../authz";
import { jstDateOf } from "../time";

export const PUNCH_TYPES = ["clock_in", "break_start", "break_end", "clock_out"] as const;
export type PunchType = (typeof PUNCH_TYPES)[number];
export type PunchState = "off" | "working" | "break";

/** 前回の出勤から何時間経ったら「退勤の打刻漏れ」とみなして次の出勤打刻を許すか */
export const STALE_SESSION_HOURS = 20;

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

async function lastSession(db: Db, employeeId: string) {
  const last = await db.timeEvent.findFirst({
    where: { employeeId },
    orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
  });
  if (!last) return { last: null, clockIn: null };
  const clockIn = await db.timeEvent.findFirst({
    where: { employeeId, type: "clock_in", workDate: last.workDate, storeId: last.storeId },
    orderBy: { occurredAt: "desc" },
  });
  return { last, clockIn };
}

async function getPunchStateImpl(db: Db, actor: Actor, now: Date = new Date()) {
  const employeeId = requireEmployeeId(actor);
  const { last, clockIn } = await lastSession(db, employeeId);
  const state = punchStateOf(last, now, clockIn?.occurredAt ?? null);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const stores = await db.store.findMany({ where: { id: { in: storeIds } }, orderBy: { name: "asc" } });
  const links = await db.employeeStore.findMany({ where: { employeeId } });
  const today = jstDateOf(now);
  const todays = await db.timeEvent.findMany({
    where: { employeeId, workDate: { in: [today, jstDateOf(new Date(now.getTime() - 24 * 3600 * 1000))] } },
    orderBy: { occurredAt: "asc" },
  });
  return {
    state,
    allowed: allowedPunches(state),
    currentStoreId: state === "off" ? null : (last?.storeId ?? null),
    stores: stores.map((s) => ({ id: s.id, name: s.name, kind: links.find((l) => l.storeId === s.id)?.kind ?? "primary" })),
    events: todays.map((e) => ({ id: e.id, type: e.type, storeId: e.storeId, workDate: e.workDate, occurredAt: e.occurredAt.toISOString() })),
  };
}

/**
 * 打刻。requestKey(端末が1回の操作ごとに発行)が同じ再送は、新しい行を作らず最初の結果を返す。
 * 打刻時刻はサーバー時刻で記録し、端末の時計は信用しない。
 */
async function punchImpl(
  db: Db,
  actor: Actor,
  input: { type: string; requestKey: string; storeId?: string },
  now: Date = new Date()
) {
  const employeeId = requireEmployeeId(actor);
  if (!PUNCH_TYPES.includes(input.type as PunchType)) throw new HttpError(400, "打刻の種類が正しくありません");
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(input.requestKey)) throw new HttpError(400, "リクエストキーが正しくありません");

  // 同じ従業員の打刻を直列化する: 再送(同じ requestKey)の同時送信でも、後続は先行のコミット後に「再送」と判定される
  await serializeOn(db, `punch:${actor.companyId}:${employeeId}`);
  const dup = await db.timeEvent.findUnique({
    where: { employeeId_requestKey: { employeeId, requestKey: input.requestKey } },
  });
  if (dup) return { duplicate: true, id: dup.id, type: dup.type, occurredAt: dup.occurredAt.toISOString() };

  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const { last, clockIn } = await lastSession(db, employeeId);
  const state = punchStateOf(last, now, clockIn?.occurredAt ?? null);
  const type = input.type as PunchType;
  if (!allowedPunches(state).includes(type)) {
    throw new HttpError(409, state === "off" ? "出勤打刻が必要です" : "この打刻はできません(現在の状態と合いません)");
  }

  let storeId: string;
  let workDate: string;
  if (type === "clock_in") {
    storeId = input.storeId ?? storeIds[0];
    if (!storeId || !storeIds.includes(storeId)) throw new HttpError(403, "この店舗では打刻できません");
    workDate = jstDateOf(now);
  } else {
    // 休憩・退勤は出勤した店舗・出勤日に紐付ける(日またぎでも1勤務として保持)
    storeId = last!.storeId;
    workDate = last!.workDate;
  }

  try {
    // 同じ requestKey の同時送信は一意制約で弾かれる。PostgreSQLはエラー後にトランザクションが中断するため SAVEPOINT で囲み、再照会できるようにする
    const ev = await atomic(db, (t) =>
      t.timeEvent.create({
        data: { companyId: actor.companyId, employeeId, storeId, type, workDate, occurredAt: now, requestKey: input.requestKey },
      })
    );
    return { duplicate: false, id: ev.id, type: ev.type, occurredAt: ev.occurredAt.toISOString() };
  } catch (e) {
    if (isUniqueViolation(e)) {
      const again = await db.timeEvent.findUnique({
        where: { employeeId_requestKey: { employeeId, requestKey: input.requestKey } },
      });
      if (again) return { duplicate: true, id: again.id, type: again.type, occurredAt: again.occurredAt.toISOString() };
    }
    throw e;
  }
}

// 公開入口: 呼び出し元の接続(ルート接続でもトランザクションでも)を、Actorの検証済み法人コンテキストで実行する
export const getPunchState = scoped(getPunchStateImpl);
export const punch = scoped(punchImpl);
