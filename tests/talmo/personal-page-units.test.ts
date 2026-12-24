/**
 * 個人ページの回帰試験(DB不要): 希望提出の表示ブロック(1か月/半月/1週間)・当月の勤務集計・個人情報の完了判定と電話番号の互換・
 * 本人宛て再設定の入口(APIの形)・画面コードの方針。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import {
  adjacentAnchor, blockCells, blockOf, blockTitle, buildSubmit, dayStatus, initialAnchor, inPeriod, savedMap, splitEditCount, weekHeader, type PrefEntry,
} from "@/lib/talmo/preferenceDraft";
import { computeMonthSummary } from "@/lib/talmo/services/attendance";
import { COMPLETE_ALL, EMPTY_PROFILE, completenessOf, isComplete, missingLabels, saveProfileInput } from "@/lib/talmo/privateProfile";
import { ROUTES, requiresStepUp, requiresStepUpWhen2fa } from "@/lib/talmo/api";

const read = (f: string) => fs.readFileSync(f, "utf8");
const work = (startTime: string, endTime: string): PrefEntry => ({ kind: "work", startTime, endTime });

describe("希望提出: 1か月 / 半月 / 1週間の表示ブロック(日本時間の暦日)", () => {
  it("1か月は1日〜月末(うるう年も)。半月は1〜15日と16日〜月末。1週間は月曜〜日曜", () => {
    expect(blockOf("month", "2026-12-19")).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect(blockOf("month", "2028-02-10")).toEqual({ start: "2028-02-01", end: "2028-02-29" });
    expect(blockOf("half", "2026-12-15")).toEqual({ start: "2026-12-01", end: "2026-12-15" });
    expect(blockOf("half", "2026-12-16")).toEqual({ start: "2026-12-16", end: "2026-12-31" });
    expect(blockOf("half", "2026-02-20")).toEqual({ start: "2026-02-16", end: "2026-02-28" });
    expect(blockOf("week", "2026-12-19")).toEqual({ start: "2026-12-14", end: "2026-12-20" }); // 土曜 → 月〜日
    expect(blockOf("week", "2026-12-20")).toEqual({ start: "2026-12-14", end: "2026-12-20" }); // 日曜は週の最後
    expect(blockOf("week", "2026-12-14")).toEqual({ start: "2026-12-14", end: "2026-12-20" }); // 月曜は週の最初
  });

  it("選んだ日を含むブロックになる。1週間は月・年を跨げる", () => {
    expect(blockOf("week", "2026-12-31")).toEqual({ start: "2026-12-28", end: "2027-01-03" });
    expect(blockOf("week", "2027-01-01")).toEqual({ start: "2026-12-28", end: "2027-01-03" });
    expect(blockTitle("week", blockOf("week", "2027-01-01"))).toBe("2026/12/28〜2027/1/3");
    expect(blockTitle("week", blockOf("week", "2026-12-19"))).toBe("2026年 12/14〜12/20");
    expect(blockTitle("half", blockOf("half", "2026-12-20"))).toBe("2026年12月 16〜31日");
    expect(blockTitle("month", blockOf("month", "2026-12-20"))).toBe("2026年12月");
  });

  it("前後の切替で隣のブロックへ移る(月・年を跨ぐ)", () => {
    const wk = blockOf("week", "2026-12-28");
    expect(blockOf("week", adjacentAnchor(wk, 1))).toEqual({ start: "2027-01-04", end: "2027-01-10" });
    expect(blockOf("week", adjacentAnchor(wk, -1))).toEqual({ start: "2026-12-21", end: "2026-12-27" });
    const h = blockOf("half", "2026-12-20");
    expect(blockOf("half", adjacentAnchor(h, 1))).toEqual({ start: "2027-01-01", end: "2027-01-15" });
    expect(blockOf("half", adjacentAnchor(blockOf("half", "2026-12-10"), -1))).toEqual({ start: "2026-11-16", end: "2026-11-30" });
    expect(blockOf("month", adjacentAnchor(blockOf("month", "2026-12-20"), 1))).toEqual({ start: "2027-01-01", end: "2027-01-31" });
  });

  it("日付の並び: 月・半月は日曜始まりの位置に合わせて先頭に空き、1週間は月曜始まりで7日ちょうど", () => {
    const half = blockCells("half", blockOf("half", "2026-12-16")); // 12/16 は水曜
    expect(half.slice(0, 4)).toEqual([null, null, null, "2026-12-16"]);
    expect(half.filter(Boolean)).toHaveLength(16);
    const week = blockCells("week", blockOf("week", "2026-12-19"));
    expect(week).toHaveLength(7);
    expect(week[0]).toBe("2026-12-14");
    expect(weekHeader("week")[0]).toBe("月");
    expect(weekHeader("week")[6]).toBe("日");
    expect(weekHeader("month")[0]).toBe("日");
  });

  it("受付期間の外の日は編集不可(inPeriod)。最初に見せる日は今日(期間内)/期間の最初/最後", () => {
    expect(inPeriod("2026-12-15", "2026-12-16", "2027-01-15")).toBe(false);
    expect(inPeriod("2027-01-16", "2026-12-16", "2027-01-15")).toBe(false);
    expect(initialAnchor("2026-12-16", "2027-01-15", "2027-01-03")).toBe("2027-01-03");
    expect(initialAnchor("2026-12-16", "2027-01-15", "2026-12-01")).toBe("2026-12-16");
    expect(initialAnchor("2026-12-16", "2027-01-15", "2027-03-01")).toBe("2027-01-15");
  });

  it("編集は表示と無関係に持つ: 表示を変えても状態は同じで、提出は表示外の編集も含めた合計。期間外は提出されない", () => {
    const saved = savedMap([{ date: "2026-12-17", kind: "off", startTime: null, endTime: null }]);
    const edits: Record<string, PrefEntry> = { "2026-12-18": work("10:00", "18:00"), "2026-12-30": work("09:00", "17:00"), "2027-01-20": work("09:00", "17:00") };
    // どの表示でも、日ごとの状態は変わらない
    expect(dayStatus(saved, edits, "2026-12-17")).toBe("submitted");
    expect(dayStatus(saved, edits, "2026-12-18")).toBe("editing");
    // 週(12/14〜12/20)を見ているとき、表示内は1日・表示外は2日(期間外の1/20も未提出の編集として数えるが、提出対象にはならない)
    expect(splitEditCount(edits, blockOf("week", "2026-12-19"))).toEqual({ inside: 1, outside: 2 });
    expect(splitEditCount(edits, blockOf("month", "2026-12-19"))).toEqual({ inside: 2, outside: 1 });
    const { items } = buildSubmit(saved, edits, "2026-12-16", "2027-01-15");
    expect(items.map((i) => i.date)).toEqual(["2026-12-18", "2026-12-30"]); // 表示ブロックに依らず、期間内の編集すべて。期間外(1/20)は除く
  });

  it("画面は日付ベースのAPI(employee/preference-calendar・employee/preferences)と ?tab=prefs を使い、表示切替の部品を持つ", () => {
    const src = read("src/app/(talmo)/talmo/employee/preference-panel.tsx");
    expect(src).toContain("employee/preference-calendar");
    expect(src).toContain('"employee/preferences"');
    for (const id of ["pref-view-switch", "pref-view-${m}", "pref-unsubmitted-total"]) expect(src, id).toContain(id);
    expect(read("src/app/(talmo)/talmo/employee/employee-app.tsx")).toContain('"prefs"');
    expect(src).not.toMatch(/localStorage|sessionStorage/);
  });
});

describe("当月の勤務集計(実働時間・勤務日数)", () => {
  const at = (day: string, hm: string) => new Date(`${day}T${hm}:00+09:00`);
  const ev = (storeId: string, workDate: string, type: string, hm: string, day = workDate) => ({ storeId, workDate, type, occurredAt: at(day, hm) });
  const base = { records: [], events: [], corrections: [], pendingReviews: [] };

  it("締め済みは休憩を除いた実働。同じ日に2店舗で働いても勤務日数は1日(時間は合算)", () => {
    const r = computeMonthSummary({
      ...base,
      records: [
        { storeId: "s1", workDate: "2026-12-01", startAt: at("2026-12-01", "09:00"), endAt: at("2026-12-01", "13:00"), breakMinutes: 0, breaksJson: null },
        { storeId: "s2", workDate: "2026-12-01", startAt: at("2026-12-01", "15:00"), endAt: at("2026-12-01", "18:00"), breakMinutes: 0, breaksJson: null },
        { storeId: "s1", workDate: "2026-12-02", startAt: at("2026-12-02", "10:00"), endAt: at("2026-12-02", "19:00"), breakMinutes: 60, breaksJson: null },
      ],
    });
    expect(r.confirmedMinutes).toBe(4 * 60 + 3 * 60 + 8 * 60);
    expect(r.workDays).toBe(2);
    expect(r.provisionalMinutes).toBe(0);
  });

  it("未締めは、退勤まで済んだ勤務だけを暫定として足す。休憩の分は引く。同じ店舗・日が締め済みなら二重に数えない", () => {
    const r = computeMonthSummary({
      ...base,
      records: [{ storeId: "s1", workDate: "2026-12-01", startAt: at("2026-12-01", "09:00"), endAt: at("2026-12-01", "17:00"), breakMinutes: 0, breaksJson: null }],
      events: [
        ev("s1", "2026-12-01", "clock_in", "09:00"), ev("s1", "2026-12-01", "clock_out", "17:00"), // 締め済みと同じ日(重複しない)
        ev("s1", "2026-12-03", "clock_in", "10:00"), ev("s1", "2026-12-03", "break_start", "13:00"), ev("s1", "2026-12-03", "break_end", "14:00"), ev("s1", "2026-12-03", "clock_out", "19:00"),
      ],
    });
    expect(r.confirmedMinutes).toBe(8 * 60);
    expect(r.provisionalMinutes).toBe(8 * 60); // 9時間 − 休憩1時間
    expect(r.totalMinutes).toBe(16 * 60);
    expect(r.workDays).toBe(2);
    expect(r.provisionalDays).toBe(1);
  });

  it("未退勤・休憩が開いたまま・未承認の修正申請や打刻確認がある日は含めない。シフト予定だけの日は数えない", () => {
    const r = computeMonthSummary({
      ...base,
      events: [
        ev("s1", "2026-12-04", "clock_in", "10:00"), // 未退勤
        ev("s1", "2026-12-05", "clock_in", "10:00"), ev("s1", "2026-12-05", "break_start", "12:00"), ev("s1", "2026-12-05", "clock_out", "18:00"), // 休憩が閉じていない
        ev("s1", "2026-12-06", "clock_in", "10:00"), ev("s1", "2026-12-06", "clock_out", "18:00"), // 未承認の修正申請あり
        ev("s1", "2026-12-07", "clock_in", "10:00"), ev("s1", "2026-12-07", "clock_out", "18:00"), // 打刻確認待ち
      ],
      corrections: [{ storeId: "s1", workDate: "2026-12-06", status: "pending", proposedClockIn: null, proposedClockOut: null, proposedBreakMinutes: 30, createdAt: new Date() }],
      pendingReviews: [{ storeId: "s1", workDate: "2026-12-07" }],
    });
    expect(r.totalMinutes).toBe(0);
    expect(r.workDays).toBe(0);
    expect(r.excludedDays).toBe(4);
  });

  it("承認済みの修正申請は、締めと同じ規則で暫定値に反映する(日またぎは出勤日に計上)", () => {
    const r = computeMonthSummary({
      ...base,
      events: [ev("s1", "2026-12-08", "clock_in", "22:00"), ev("s1", "2026-12-08", "clock_out", "23:00")],
      corrections: [{ storeId: "s1", workDate: "2026-12-08", status: "approved", proposedClockIn: null, proposedClockOut: at("2026-12-09", "02:00"), proposedBreakMinutes: 30, createdAt: new Date() }],
    });
    expect(r.provisionalMinutes).toBe(4 * 60 - 30);
    expect(r.workDays).toBe(1);
  });

  it("打刻が無く承認済みの修正申請だけで勤務が成立する日は暫定に入れる。締め済みの同じ店舗・日は二重に数えない", () => {
    const r = computeMonthSummary({
      ...base,
      records: [{ storeId: "s1", workDate: "2026-12-11", startAt: at("2026-12-11", "09:00"), endAt: at("2026-12-11", "12:00"), breakMinutes: 0, breaksJson: null }],
      corrections: [
        { storeId: "s1", workDate: "2026-12-10", status: "approved", proposedClockIn: at("2026-12-10", "09:00"), proposedClockOut: at("2026-12-10", "18:00"), proposedBreakMinutes: 60, createdAt: new Date() },
        { storeId: "s1", workDate: "2026-12-11", status: "approved", proposedClockIn: at("2026-12-11", "09:00"), proposedClockOut: at("2026-12-11", "20:00"), proposedBreakMinutes: 0, createdAt: new Date() }, // 締め優先
      ],
    });
    expect(r.confirmedMinutes).toBe(3 * 60);
    expect(r.provisionalMinutes).toBe(8 * 60);
    expect(r.provisionalDays).toBe(1);
    expect(r.workDays).toBe(2);
    expect(r.excludedDays).toBe(0);
  });

  it("確認待ちの修正申請・打刻確認だけの日は暫定に入れず除外に数える。却下だけの日は何も足さず数えない", () => {
    const r = computeMonthSummary({
      ...base,
      corrections: [
        { storeId: "s1", workDate: "2026-12-12", status: "pending", proposedClockIn: at("2026-12-12", "09:00"), proposedClockOut: at("2026-12-12", "18:00"), proposedBreakMinutes: 60, createdAt: new Date() },
        { storeId: "s1", workDate: "2026-12-13", status: "rejected", proposedClockIn: at("2026-12-13", "09:00"), proposedClockOut: at("2026-12-13", "18:00"), proposedBreakMinutes: 60, createdAt: new Date() },
      ],
      pendingReviews: [{ storeId: "s1", workDate: "2026-12-14" }],
    });
    expect(r.totalMinutes).toBe(0);
    expect(r.workDays).toBe(0);
    expect(r.excludedDays).toBe(2); // 12/12 と 12/14。12/13(却下のみ)は数えない
  });
});

describe("個人情報: 電話番号の廃止と完了判定の互換", () => {
  it("必須は 本人情報・最寄駅・振込口座(住所は任意)。電話・メールが空でも完了。旧データ(bit 8 あり/なし)も同じ判定", () => {
    expect(COMPLETE_ALL).toBe(1 | 4 | 16);
    expect(isComplete(31)).toBe(true); // 旧: 電話・メールまで入力済み
    expect(isComplete(23)).toBe(true); // 旧データで連絡先なし = いまは完了
    expect(isComplete(15)).toBe(false); // 口座なし
    expect(isComplete(1 | 4 | 16)).toBe(true); // 住所なしでも完了
    expect(missingLabels(23)).toEqual([]);
    expect(missingLabels(7)).toEqual(["振込口座"]);
    const full = { ...EMPTY_PROFILE, name: "a", nameKana: "ア", birthDate: "1990-01-01", postalCode: "1000001", prefecture: "東京都", city: "千代田区", street: "1-1", stationName: "東京", bankCode: "0001", bankName: "b", branchCode: "001", branchName: "c", accountType: "ordinary" as const, accountNumber: "1234567", accountHolderKana: "ア" };
    expect(isComplete(completenessOf(full))).toBe(true); // 電話もメールも空
  });

  it("保存の入力は phone を省略できる(旧クライアント・旧データの互換)。送られたときは従来どおり検証する", () => {
    const base = { ...EMPTY_PROFILE, expectedVersion: 0 } as Record<string, unknown>;
    delete base.phone;
    expect(saveProfileInput.safeParse(base).success).toBe(true);
    expect(saveProfileInput.safeParse({ ...base, phone: "03-1234-5678" }).success).toBe(true);
    expect(saveProfileInput.safeParse({ ...base, phone: "123" }).success).toBe(false);
  });

  it("画面に電話番号の入力欄はなく、※と任意・認証メールとの違いを示す", () => {
    const src = read("src/app/(talmo)/talmo/employee/private-profile-panel.tsx");
    expect(src).not.toContain("pp-phone");
    expect(src).not.toContain('text("phone")');
    expect(src).not.toMatch(/phone\s*:\s*""/); // 初期値・送信内容にも含めない(保存済みの電話番号を消さない)
    expect(src).toContain("pp-required-legend");
    expect(src).toContain("認証用のメール");
    expect(src).toMatch(/label="氏名\(漢字\)※"/);
    expect(src).toMatch(/label="建物名・部屋番号\(任意\)"/);
  });
});

describe("本人宛てのパスワード再設定の入口", () => {
  it("API: 本文は空だけ(宛先・ログインID・ユーザーIDを受け取らない)。役割は本人用。2FA有効時だけ step-up", () => {
    const r = ROUTES["POST account/password-reset-request"];
    expect(r).toBeDefined();
    expect(r.roles.sort()).toEqual(["employee", "manager", "payroll"]);
    expect(r.schema!.safeParse({}).success).toBe(true);
    for (const extra of [{ email: "x@example.com" }, { loginId: "emp-a1" }, { userId: "u1" }, { to: "x@example.com" }]) {
      expect(r.schema!.safeParse(extra).success, JSON.stringify(extra)).toBe(false);
    }
    expect(requiresStepUpWhen2fa("POST", "account/password-reset-request")).toBe(true);
    expect(requiresStepUp("POST", "account/password-reset-request", false)).toBe(false); // 2FA未設定の従業員を止めない
    expect(requiresStepUp("POST", "account/password-reset-request", true)).toBe(false);
    expect(r.limit).toBeLessThanOrEqual(5);
  });

  it("時給は機微: 現在の時給は復旧セッションで step-up、勤務の集計は通常。ホームは時給を自動で取得しても追加確認を開かない", () => {
    expect(requiresStepUp("GET", "employee/current-wage", true)).toBe(true);
    expect(requiresStepUp("GET", "employee/current-wage", false)).toBe(false);
    expect(requiresStepUp("GET", "employee/month-summary", true)).toBe(false);
    const home = read("src/app/(talmo)/talmo/employee/employee-home.tsx");
    expect(home).toContain('fetch("/api/talmo/employee/current-wage")'); // api()(確認ダイアログを開く)ではなく通常のfetchで試す
    expect(home).toContain("home-wage-reveal");
    expect(home).not.toMatch(/localStorage|sessionStorage|console\./);
  });

  it("名称と導線: 個人ページ。セキュリティ設定の左上TALMOはその役割のホームへ。devIndicators は無効", async () => {
    expect(read("src/app/(talmo)/talmo/employee/page.tsx")).toContain("個人ページ");
    expect(read("src/app/(talmo)/talmo/talmo-header.tsx")).toContain('label: "個人ページ"');
    expect(read("src/app/(talmo)/talmo/talmo-header.tsx")).not.toContain("従業員メニュー");
    const page = read("src/app/account/two-factor/page.tsx");
    expect(page).toContain("homePathFor(v.session.role)");
    expect(page).toContain("account-home-link");
    const { homePathFor } = await import("@/lib/talmo/home");
    expect([homePathFor("employee"), homePathFor("manager"), homePathFor("payroll"), homePathFor("admin")]).toEqual(["/talmo/employee", "/talmo/manager", "/talmo/payroll", "/dashboard"]);
    const nextConfig = (await import("../../next.config")).default;
    expect(nextConfig.devIndicators).toBe(false);
    expect(nextConfig.headers).toBeTypeOf("function");
  });
});
