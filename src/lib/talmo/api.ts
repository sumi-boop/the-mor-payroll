/**
 * TALMO API のルート表。1か所で「誰が(役割)」「何を(入力検証)」「どのサービスを」を定義する。
 * 会社ID・店舗IDなど権限範囲は入力に含めず、Actor(DBから引いた本人の範囲)で決める。
 */
import { z } from "zod";
import { type Actor, type Db, hasPayrollAccess, HttpError, requireRole, type TalmoRole } from "./authz";
import { withTenant } from "./tenantContext";
import * as shift from "./services/shift";
import * as shiftPlanning from "./services/shiftPlanning";
import { positionRowsSchema } from "./shiftPositions";
import { shiftPatternsSchema } from "./shiftPatterns";
import { shiftTimeStepSchema } from "./shiftTimeStep";
import * as staffing from "./services/staffing";
import * as visibility from "./services/shiftVisibility";
import * as punch from "./services/punch";
import * as display from "./services/punchDisplay";
import * as att from "./services/attendance";
import * as pay from "./services/payroll";
import * as out from "./services/outputs";
import * as payImport from "./services/payrollImport";
import { MAX_PAYROLL_CSV_CHARS } from "./payrollCsv";
import * as profile from "./services/privateProfile";
import * as accounts from "./services/accounts";
import * as recovery from "./services/recoveryEmail";
import * as notif from "./services/notifications";
import * as commute from "./services/commute";
import * as legalHoliday from "./services/legalHoliday";
import { saveProfileInput } from "./privateProfile";
import { checkRateLimit } from "./rateLimit";

export type ApiResult =
  | { kind: "json"; data: unknown }
  | { kind: "binary"; body: Buffer; contentType: string; fileName: string };

type Ctx = { db: Db; actor: Actor; query: URLSearchParams; body: unknown };
type Route = {
  roles: TalmoRole[];
  /** 給与ワークスペース: roles に加え、明示付与のある店長(役割は店長のまま)も許す。サービス側も requirePayrollAccess で同じ判定をする */
  payrollGrant?: boolean;
  schema?: z.ZodType;
  /** 個人情報API: 利用者ごとの1分あたりの上限と、入力の不備を項目名つきで返すか */
  limit?: number;
  detailedErrors?: boolean;
  /** 高感度操作: 直近の第二要素の確認(step-up。セッションの stepUpAt が有効時間内)を要求する。HTTPの入口(route.ts)で強制する */
  stepUp?: boolean;
  /** 「端末保持」から復旧したセッション(trustedDeviceId つき)のときだけ step-up を要求する。通常のログインのセッションには要求しない */
  stepUpWhenRestored?: boolean;
  /** 本人の2FAが有効なときだけ step-up を要求する(2FA未設定の従業員は、確認に使う認証アプリが無いので要求しない) */
  stepUpWhen2fa?: boolean;
  /** 店長・給与担当(2FAが必須の役割)は常に step-up を要求し、従業員は2FAが有効なときだけ要求する(連絡先・認証用メールの登録) */
  stepUpPrivileged?: boolean;
  handler: (ctx: Ctx, input: never) => Promise<ApiResult | unknown> };

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const id = z.string().min(1).max(64);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** JSTの日時 "YYYY-MM-DDTHH:mm" */
const datetime = z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/);
const text = z.string().max(200);
/** シフト期間の指定: 従来の periodId、または 店舗+日付(期間を意識せず、日付からシフト表を引く) */
const hasPeriodTarget = (i: { periodId?: string; storeId?: string; date?: string }) => !!i.periodId || (!!i.storeId && !!i.date);
const periodTarget = { periodId: id.optional(), storeId: id.optional(), date: date.optional() };

function route<S extends z.ZodType>(
  roles: TalmoRole[],
  schema: S | null,
  handler: (ctx: Ctx, input: z.infer<S>) => Promise<unknown>
): Route {
  return { roles, schema: schema ?? undefined, handler: handler as Route["handler"] };
}

/** 個人情報APIの設定(レート制限つき。入力の不備は値を含めず項目名と案内文だけ返す) */
function sensitive<S extends z.ZodType>(
  roles: TalmoRole[],
  schema: S | null,
  limit: number,
  handler: (ctx: Ctx, input: z.infer<S>) => Promise<unknown>
): Route {
  return { ...route(roles, schema, handler), limit, detailedErrors: true };
}

/** 利用者ごとの1分あたりの上限つきの通常ルート(打刻のQR確認・確定、表示の開始・停止) */
function limited<S extends z.ZodType>(
  roles: TalmoRole[],
  schema: S | null,
  limit: number,
  handler: (ctx: Ctx, input: z.infer<S>) => Promise<unknown>
): Route {
  return { ...route(roles, schema, handler), limit };
}

/** 給与ワークスペースの操作の印(給与担当に加え、明示付与のある店長)。契約・課金・通知の管理・他の店長向けの操作には付けない */
const payrollWorkspace = (r: Route): Route => ({ ...r, payrollGrant: true });

/** 高感度操作の印(給与確定・口座を含むCSV・他人のパスワード再設定リンクの発行)。 */
const stepUp = (r: Route): Route => ({ ...r, stepUp: true });

/** 復旧セッション(端末保持から作り直したセッション)でだけ step-up を必須にする印(給与明細・本人情報・振込口座の読取と更新) */
const stepUpIfRestored = (r: Route): Route => ({ ...r, stepUpWhenRestored: true });

/** 本人の2FAが有効なときだけ step-up を必須にする印(本人宛てのパスワード再設定メールの申請) */
const stepUpIf2fa = (r: Route): Route => ({ ...r, stepUpWhen2fa: true });

/** 店長・給与担当は常に、従業員は2FAが有効なときだけ step-up を必須にする印(連絡先・認証用メールの登録の申請) */
const stepUpPrivileged = (r: Route): Route => ({ ...r, stepUpPrivileged: true });

/** この操作が、役割に応じた step-up(店長・給与担当は常に / 従業員は2FA有効時)を要求するか。HTTPの入口が役割と2FA状態で判定する */
export function requiresStepUpPrivileged(method: string, path: string): boolean {
  return ROUTES[`${method} ${path}`]?.stepUpPrivileged === true;
}

/** この操作が「2FAが有効な利用者にだけ」step-up を要求するか(HTTPの入口が、本人の2FA状態と合わせて判定する) */
export function requiresStepUpWhen2fa(method: string, path: string): boolean {
  return ROUTES[`${method} ${path}`]?.stepUpWhen2fa === true;
}

/**
 * この操作に step-up が必要か(HTTPの入口が、セッションの step-up を確認するために使う)。
 * restored: セッションが端末保持からの復旧によるものか。復旧セッションだけ、stepUpIfRestored の操作でも必要になる。
 */
export function requiresStepUp(method: string, path: string, restored = false): boolean {
  const r = ROUTES[`${method} ${path}`];
  return r?.stepUp === true || (restored && r?.stepUpWhenRestored === true);
}

const q = (ctx: Ctx, key: string) => ctx.query.get(key) ?? "";

export const ROUTES: Record<string, Route> = {
  // ---- 共通 ----
  "GET me": route(["employee", "manager", "payroll"], null, async ({ db, actor }) => {
    const user = await db.user.findUniqueOrThrow({ where: { id: actor.userId }, select: { name: true } });
    const company = await db.company.findUniqueOrThrow({ where: { id: actor.companyId }, select: { name: true } });
    return { name: user.name, role: actor.role, companyName: company.name };
  }),

  // ---- 従業員 ----
  "GET employee/commute": stepUpIfRestored(route(["employee", "manager"], null, ({ db, actor }) => commute.listMyCommutes(db, actor))),
  "POST employee/commute": stepUpIfRestored(sensitive(["employee", "manager"], commute.commuteInput, 20, ({ db, actor }, input) => commute.requestCommute(db, actor, input))),
  "POST employee/commute/cancel": stepUpIfRestored(route(["employee", "manager"], z.object({ id }), ({ db, actor }, input) => commute.cancelCommute(db, actor, input.id))),
  "GET manager/commute": route(["manager", "payroll"], null, ({ db, actor, query }) => commute.listCommuteApprovals(db, actor, query.get("storeId"))),
  "POST manager/commute": route(["manager", "payroll"], z.object({ id, approved: z.boolean() }), ({ db, actor }, input) => commute.decideCommute(db, actor, input)),
  "GET employee/periods": route(["employee", "manager"], null, ({ db, actor }) => shift.listMyPeriods(db, actor)),
  // 日付ベースの希望提出(期間の作成・選択・締切なし)。読み取りでは何も作らない
  "GET employee/preference-calendar": route(["employee", "manager"], null, ({ db, actor, query }) =>
    shift.getMyPreferenceCalendar(db, actor, { from: query.get("from") ?? "", to: query.get("to") ?? "" })
  ),
  // storeId(日付ベース。最大62日分・複数の月にまたがってよい) または 従来の periodId(その期間内・最大31日分)
  "POST employee/preferences": route(
    ["employee", "manager"],
    z.object({
      periodId: id.optional(),
      storeId: id.optional(),
      items: z.array(z.object({ date, kind: z.enum(["work", "standby", "off"]), startTime: time.nullish(), endTime: time.nullish(), note: z.string().max(100).nullish() })).min(1).max(62),
    }).refine((i) => !!i.periodId || !!i.storeId),
    ({ db, actor }, input) => shift.submitPreferences(db, actor, input)
  ),
  "GET employee/shift-cover": route(["employee", "manager"], null, ({ db, actor }) => shift.listMyCover(db, actor)),
  "POST employee/shift-cover": route(["employee", "manager"], z.object({ assignmentId: id }), ({ db, actor }, input) => shift.createCover(db, actor, input)),
  "POST employee/shift-cover/action": route(["employee", "manager"], z.object({ id, action: z.enum(["volunteer", "cancel", "withdraw"]) }), ({ db, actor }, input) => shift.actOnCover(db, actor, input)),
  "GET employee/shifts": route(["employee", "manager"], null, ({ db, actor, query }) =>
    shift.getMyShifts(db, actor, { from: query.get("from") ?? "0000-01-01", to: query.get("to") ?? "9999-12-31" })
  ),
  // 月カレンダー用: 所属・応援先店舗の公開済みシフト。見せる範囲は店舗ごとの公開範囲(shift-visibility)で決まる。従来の employee/shifts は変更しない
  "GET employee/team-shifts": route(["employee", "manager"], null, ({ db, actor, query }) =>
    visibility.getTeamShifts(db, actor, { from: query.get("from") ?? "", to: query.get("to") ?? "", storeId: query.get("storeId") ?? undefined })
  ),
  // 店長: 担当店舗の公開済みシフトの月次履歴(過去・未来とも保存どおり。閲覧専用)。従業員用の team-shifts は店長の権限では広げない
  "GET manager/published-shifts": route(["manager"], null, ({ db, actor, query }) =>
    visibility.getManagerPublishedShifts(db, actor, { storeId: query.get("storeId") ?? "", from: query.get("from") ?? "", to: query.get("to") ?? "" })
  ),
  "GET employee/punch": route(["employee", "manager"], null, ({ db, actor }) => punch.getPunchState(db, actor)),
  // QRを使わない直接打刻は停止(サーバー側で常に拒否。DBも表示セッションのない打刻を拒否する)。打刻は下の preview → confirm だけ
  "POST employee/punch": route(["employee", "manager"], z.object({}).passthrough(), async () => {
    throw new HttpError(403, "打刻は、店舗の画面に表示されたQRコードをスマートフォンのカメラで読み取って行ってください");
  }),
  // QRを読み取った直後の確認(書き込まない)。トークンは本文で受け取り、ログ・監査・DBに残さない
  "POST employee/punch/preview": limited(
    ["employee", "manager"],
    z.object({ token: z.string().max(500) }),
    30,
    ({ db, actor }, input) => punch.previewQrPunch(db, actor, input)
  ),
  // 本人が確定する打刻(出勤・休憩・退勤)。時刻はサーバー時刻
  "POST employee/punch/confirm": limited(
    ["employee", "manager"],
    z.object({ token: z.string().max(500), type: z.string().max(20), requestKey: z.string().max(64) }),
    20,
    ({ db, actor }, input) => punch.punchByQr(db, actor, input)
  ),
  // 個人ページのホーム: 当月(JST)の実働時間・勤務日数(本人の分だけ。時給は含めない)
  "GET employee/month-summary": route(["employee", "manager"], null, ({ db, actor }) => att.getMyMonthSummary(db, actor)),
  // 現在の時給(機微)。端末保持から復旧したセッションでは step-up が必要。ホームは自動では取得せず、必要なとき明示操作で取得する
  "GET employee/current-wage": stepUpIfRestored(route(["employee", "manager"], null, ({ db, actor }) => att.getMyCurrentWage(db, actor))),
  "GET employee/pay-preview": stepUpIfRestored(sensitive(["employee", "manager"], null, 30, ({ db, actor }) => pay.getMyPayPreview(db, actor))),
  "GET employee/corrections": route(["employee", "manager"], null, ({ db, actor }) => att.listMyCorrections(db, actor)),
  "GET employee/correction-slots": route(["employee", "manager"], null, ({ db, actor, query }) =>
    att.getMyCorrectionSlots(db, actor, { storeId: query.get("storeId") ?? "", workDate: query.get("workDate") ?? "" })),
  "POST employee/correction-slots": route(
    ["employee", "manager"],
    z.object({
      storeId: id, workDate: date, shiftSlotId: id, reason: text,
      edits: z.array(z.object({
        type: z.enum(["clock_in", "break_start", "break_end", "clock_out"]),
        occurredAt: z.string().length(16), replaces: z.string().min(1).max(128).nullish(),
      })).min(1).max(8),
    }),
    ({ db, actor }, input) => att.submitSlotCorrection(db, actor, input),
  ),
  "POST employee/corrections": route(
    ["employee", "manager"],
    z.object({ storeId: id, workDate: date, reason: text, clockIn: z.string().max(16).nullish(), clockOut: z.string().max(16).nullish(), breakMinutes: z.number().int().nullish() }),
    ({ db, actor }, input) => att.submitCorrection(db, actor, input)
  ),
  // 給与明細の一覧・PDF: 端末保持から復旧したセッションでは step-up が必要(通常のログインは従来どおり)
  "GET employee/payslips": stepUpIfRestored(route(["employee", "manager"], null, ({ db, actor }) => pay.listMyPayslips(db, actor))),
  "GET employee/payslip-pdf": stepUpIfRestored(route(["employee", "manager"], null, async ({ db, actor, query }) => ({
    kind: "binary" as const,
    ...(await out.myPayslipPdf(db, actor, query.get("id") ?? "")),
  }))),

  // ---- 店長 ----
  "GET manager/legal-holidays": route(["manager", "payroll"], null, ({ db, actor, query }) =>
    legalHoliday.listLegalHolidays(db, actor, { storeId: query.get("storeId") ?? "", from: query.get("from") ?? "", to: query.get("to") ?? "" })
  ),
  "POST manager/legal-holidays": route(["manager", "payroll"], legalHoliday.legalHolidaySetInput, ({ db, actor }, input) => legalHoliday.setLegalHoliday(db, actor, input)),
  "GET manager/stores": route(["manager"], null, ({ db, actor }) => shift.listManagerStores(db, actor)),
  "GET manager/shift-cover": route(["manager"], null, ({ db, actor, query }) => shift.listManagerCover(db, actor, query.get("storeId") ?? "")),
  "POST manager/shift-cover": route(["manager"], z.object({ id, approved: z.boolean() }), ({ db, actor }, input) => shift.decideCover(db, actor, input)),
  "POST manager/preference-hours": route(
    ["manager"],
    z.object({ storeId: id, hours: z.object({ mode: z.enum(["within", "fixed"]), open: time, close: time }).nullable() }),
    ({ db, actor }, input) => shift.setPreferenceHours(db, actor, input)
  ),
  "POST manager/staff-order": route(
    ["manager"],
    z.object({ storeId: id, employeeIds: z.array(id).max(1000), version: z.number().int().min(0) }),
    ({ db, actor }, input) => shift.saveStaffOrder(db, actor, input)
  ),
  "POST manager/shift-planning": route(
    ["manager"],
    z.object({ storeId: id, patterns: shiftPatternsSchema, hourlyRate: z.number().int().min(0).max(100000).nullable(), dailyBudget: z.number().int().min(0).max(100000000).nullable(), shiftTimeStepMinutes: shiftTimeStepSchema.optional() }),
    ({ db, actor }, input) => shiftPlanning.savePlanningSettings(db, actor, input)
  ),
  "POST manager/position-staffing": route(
    ["manager"],
    z.object({ storeId: id, rows: positionRowsSchema }),
    ({ db, actor }, input) => shiftPlanning.savePositionStaffing(db, actor, input)
  ),
  "POST manager/reflect-preferences": route(["manager"], z.object(periodTarget).refine(hasPeriodTarget), ({ db, actor }, input) => shift.reflectExistingPreferences(db, actor, input)),
  "POST manager/fill-staffing-gaps": route(["manager"], z.object({ ...periodTarget, date }).refine(hasPeriodTarget), ({ db, actor }, input) => shift.fillStaffingGaps(db, actor, input)),
  "POST manager/copy-previous-week": route(["manager"], z.object({ ...periodTarget, date }).refine(hasPeriodTarget), ({ db, actor }, input) => shift.copyPreviousWeek(db, actor, input)),
  "POST manager/periods": route(
    ["manager"],
    z.object({ storeId: id, startDate: date, endDate: date, submitDeadline: datetime.nullish() }),
    ({ db, actor }, input) => shift.createPeriod(db, actor, input)
  ),
  "POST manager/period-deadline": route(["manager"], z.object({ periodId: id, submitDeadline: datetime.nullable() }), ({ db, actor }, input) => shift.setSubmitDeadline(db, actor, input)),
  // periodId(従来) または storeId+date(その日を含むシフト表。無ければ作成前の空のシフト表を返し、何も作らない)
  "GET manager/board": route(["manager"], null, ({ db, actor, query }) =>
    (query.get("periodId") && !query.get("storeId")) || !query.get("storeId")
      ? shift.getStoreBoard(db, actor, query.get("periodId") ?? "")
      : shift.getStoreBoardForDate(db, actor, { storeId: query.get("storeId") ?? "", date: query.get("date") ?? "", periodId: query.get("periodId") || undefined })
  ),
  "POST manager/assignments": route(
    ["manager"],
    z.object({
      periodId: id.optional(), storeId: id.optional(), employeeId: id, date, startTime: time, endTime: time, reason: text.optional(), position: z.string().trim().min(1).max(24).nullable().optional(),
      plannedBreakMinutes: z.number().int().min(0).max(1439).nullish(),
      plannedBreakStartTime: time.nullish(), slot: z.number().int().min(1).max(24).optional(), addSlot: z.boolean().optional(),
      draft: z.boolean().optional(), expectedDraft: z.boolean().optional(),
    }).refine((i) => !!i.periodId || !!i.storeId),
    ({ db, actor }, input) => shift.saveAssignment(db, actor, input)
  ),
  "POST manager/assignments/delete": route(["manager"], z.object({ periodId: id.optional(), storeId: id.optional(), employeeId: id, date, reason: text.optional(), slot: z.number().int().min(1).max(24).optional(), expectedDraft: z.boolean().optional() }).refine((i) => !!i.periodId || !!i.storeId), ({ db, actor }, input) => shift.deleteAssignment(db, actor, input)),
  "POST manager/apply-fixed": route(["manager"], z.object(periodTarget).refine(hasPeriodTarget), ({ db, actor }, input) => shift.applyFixedShifts(db, actor, input)),
  "POST manager/publish": route(["manager"], z.object(periodTarget).refine(hasPeriodTarget), ({ db, actor }, input) => shift.publishPeriod(db, actor, input)),
  "POST manager/confirm-drafts": route(["manager"], z.object({ ...periodTarget, expectedCount: z.number().int().min(1).max(5000).optional(), expectedRevision: z.string().regex(/^[0-9a-f]{32}$/).optional() }).refine(hasPeriodTarget), ({ db, actor }, input) => shift.confirmDrafts(db, actor, input)),
  "GET manager/changes": route(["manager"], null, ({ db, actor, query }) =>
    query.get("periodId") || !query.get("storeId")
      ? shift.listChangeLogs(db, actor, query.get("periodId") ?? "")
      : shift.listChangeLogs(db, actor, { storeId: query.get("storeId") ?? "", date: query.get("date") ?? "" })
  ),
  "GET manager/attendance": route(["manager"], null, (ctx) =>
    att.getAttendanceBoard(ctx.db, ctx.actor, { storeId: q(ctx, "storeId"), from: q(ctx, "from"), to: q(ctx, "to") })
  ),
  "POST manager/corrections/decide": route(
    ["manager"],
    z.object({ id, decision: z.enum(["approve", "reject"]), note: text.optional() }),
    ({ db, actor }, input) => att.decideCorrection(db, actor, input)
  ),
  "POST manager/punch-reviews/confirm": route(["manager"], z.object({ id, note: text.optional() }), ({ db, actor }, input) => att.confirmPunchReview(db, actor, input)),
  "POST manager/close": route(["manager"], z.object({ storeId: id, periodStart: date, periodEnd: date }), ({ db, actor }, input) => att.closeAttendance(db, actor, input)),

  // ---- 本人情報・振込口座・年末調整基礎情報(本人=自分の1件 / 給与担当=自法人。店長は給与担当のルートを呼べない) ----
  // 読取・更新は、端末保持から復旧したセッションでは step-up が必要(下の status はホームの「済/未」だけなので対象外)
  "GET employee/private-profile": stepUpIfRestored(sensitive(["employee", "manager", "payroll"], null, 60, ({ db, actor }) => profile.getMyProfile(db, actor))),
  // ホームの入力状況(項目ごとの済/未だけ。住所・連絡先・口座などの値は返さない)
  "GET employee/private-profile/status": sensitive(["employee", "manager", "payroll"], null, 60, ({ db, actor }) => profile.getMyProfileStatus(db, actor)),
  "POST employee/private-profile": stepUpIfRestored(sensitive(["employee", "manager", "payroll"], saveProfileInput, 20, ({ db, actor }, input) => profile.saveMyProfile(db, actor, input))),
  "GET payroll/private-profiles": payrollWorkspace(sensitive(["payroll"], null, 60, ({ db, actor }) => profile.listProfiles(db, actor))),
  "GET payroll/employee-pay-preview": payrollWorkspace(stepUpIfRestored(sensitive(["payroll"], null, 30, (ctx) =>
    pay.getPayrollPayPreview(ctx.db, ctx.actor, { employeeId: q(ctx, "employeeId"), month: q(ctx, "month") })
  ))),
  // 年末調整用CSV(口座情報なし)。対象の従業員IDは「選択」であり、法人IDではない(法人は常にActorで決まる)
  "POST payroll/private-profiles/export": payrollWorkspace(sensitive(["payroll"], z.strictObject({ employeeIds: z.array(id).min(1).max(profile.MAX_EXPORT) }), 10, async ({ db, actor }, input) => ({
    kind: "binary" as const,
    ...(await profile.exportProfiles(db, actor, { employeeIds: input.employeeIds, includeBank: false })),
  }))),
  // 完全な口座番号を含める専用操作。確認の合言葉(confirm)が無ければ実行しない。監査ログは別の操作名
  "POST payroll/private-profiles/export-with-bank": payrollWorkspace(stepUp(sensitive(
    ["payroll"],
    z.strictObject({ employeeIds: z.array(id).min(1).max(profile.MAX_EXPORT), confirm: z.literal("INCLUDE_FULL_BANK_ACCOUNT") }),
    5,
    async ({ db, actor }, input) => ({ kind: "binary" as const, ...(await profile.exportProfiles(db, actor, { employeeIds: input.employeeIds, includeBank: true })) })
  ))),

  // ---- 店舗の共用端末のQR表示(店長=担当店舗 / 給与担当=自法人の店舗)。開始は追加認証(step-up)つき。共用端末へは表示専用の資格だけを渡す ----
  "GET punch-display/sessions": route(["manager", "payroll"], null, ({ db, actor, query }) => display.listDisplays(db, actor, { storeId: query.get("storeId") ?? "" })),
  "POST punch-display/start": stepUp(limited(
    ["manager", "payroll"],
    z.strictObject({ storeId: id, hours: z.number().positive().max(12).optional() }),
    10,
    ({ db, actor }, input) => display.startDisplay(db, actor, input)
  )),
  "POST punch-display/stop": limited(["manager", "payroll"], z.strictObject({ id }), 30, ({ db, actor }, input) => display.stopDisplay(db, actor, input)),

  // ---- 従業員向けシフト公開範囲(店長=担当店舗 / 給与担当=自法人の全店舗)。法人はActorで決め、入力の法人IDは読まない ----
  "GET shift-visibility/stores": route(["manager", "payroll"], null, ({ db, actor }) => visibility.listShiftVisibility(db, actor)),
  "POST shift-visibility/stores": route(
    ["manager", "payroll"],
    z.object({ storeId: id, visibility: z.enum(["own_only", "counts_only", "team_names"]) }),
    ({ db, actor }, input) => visibility.setShiftVisibility(db, actor, input)
  ),
  // ---- 曜日・時間帯別の必要人数(店長=担当店舗 / 給与担当=自法人の全店舗)。法人はActorで決め、入力の法人IDは読まない ----
  "GET staffing/stores": route(["manager", "payroll"], null, ({ db, actor }) => staffing.listStaffingStores(db, actor)),
  "GET staffing/requirements": route(["manager", "payroll"], null, ({ db, actor, query }) => staffing.getStaffing(db, actor, { storeId: query.get("storeId") ?? "" })),
  "POST staffing/requirements": route(
    ["manager", "payroll"],
    // 各行の形式(曜日・時刻・人数)と重複はサービス側で行番号つきの理由を返す。法人IDなど余計なキーは読み捨てる
    z.object({ storeId: id, slots: z.array(z.unknown()).max(100) }),
    ({ db, actor }, input) => staffing.saveStaffing(db, actor, input)
  ),

  // ---- お知らせ(アプリ内通知・通知設定。全ロールとも本人の分だけ) ----
  "GET notifications": route(["employee", "manager", "payroll"], null, ({ db, actor, query }) =>
    notif.listMyNotifications(db, actor, { cursor: query.get("cursor") ?? undefined, limit: Number(query.get("limit") ?? 20), unreadOnly: query.get("unread") === "1" })
  ),
  "GET notifications/unread-count": route(["employee", "manager", "payroll"], null, ({ db, actor }) => notif.unreadCount(db, actor)),
  "POST notifications/read": route(
    ["employee", "manager", "payroll"],
    z.object({ ids: z.array(id).max(100).optional(), all: z.boolean().optional() }),
    ({ db, actor }, input) => notif.markRead(db, actor, input)
  ),
  "GET notifications/preferences": route(["employee", "manager", "payroll"], null, ({ db, actor }) => notif.getPreferences(db, actor)),
  "POST notifications/preferences": route(
    ["employee", "manager", "payroll"],
    z.object({ items: z.array(z.object({ type: z.string().max(40), emailEnabled: z.boolean() })).min(1).max(20) }),
    ({ db, actor }, input) => notif.savePreferences(db, actor, input)
  ),

  // ---- 本人のパスワード変更の案内(個人ページ)。送信先は本人の認証用連絡先(user_contacts)だけ。入力で宛先は指定できない(本文は空) ----
  "POST account/password-reset-request": stepUpIf2fa(limited(
    ["employee", "manager", "payroll"],
    z.strictObject({}),
    3,
    ({ db, actor }) => accounts.requestOwnPasswordReset(db, actor)
  )),

  // ---- 連絡先・認証用メールの登録(個人ページ)。アドレスは1回だけ入力し、確認リンクをそのアドレスにだけ送る。確定は確認ページ(/api/auth/recovery-email/confirm)の本人のPOSTだけ ----
  // 個人セッション(店長の「従業員としてログイン」)の許可リストには入れない。店長・給与担当は通常ログイン+step-up、従業員は2FA有効時にstep-up、全員が現在のパスワードを確認する
  "GET account/recovery-email": route(["employee", "manager", "payroll"], null, ({ db, actor }) => recovery.getRecoveryEmailStatus(db, actor)),
  "POST account/recovery-email/request": stepUpPrivileged(sensitive(
    ["employee", "manager", "payroll"],
    z.strictObject({ email: z.string().max(254), currentPassword: z.string().min(1, "現在のパスワードを入力してください").max(500) }),
    5,
    ({ db, actor }, input) => recovery.requestRecoveryEmail(db, actor, input)
  )),
  "POST account/recovery-email/cancel": limited(["employee", "manager", "payroll"], z.strictObject({}), 5, ({ db, actor }) => recovery.cancelRecoveryEmail(db, actor)),

  // ---- アカウント招待・パスワード再発行(給与担当=自法人 / 店長=担当店舗の従業員)。リンクは作成した応答に1度だけ含める ----
  "GET accounts/candidates": route(["payroll", "manager"], null, ({ db, actor }) => accounts.listCandidates(db, actor)),
  "GET accounts/invitations": route(["payroll", "manager"], null, ({ db, actor }) => accounts.listInvitations(db, actor)),
  "POST accounts/invitations": sensitive(
    ["payroll", "manager"],
    z.strictObject({ employeeId: id, role: z.enum(["employee", "manager"]), email: z.string().max(254).nullish() }),
    30,
    ({ db, actor }, input) => accounts.createInvitation(db, actor, input)
  ),
  "POST accounts/invitations/reissue": sensitive(["payroll", "manager"], z.strictObject({ id }), 30, ({ db, actor }, input) => accounts.reissueInvitation(db, actor, input)),
  "POST accounts/invitations/revoke": sensitive(["payroll", "manager"], z.strictObject({ id }), 30, ({ db, actor }, input) => accounts.revokeInvitation(db, actor, input)),
  "GET accounts/users": route(["payroll", "manager"], null, ({ db, actor }) => accounts.listAccounts(db, actor)),
  "POST accounts/password-resets": stepUp(sensitive(["payroll", "manager"], z.strictObject({ userId: id }), 30, ({ db, actor }, input) => accounts.issuePasswordReset(db, actor, input))),
  "POST accounts/password-resets/revoke": sensitive(["payroll", "manager"], z.strictObject({ userId: id }), 30, ({ db, actor }, input) => accounts.revokePasswordReset(db, actor, input)),

  // ---- 通知の配信履歴・再試行・状態(給与担当のみ) ----
  "GET notification-admin/overview": route(["payroll"], null, ({ db, actor }) => notif.notifyOverview(db, actor)),
  "GET notification-admin/deliveries": route(["payroll"], null, ({ db, actor, query }) =>
    notif.listDeliveries(db, actor, { cursor: query.get("cursor") ?? undefined, limit: Number(query.get("limit") ?? 20), status: query.get("status") ?? undefined, channel: query.get("channel") ?? undefined })
  ),
  "POST notification-admin/deliveries/retry": route(["payroll"], z.object({ id }), ({ db, actor }, input) => notif.retryDelivery(db, actor, input)),

  // ---- 給与担当 ----
  "GET payroll/setup": payrollWorkspace(route(["payroll"], null, ({ db, actor, query }) => pay.listDeductionSetup(db, actor, query.get("month") ?? ""))),
  "POST payroll/pay-term": payrollWorkspace(route(
    ["payroll"],
    z.object({
      employeeId: id, effectiveFrom: date, payType: z.enum(["hourly", "monthly"]), hourlyWage: z.number().int().nullish(),
      monthlyAmount: z.number().int().nullish(), commuteAllowance: z.number().int().optional(), fixedOvertimeAmount: z.number().int().optional(),
      holidayBasisCents: z.number().int().nullish(),
      previewPaymentMethod: z.enum(["transfer", "cash"]).nullish(),
    }),
    ({ db, actor }, input) => pay.setPayTerm(db, actor, input)
  )),
  "GET payroll/rules": payrollWorkspace(route(["payroll"], null, ({ db, actor, query }) => pay.getPayRules(db, actor, query.get("month") ?? ""))),
  "POST payroll/rules": payrollWorkspace(route(
    ["payroll"],
    z.object({ weekStartDay: z.number().int(), holidayRule: z.string().max(20), legalHolidayWeekday: z.number().int().nullish(), roundingMode: z.string().max(20), roundingScope: z.string().max(20) }),
    ({ db, actor }, input) => pay.setPayRule(db, actor, input)
  )),
  "POST payroll/holiday": payrollWorkspace(route(["payroll"], z.object({ date, kind: z.string().max(20) }), ({ db, actor }, input) => pay.setHoliday(db, actor, input))),
  "POST payroll/overtime-input": payrollWorkspace(route(
    ["payroll"],
    z.object({ employeeId: id, targetMonth: month, amount: z.number().int() }),
    ({ db, actor }, input) => pay.setOvertimeInput(db, actor, input)
  )),
  "POST payroll/deduction": payrollWorkspace(route(
    ["payroll"],
    z.object({ employeeId: id, targetMonth: month, kind: z.string().max(20), state: z.string().max(20), amount: z.number().int().optional(), label: z.string().max(30).optional() }),
    ({ db, actor }, input) => pay.setDeduction(db, actor, input)
  )),
  // 条件・控除のCSV一括登録。preview は書き込まない。commit はサーバーで再検証し、preview 後にデータが変わっていれば登録しない
  "POST payroll/import/preview": payrollWorkspace(sensitive(
    ["payroll"],
    z.strictObject({ targetMonth: month, csv: z.string().max(MAX_PAYROLL_CSV_CHARS, "CSVが大きすぎます") }),
    20,
    ({ db, actor }, input) => payImport.previewPayrollImport(db, actor, input)
  )),
  "POST payroll/import/commit": payrollWorkspace(sensitive(
    ["payroll"],
    z.strictObject({ targetMonth: month, csv: z.string().max(MAX_PAYROLL_CSV_CHARS, "CSVが大きすぎます"), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
    10,
    ({ db, actor }, input) => payImport.commitPayrollImport(db, actor, input)
  )),
  "GET payroll/runs": payrollWorkspace(route(["payroll"], null, ({ db, actor, query }) => pay.listRuns(db, actor, query.get("month") ?? ""))),
  "GET payroll/run": payrollWorkspace(route(["payroll"], null, ({ db, actor, query }) => pay.getRun(db, actor, query.get("id") ?? ""))),
  "POST payroll/compute": payrollWorkspace(route(["payroll"], z.object({ targetMonth: month, payDate: date }), ({ db, actor }, input) => pay.computeDraft(db, actor, input))),
  "POST payroll/finalize": payrollWorkspace(stepUp(route(["payroll"], z.object({ runId: id }), ({ db, actor }, input) => pay.finalizeRun(db, actor, input)))),
  // 振込一覧: 確定時の暗号化スナップショットを復号する経路(画面は口座番号をマスク / CSVは完全な口座番号)。給与担当のみ・レート制限つき
  "GET payroll/transfer-list": payrollWorkspace(sensitive(["payroll"], null, 60, ({ db, actor, query }) => out.transferList(db, actor, query.get("id") ?? ""))),
  "GET payroll/transfer-csv": payrollWorkspace(stepUp(sensitive(["payroll"], null, 10, async ({ db, actor, query }) => ({ kind: "binary" as const, ...(await out.transferCsv(db, actor, query.get("id") ?? "")) })))),
  "GET payroll/payslip-zip": payrollWorkspace(route(["payroll"], null, async ({ db, actor, query }) => ({ kind: "binary" as const, ...(await out.payslipZip(db, actor, query.get("id") ?? "")) }))),
  "GET payroll/payslip-pdf": payrollWorkspace(route(["payroll"], null, async ({ db, actor, query }) => ({ kind: "binary" as const, ...(await out.payslipPdfByLine(db, actor, query.get("id") ?? "")) }))),
};

export async function dispatch(
  db: Db,
  actor: Actor,
  method: string,
  path: string,
  query: URLSearchParams,
  rawBody: unknown
): Promise<ApiResult> {
  const r = ROUTES[`${method} ${path}`];
  if (!r) throw new HttpError(404, "見つかりません");
  if (!(r.payrollGrant && hasPayrollAccess(actor))) requireRole(actor, ...r.roles);
  if (r.limit) checkRateLimit(actor.userId, `${method} ${path}`, r.limit);
  let input: unknown = undefined;
  if (r.schema) {
    const parsed = r.schema.safeParse(rawBody);
    if (!parsed.success) {
      // 個人情報APIは、入力値を含まない案内文(自作の検証文言)だけを返す。未知のキー(マイナンバー等)は名前も返さない
      const issue = parsed.error.issues[0];
      const known = r.detailedErrors && issue && /[ぁ-んァ-ヶ一-龠]/.test(issue.message) ? issue.message : undefined;
      if (r.detailedErrors && issue?.code === "unrecognized_keys") throw new HttpError(400, "受け付けられない項目が含まれています");
      throw new HttpError(400, known ?? "入力内容が正しくありません");
    }
    input = parsed.data;
  }
  // リクエスト全体を、Actor(DBから引いた本人の法人)の検証済みコンテキストの1トランザクションで実行する。URL・bodyの法人IDは使わない
  const result = await withTenant(db, actor, (tx) => r.handler({ db: tx, actor, query, body: rawBody }, input as never));
  if (result && typeof result === "object" && (result as { kind?: string }).kind === "binary") return result as ApiResult;
  return { kind: "json", data: result };
}
