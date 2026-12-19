import {
  type Actor,
  type Db,
  HttpError,
  atomic,
  scoped,
  assertStoreManager,
  auditLog,
  employeeStoreIds,
  isUniqueViolation,
  requireEmployeeId,
} from "../authz";
import { type BreakInterval, type WorkSegment, daysBetween, isValidDate, jstDateOf, monthRange, parseJstLocal, workBreakdown, workDuration } from "../time";
import { termAt } from "../payCalc";
import { hasOverlappingWork } from "../payPreview";
import { plannedWork, statutoryBreakMinutes, sumPlannedShifts } from "../shiftWork";
import { findEmployeePublishedShifts } from "./shift";
import { tenantDb } from "../tenant";
import { notify, userIdsOfEmployees } from "../notify";
import { correctionDecided } from "@/lib/notify/messages";

export type Issue = "clock_out_missing" | "break_open" | "no_punch" | "pending_correction" | "punch_review";
/** 締めを止める(確認待ち)問題。punch_review = シフトから60分を超える打刻・シフトのない打刻の店長確認待ち */
export const BLOCKING_ISSUES: Issue[] = ["clock_out_missing", "break_open", "pending_correction", "punch_review"];

export type DayRow = {
  employeeId: string;
  employeeName: string;
  workDate: string;
  shiftStart: string | null;
  shiftEnd: string | null;
  plannedBreakMinutes: number | null;
  plannedWorkMinutes: number | null;
  clockIn: string | null;
  clockOut: string | null;
  breakMinutes: number;
  /** 休憩の時間帯(打刻から)。null=時間帯が不明(修正申請で分数だけ指定) */
  breaks: { start: string; end: string }[] | null;
  /** 休憩の時間帯が不明なため、深夜時間を規則(通常時間帯から先に差し引く)で割り振った */
  breakPositionAssumed: boolean;
  workMinutes: number;
  nightMinutes: number;
  overnight: boolean;
  support: boolean; // 他店舗の所属者が応援で勤務
  source: "punch" | "correction" | "none";
  diffMinutes: number | null; // 実績−シフト(労働時間差)
  issues: Issue[];
  closed: boolean;
};

type Ev = { type: string; occurredAt: Date; workDate: string };

/** AttendanceRecord.breaksJson → 休憩区間。null/不正は「時間帯が不明」 */
export function parseBreaks(json: string | null): BreakInterval[] | null {
  if (json == null) return null;
  try {
    const arr = JSON.parse(json) as unknown;
    if (!Array.isArray(arr)) return null;
    const out: BreakInterval[] = [];
    for (const it of arr) {
      if (!Array.isArray(it) || it.length !== 2) return null;
      const start = new Date(String(it[0]));
      const end = new Date(String(it[1]));
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
      out.push({ start, end });
    }
    return out;
  } catch {
    return null;
  }
}

/** 1出勤日のイベント列から実績を組み立てる(純粋関数) */
export function sessionOf(events: Ev[]) {
  const sorted = [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  const clockIn = sorted.find((e) => e.type === "clock_in")?.occurredAt ?? null;
  const clockOut = [...sorted].reverse().find((e) => e.type === "clock_out")?.occurredAt ?? null;
  let breakMs = 0;
  let openBreakAt: Date | null = null;
  const breaks: BreakInterval[] = [];
  for (const e of sorted) {
    if (e.type === "break_start") openBreakAt = e.occurredAt;
    else if (e.type === "break_end" && openBreakAt) {
      breakMs += e.occurredAt.getTime() - openBreakAt.getTime();
      breaks.push({ start: openBreakAt, end: e.occurredAt });
      openBreakAt = null;
    }
  }
  return { clockIn, clockOut, breakMinutes: Math.round(breakMs / 60000), breaks, breakOpen: openBreakAt !== null };
}

/**
 * 店舗・期間の日別勤怠(シフトとの差、打刻漏れ、日またぎ、店舗応援を含む)。
 * 承認済みの修正申請は実績に反映し、未承認の申請がある日は「確認待ち」にする。
 */
async function computeStoreDays(db: Db, storeId: string, from: string, to: string): Promise<DayRow[]> {
  const members = await db.employeeStore.findMany({
    where: { storeId },
    include: { employee: { select: { id: true, name: true } } },
  });
  const memberIds = members.map((m) => m.employeeId);
  // 法人コンテキストのトランザクション(=1接続)内なので、問い合わせは直列に実行する
  const events = await db.timeEvent.findMany({ where: { storeId, workDate: { gte: from, lte: to } } });
  const corrections = await db.attendanceCorrection.findMany({ where: { storeId, workDate: { gte: from, lte: to } }, orderBy: { createdAt: "asc" } });
  const assignments = await db.shiftAssignment.findMany({
    where: { storeId, date: { gte: from, lte: to }, period: { status: "published" } },
  });
  const records = await db.attendanceRecord.findMany({ where: { storeId, workDate: { gte: from, lte: to } } });
  const punchReviews = await db.punchReview.findMany({ where: { storeId, status: "pending", workDate: { gte: from, lte: to } }, select: { employeeId: true, workDate: true } });
  const primaryStores = await db.employeeStore.findMany({
    where: { employeeId: { in: memberIds }, kind: "primary" },
  });
  const primaryOf = new Map(primaryStores.map((p) => [p.employeeId, p.storeId]));
  const nameOf = new Map(members.map((m) => [m.employeeId, m.employee.name]));

  const keys = new Set<string>();
  for (const e of events) keys.add(`${e.employeeId}|${e.workDate}`);
  for (const c of corrections) keys.add(`${c.employeeId}|${c.workDate}`);
  for (const a of assignments) keys.add(`${a.employeeId}|${a.date}`);
  for (const r of records) keys.add(`${r.employeeId}|${r.workDate}`);
  const reviewKeys = new Set(punchReviews.map((r) => `${r.employeeId}|${r.workDate}`));

  const rows: DayRow[] = [];
  for (const key of [...keys].sort()) {
    const [employeeId, workDate] = key.split("|");
    if (!nameOf.has(employeeId)) continue; // 店舗の所属・応援者以外は表示しない
    const sess = sessionOf(events.filter((e) => e.employeeId === employeeId && e.workDate === workDate));
    const shift = assignments.find((a) => a.employeeId === employeeId && a.date === workDate);
    const dayCorr = corrections.filter((c) => c.employeeId === employeeId && c.workDate === workDate);
    const approved = [...dayCorr].reverse().find((c) => c.status === "approved");
    const pending = dayCorr.some((c) => c.status === "pending");
    const record = records.find((r) => r.employeeId === employeeId && r.workDate === workDate);

    let clockIn = sess.clockIn;
    let clockOut = sess.clockOut;
    let breakMinutes = sess.breakMinutes;
    let breaks: BreakInterval[] | null = sess.breaks;
    let breakOpen = sess.breakOpen;
    let source: DayRow["source"] = clockIn ? "punch" : "none";
    if (approved) {
      clockIn = approved.proposedClockIn ?? clockIn;
      clockOut = approved.proposedClockOut ?? clockOut;
      breakMinutes = approved.proposedBreakMinutes ?? breakMinutes;
      if (approved.proposedBreakMinutes != null) {
        breakOpen = false;
        breaks = null; // 分数だけの申請: 休憩の時間帯は不明
      }
      source = "correction";
    }
    if (record) {
      // 締め済みは締め時点の確定値を表示する
      clockIn = record.startAt;
      clockOut = record.endAt;
      breakMinutes = record.breakMinutes;
      breaks = parseBreaks(record.breaksJson);
      breakOpen = false;
      source = record.source === "correction" ? "correction" : "punch";
    }

    const issues: Issue[] = [];
    if (clockIn && !clockOut) issues.push("clock_out_missing");
    if (breakOpen) issues.push("break_open");
    if (!clockIn && !clockOut && shift) issues.push("no_punch");
    if (pending) issues.push("pending_correction");
    // 店長確認待ちの打刻は、締め済みの日(確定値で表示)では問題にしない。確認するまで締めを止める
    if (reviewKeys.has(key) && !record) issues.push("punch_review");

    let workMinutes = 0;
    let nightMinutes = 0;
    let breakPositionAssumed = false;
    if (clockIn && clockOut && clockOut > clockIn) {
      const w = workBreakdown({ startAt: clockIn, endAt: clockOut, breakMinutes, breaks });
      workMinutes = w.workMinutes;
      nightMinutes = w.nightMinutes;
      breakPositionAssumed = w.breakPositionAssumed;
    }
    const plannedWorkMinutes = shift ? plannedWork(shift.startAt, shift.endAt, shift)?.workMinutes ?? null : null;
    const diffMinutes = plannedWorkMinutes !== null && clockIn && clockOut && clockOut > clockIn && !breakOpen ? workMinutes - plannedWorkMinutes : null;
    rows.push({
      employeeId,
      employeeName: nameOf.get(employeeId) ?? "",
      workDate,
      shiftStart: shift?.startAt.toISOString() ?? null,
      shiftEnd: shift?.endAt.toISOString() ?? null,
      plannedBreakMinutes: shift?.plannedBreakMinutes ?? null,
      plannedWorkMinutes,
      clockIn: clockIn?.toISOString() ?? null,
      clockOut: clockOut?.toISOString() ?? null,
      breakMinutes,
      breaks: breaks ? breaks.map((b) => ({ start: b.start.toISOString(), end: b.end.toISOString() })) : null,
      breakPositionAssumed,
      workMinutes,
      nightMinutes,
      overnight: !!(clockIn && clockOut && jstDateOf(clockIn) !== jstDateOf(clockOut)),
      support: primaryOf.get(employeeId) !== storeId,
      source,
      diffMinutes,
      issues,
      closed: !!record,
    });
  }
  return rows;
}

async function getAttendanceBoardImpl(db: Db, actor: Actor, input: { storeId: string; from: string; to: string }) {
  assertStoreManager(actor, input.storeId);
  if (!isValidDate(input.from) || !isValidDate(input.to) || input.from > input.to) throw new HttpError(400, "対象期間が正しくありません");
  if (daysBetween(input.from, input.to) > 62) throw new HttpError(400, "対象期間は2か月以内にしてください");
  const rows = await computeStoreDays(db, input.storeId, input.from, input.to);
  // 同じ法人で応援勤務がある場合も、一日の法定休憩を本人の合計実績で判定する。
  // 他店舗の明細や時刻は店長へ返さず、担当店舗の行に不足分だけを返す。
  const employeeIds = [...new Set(rows.filter((r) => r.clockIn && r.clockOut).map((r) => r.employeeId))];
  const evidence = employeeIds.length > 0
    ? await readWorkEvidence(db, actor.companyId, employeeIds, input.from, input.to)
    : null;
  const shortageByDay = new Map<string, number>();
  if (evidence) {
    for (const employeeId of employeeIds) {
      const { work, excludedDays } = collectWork({
        records: evidence.records.filter((r) => r.employeeId === employeeId),
        events: evidence.events.filter((r) => r.employeeId === employeeId),
        corrections: evidence.corrections.filter((r) => r.employeeId === employeeId),
        pendingReviews: evidence.pendingReviews.filter((r) => r.employeeId === employeeId),
      });
      const days = new Map<string, typeof work>();
      for (const row of work) {
        const day = days.get(row.workDate) ?? [];
        day.push(row);
        days.set(row.workDate, day);
      }
      for (const [date, day] of days) {
        if (excludedDays.has(date) || hasOverlappingWork(day)) continue;
        let worked = 0;
        let rested = 0;
        for (const shift of day) {
          const duration = workDuration(shift);
          worked += duration.workMinutes;
          rested += duration.breakMinutes;
        }
        shortageByDay.set(`${employeeId}|${date}`, Math.max(0, Math.ceil(statutoryBreakMinutes(worked) - rested)));
      }
    }
  }
  const pending = await db.attendanceCorrection.findMany({
    where: { storeId: input.storeId, status: "pending" },
    orderBy: { createdAt: "asc" },
  });
  const reviews = await db.punchReview.findMany({
    where: { storeId: input.storeId, status: "pending" },
    include: { timeEvent: { select: { type: true, occurredAt: true } } },
    orderBy: { createdAt: "asc" },
  });
  const names = await tenantDb(db, actor).employees.names([...pending.map((p) => p.employeeId), ...reviews.map((r) => r.employeeId)]);
  const closes = await db.attendanceClose.findMany({ where: { storeId: input.storeId }, orderBy: { periodStart: "desc" }, take: 6 });
  return {
    rows: rows.map((r) => ({ ...r, restShortageMinutes: r.clockIn && r.clockOut ? shortageByDay.get(`${r.employeeId}|${r.workDate}`) ?? null : null })),
    pendingCorrections: pending.map((c) => ({
      id: c.id,
      employeeName: names.find((n) => n.id === c.employeeId)?.name ?? "",
      workDate: c.workDate,
      reason: c.reason,
      proposedClockIn: c.proposedClockIn?.toISOString() ?? null,
      proposedClockOut: c.proposedClockOut?.toISOString() ?? null,
      proposedBreakMinutes: c.proposedBreakMinutes,
      createdAt: c.createdAt.toISOString(),
    })),
    pendingPunchReviews: reviews.map((r) => ({
      id: r.id,
      employeeName: names.find((n) => n.id === r.employeeId)?.name ?? "",
      workDate: r.workDate,
      type: r.timeEvent.type,
      occurredAt: r.timeEvent.occurredAt.toISOString(),
      reason: r.reason,
      deviationMinutes: r.deviationMinutes,
    })),
    closes: closes.map((c) => ({ id: c.id, periodStart: c.periodStart, periodEnd: c.periodEnd, closedAt: c.closedAt.toISOString() })),
    summary: {
      needsReview: rows.filter((r) => r.issues.some((i) => BLOCKING_ISSUES.includes(i))).length,
      noPunch: rows.filter((r) => r.issues.includes("no_punch")).length,
      total: rows.length,
    },
  };
}

async function submitCorrectionImpl(
  db: Db,
  actor: Actor,
  input: { storeId: string; workDate: string; reason: string; clockIn?: string | null; clockOut?: string | null; breakMinutes?: number | null }
) {
  const employeeId = requireEmployeeId(actor);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  if (!storeIds.includes(input.storeId)) throw new HttpError(403, "この店舗では申請できません");
  if (!isValidDate(input.workDate)) throw new HttpError(400, "日付が正しくありません");
  const reason = (input.reason ?? "").trim();
  if (reason.length === 0) throw new HttpError(400, "理由を入力してください");
  if (reason.length > 200) throw new HttpError(400, "理由は200文字以内で入力してください");
  const clockIn = input.clockIn ? parseJstLocal(input.clockIn) : null;
  const clockOut = input.clockOut ? parseJstLocal(input.clockOut) : null;
  if ((input.clockIn && !clockIn) || (input.clockOut && !clockOut)) throw new HttpError(400, "日時が正しくありません");
  const breakMinutes = input.breakMinutes ?? null;
  if (breakMinutes != null && (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes > 480)) {
    throw new HttpError(400, "休憩時間が正しくありません");
  }
  if (!clockIn && !clockOut && breakMinutes == null) throw new HttpError(400, "修正する内容を入力してください");

  // 修正後の出勤・退勤が揃うか確認(片方だけ修正する場合は打刻済みの側と組み合わせる)
  const events = await db.timeEvent.findMany({ where: { employeeId, storeId: input.storeId, workDate: input.workDate } });
  const sess = sessionOf(events);
  const finalIn = clockIn ?? sess.clockIn;
  const finalOut = clockOut ?? sess.clockOut;
  if (finalIn && finalOut) {
    const span = finalOut.getTime() - finalIn.getTime();
    if (span <= 0 || span > 24 * 3600 * 1000) throw new HttpError(400, "出勤・退勤時刻が正しくありません");
  }
  if (!finalIn || !finalOut) throw new HttpError(400, "出勤と退勤の両方が分かるよう入力してください");

  const pending = await db.attendanceCorrection.findFirst({
    where: { employeeId, storeId: input.storeId, workDate: input.workDate, status: "pending" },
  });
  if (pending) throw new HttpError(409, "この日の修正申請は確認待ちです");

  const created = await db.attendanceCorrection.create({
    data: {
      companyId: actor.companyId,
      employeeId,
      storeId: input.storeId,
      workDate: input.workDate,
      reason,
      proposedClockIn: clockIn,
      proposedClockOut: clockOut,
      proposedBreakMinutes: breakMinutes,
    },
  });
  await auditLog(db, actor, "attendance_correction_submit", "AttendanceCorrection", created.id);
  return { id: created.id, status: created.status };
}

async function listMyCorrectionsImpl(db: Db, actor: Actor) {
  const employeeId = requireEmployeeId(actor);
  const rows = await db.attendanceCorrection.findMany({
    where: { employeeId },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  return rows.map((c) => ({
    id: c.id,
    workDate: c.workDate,
    reason: c.reason,
    status: c.status,
    decisionNote: c.decisionNote,
    createdAt: c.createdAt.toISOString(),
  }));
}

/** 店長の承認・却下。並行して同じ申請を処理しても、勝つのは1件だけ。 */
async function decideCorrectionImpl(
  db: Db,
  actor: Actor,
  input: { id: string; decision: string; note?: string }
) {
  if (input.decision !== "approve" && input.decision !== "reject") throw new HttpError(400, "操作が正しくありません");
  const corr = await tenantDb(db, actor).attendanceCorrections.get(input.id);
  if (!corr) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  assertStoreManager(actor, corr.storeId);
  const note = input.note?.trim() || null;
  if (input.decision === "reject" && !note) throw new HttpError(400, "却下の理由を入力してください");

  const status = input.decision === "approve" ? "approved" : "rejected";
  const won = await db.attendanceCorrection.updateMany({
    where: { id: corr.id, status: "pending" },
    data: { status, decidedById: actor.userId, decidedAt: new Date(), decisionNote: note },
  });
  if (won.count !== 1) throw new HttpError(409, "この申請は既に処理されています");

  if (status === "approved") await applyApprovedToClosedDay(db, actor, corr.id);
  await auditLog(db, actor, `attendance_correction_${input.decision}`, "AttendanceCorrection", corr.id);
  // 本人へ通知(却下の理由は通知に書かない。画面で確認する)。一意キー = 申請。決定は1回だけ(競合の負け側は上で409)
  await notify(db, correctionDecided({ workDate: corr.workDate, approved: status === "approved" }), `correction_decided:${corr.id}`, await userIdsOfEmployees(db, actor.companyId, [corr.employeeId]));
  return { id: corr.id, status };
}

/**
 * 店長による打刻の確認(公開シフトから60分を超える・シフトがない打刻を、そのまま実績として認める)。担当店舗の店長だけ。
 * 打刻の内容は変えない。実際に働いた時刻と違う場合は、従業員が従来の修正申請で申告し、店長が承認する。
 * 並行して同じ確認を処理しても、勝つのは1件だけ。
 */
async function confirmPunchReviewImpl(db: Db, actor: Actor, input: { id: string; note?: string }) {
  const review = await db.punchReview.findFirst({ where: { id: input.id } });
  if (!review) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  assertStoreManager(actor, review.storeId);
  const note = input.note?.trim() || null;
  if (note && note.length > 200) throw new HttpError(400, "メモは200文字以内で入力してください");
  const won = await db.punchReview.updateMany({
    where: { id: review.id, status: "pending" },
    data: { status: "confirmed", decidedById: actor.userId, decidedAt: new Date(), decisionNote: note },
  });
  if (won.count !== 1) throw new HttpError(409, "この確認は既に処理されています");
  await auditLog(db, actor, "punch_review_confirm", "PunchReview", review.id, `reason=${review.reason}`);
  return { id: review.id, status: "confirmed" as const };
}

/** 締め済みの日の承認は、勤怠記録を更新する(給与は訂正版で反映される) */
async function applyApprovedToClosedDay(db: Db, actor: Actor, correctionId: string) {
  const c = await db.attendanceCorrection.findUniqueOrThrow({ where: { id: correctionId } });
  const record = await db.attendanceRecord.findUnique({
    where: { employeeId_storeId_workDate: { employeeId: c.employeeId, storeId: c.storeId, workDate: c.workDate } },
  });
  if (!record) return;
  const startAt = c.proposedClockIn ?? record.startAt;
  const endAt = c.proposedClockOut ?? record.endAt;
  await db.attendanceRecord.update({
    where: { id: record.id },
    data: {
      startAt,
      endAt,
      breakMinutes: c.proposedBreakMinutes ?? record.breakMinutes,
      // 分数だけの修正は休憩の時間帯が不明になる。出退勤だけの修正は従来の時間帯を保つ
      breaksJson: c.proposedBreakMinutes != null ? null : record.breaksJson,
      source: "correction",
    },
  });
  await auditLog(db, actor, "attendance_amend_after_close", "AttendanceRecord", record.id);
}

/** 勤怠の締め。確認待ちがある間は締められない。同じ期間の再実行は新しい記録を作らない。 */
async function closeAttendanceImpl(db: Db, actor: Actor, input: { storeId: string; periodStart: string; periodEnd: string }) {
  assertStoreManager(actor, input.storeId);
  if (!isValidDate(input.periodStart) || !isValidDate(input.periodEnd) || input.periodStart > input.periodEnd) {
    throw new HttpError(400, "対象期間が正しくありません");
  }
  const same = await db.attendanceClose.findUnique({
    where: { storeId_periodStart_periodEnd: { storeId: input.storeId, periodStart: input.periodStart, periodEnd: input.periodEnd } },
  });
  if (same) return { closeId: same.id, alreadyClosed: true, recordCount: await db.attendanceRecord.count({ where: { closeId: same.id } }) };
  const overlap = await db.attendanceClose.findFirst({
    where: { storeId: input.storeId, periodStart: { lte: input.periodEnd }, periodEnd: { gte: input.periodStart } },
  });
  if (overlap) throw new HttpError(409, "既に締めた期間と重なっています");

  const rows = await computeStoreDays(db, input.storeId, input.periodStart, input.periodEnd);
  const blocked = rows.filter((r) => r.issues.some((i) => BLOCKING_ISSUES.includes(i)));
  if (blocked.length > 0) {
    throw new HttpError(409, `確認待ちが${blocked.length}件あります。打刻漏れ・修正申請を解消してから締めてください`);
  }
  const targets = rows.filter((r) => r.clockIn && r.clockOut && !r.closed);

  try {
    return await atomic(db, async (t) => {
      const close = await t.attendanceClose.create({
        data: { companyId: actor.companyId, storeId: input.storeId, periodStart: input.periodStart, periodEnd: input.periodEnd, closedById: actor.userId },
      });
      for (const r of targets) {
        await t.attendanceRecord.create({
          data: {
            companyId: actor.companyId,
            closeId: close.id,
            employeeId: r.employeeId,
            storeId: input.storeId,
            workDate: r.workDate,
            startAt: new Date(r.clockIn!),
            endAt: new Date(r.clockOut!),
            breakMinutes: r.breakMinutes,
            breaksJson: r.breaks ? JSON.stringify(r.breaks.map((b) => [b.start, b.end])) : null,
            source: r.source === "correction" ? "correction" : "punch",
          },
        });
      }
      await auditLog(t, actor, "attendance_close", "AttendanceClose", close.id, `count=${targets.length}`);
      return { closeId: close.id, alreadyClosed: false, recordCount: targets.length };
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      // 並行して同じ期間を締めた場合は先に完了した締めを返す
      const again = await db.attendanceClose.findUnique({
        where: { storeId_periodStart_periodEnd: { storeId: input.storeId, periodStart: input.periodStart, periodEnd: input.periodEnd } },
      });
      if (again) return { closeId: again.id, alreadyClosed: true, recordCount: await db.attendanceRecord.count({ where: { closeId: again.id } }) };
    }
    throw e;
  }
}

// ---------------- 本人の当月の勤務(個人ページのホーム) ----------------

export type MonthSummaryInput = {
  records: { storeId: string; workDate: string; startAt: Date; endAt: Date; breakMinutes: number; breaksJson: string | null }[];
  events: { storeId: string; workDate: string; type: string; occurredAt: Date }[];
  corrections: { storeId: string; workDate: string; status: string; proposedClockIn: Date | null; proposedClockOut: Date | null; proposedBreakMinutes: number | null; createdAt: Date }[];
  pendingReviews: { storeId: string; workDate: string }[];
};

/**
 * 本人の当月の実働時間と勤務日数(純粋関数)。
 *  - 締め済み(AttendanceRecord)を優先する。同じ店舗・日の打刻は二重に数えない。
 *  - 未締めは、店長の締めと同じ規則(打刻の組み立て・承認済みの修正申請の反映・休憩の控除)で確定できる勤務だけを「暫定」として足す。
 *    出勤のみ・退勤なし・休憩が開いたまま・未承認の修正申請や打刻確認がある日・退勤が出勤以前の日は含めない(excludedDays に数える)。
 *    シフト予定だけで打刻がない日は含めない。打刻が無くても、承認済みの修正申請だけで出退勤が成立する日は含める(店長の勤怠ボードと同じ)。
 *    確認待ちの修正申請・打刻確認だけの日は excludedDays に数える。却下のみの日は何も足さない・数えない。
 *  - 勤務日数は日付(JST)のユニーク数。同じ日に複数店舗・複数回働いても1日。実働が0分の日は数えない。
 */
type AttendanceWork = WorkSegment & { storeId: string; workDate: string; confirmed: boolean };

export function collectWork(input: MonthSummaryInput) {
  const key = (storeId: string, workDate: string) => `${storeId}|${workDate}`;
  const work: AttendanceWork[] = [];
  const excludedKeys = new Set<string>();
  const excludedDays = new Set<string>();

  const closed = new Set<string>();
  for (const r of input.records) {
    closed.add(key(r.storeId, r.workDate));
    work.push({ ...r, breaks: parseBreaks(r.breaksJson), confirmed: true });
  }

  const open = new Set<string>();
  // 未締めの対象日 = 打刻 / 承認済み・確認待ちの修正申請 / 確認待ちの打刻確認がある日(店長の getAttendanceBoard と同じ)。
  // 打刻が無く承認済みの修正申請だけで成立する勤務も含める。却下(rejected)だけの日は対象にしない。
  for (const e of input.events) if (!closed.has(key(e.storeId, e.workDate))) open.add(key(e.storeId, e.workDate));
  for (const c of input.corrections) if ((c.status === "approved" || c.status === "pending") && !closed.has(key(c.storeId, c.workDate))) open.add(key(c.storeId, c.workDate));
  for (const r of input.pendingReviews) if (!closed.has(key(r.storeId, r.workDate))) open.add(key(r.storeId, r.workDate));
  for (const k of open) {
    const [storeId, workDate] = k.split("|");
    const sess = sessionOf(input.events.filter((e) => e.storeId === storeId && e.workDate === workDate));
    const dayCorr = input.corrections.filter((c) => c.storeId === storeId && c.workDate === workDate).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const approved = [...dayCorr].reverse().find((c) => c.status === "approved");
    let { clockIn, clockOut, breakMinutes, breaks, breakOpen } = { ...sess, breaks: sess.breaks as BreakInterval[] | null };
    if (approved) {
      clockIn = approved.proposedClockIn ?? clockIn;
      clockOut = approved.proposedClockOut ?? clockOut;
      breakMinutes = approved.proposedBreakMinutes ?? breakMinutes;
      if (approved.proposedBreakMinutes != null) { breakOpen = false; breaks = null; }
    }
    const pending = dayCorr.some((c) => c.status === "pending") || input.pendingReviews.some((r) => r.storeId === storeId && r.workDate === workDate);
    if (!clockIn || !clockOut || clockOut <= clockIn || breakOpen || pending) {
      excludedKeys.add(k);
      excludedDays.add(workDate);
      continue;
    }
    work.push({ storeId, workDate, startAt: clockIn, endAt: clockOut, breakMinutes, breaks, confirmed: false });
  }
  return { work, excludedKeys, excludedDays };
}

export function computeMonthSummary(input: MonthSummaryInput) {
  const { work, excludedDays } = collectWork(input);
  let confirmedMinutes = 0;
  let provisionalMinutes = 0;
  const days = new Set<string>();
  const provisionalDays = new Set<string>();
  for (const shift of work) {
    const { workMinutes } = workBreakdown(shift);
    if (shift.confirmed) confirmedMinutes += workMinutes;
    else provisionalMinutes += workMinutes;
    if (workMinutes > 0) {
      days.add(shift.workDate);
      if (!shift.confirmed) provisionalDays.add(shift.workDate);
    }
  }
  return { confirmedMinutes, provisionalMinutes, totalMinutes: confirmedMinutes + provisionalMinutes, workDays: days.size, provisionalDays: provisionalDays.size, excludedDays: excludedDays.size };
}

export async function readWorkEvidence(db: Db, companyId: string, employeeIds: string[], from: string, to: string) {
  const where = { companyId, employeeId: { in: employeeIds }, workDate: { gte: from, lte: to } };
  const records = await db.attendanceRecord.findMany({ where });
  const events = await db.timeEvent.findMany({ where });
  const corrections = await db.attendanceCorrection.findMany({ where });
  const pendingReviews = await db.punchReview.findMany({ where: { ...where, status: "pending" }, select: { employeeId: true, storeId: true, workDate: true } });
  return { records, events, corrections, pendingReviews };
}

/** 個人ページのホーム: 本人の当月(JST)の実働時間・勤務日数・公開シフト。 */
async function getMyMonthSummaryImpl(db: Db, actor: Actor) {
  if (!actor.employeeId) return { applicable: false as const };
  const employeeId = actor.employeeId;
  const month = jstDateOf(new Date()).slice(0, 7);
  const { first, last } = monthRange(month);
  const inputs = await readWorkEvidence(db, actor.companyId, [employeeId], first, last);
  const shifts = await findEmployeePublishedShifts(db, actor.companyId, employeeId, { from: first, to: last });
  return { applicable: true as const, month, ...computeMonthSummary(inputs), planned: sumPlannedShifts(shifts) };
}

/**
 * 個人ページのホーム: 本人の現在の時給(JSTの今日に適用される条件。給与計算と同じ termAt)。
 * 時給制で金額が設定済みのときだけ金額を返す。月給制・未設定は金額を出さない(誤表示しない)。条件は従業員単位(店舗別の時給は存在しない)。
 */
async function getMyCurrentWageImpl(db: Db, actor: Actor) {
  if (!actor.employeeId) return { applicable: false as const };
  const terms = await db.payTerm.findMany({ where: { employeeId: actor.employeeId, companyId: actor.companyId } });
  const t = termAt(terms, jstDateOf(new Date()));
  if (!t) return { applicable: true as const, kind: "unset" as const };
  if (t.payType === "hourly" && t.hourlyWage != null) return { applicable: true as const, kind: "hourly" as const, hourlyWage: t.hourlyWage };
  if (t.payType === "monthly") return { applicable: true as const, kind: "monthly" as const };
  return { applicable: true as const, kind: "unset" as const };
}

// 公開入口: 呼び出し元の接続(ルート接続でもトランザクションでも)を、Actorの検証済み法人コンテキストで実行する
export const getAttendanceBoard = scoped(getAttendanceBoardImpl);
export const submitCorrection = scoped(submitCorrectionImpl);
export const listMyCorrections = scoped(listMyCorrectionsImpl);
export const decideCorrection = scoped(decideCorrectionImpl);
export const confirmPunchReview = scoped(confirmPunchReviewImpl);
export const closeAttendance = scoped(closeAttendanceImpl);
export const getMyMonthSummary = scoped(getMyMonthSummaryImpl);
export const getMyCurrentWage = scoped(getMyCurrentWageImpl);
