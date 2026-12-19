/**
 * 希望提出(スマホの月カレンダー → 日付 → 時刻 → まとめて提出)の計算の機能回帰試験。DB不要。
 * 前半/後半・月跨ぎ・日またぎ・締切・期間切替で編集中を失わないこと・通信失敗後の再提出を確認する。
 */
import { describe, it, expect } from "vitest";
import { submissionState } from "@/lib/talmo/submissionWindow";
import fs from "node:fs";
import path from "node:path";
import {
  buildSubmit, clearSubmitted, crossesMidnight, dayStatus, effectiveEntry, entryLabel, initialMonth, inPeriod, isDeadlinePassed, monthCells,
  monthsOfPeriod, pruneEdits, savedMap, validateEntry, type PrefEntry,
} from "@/lib/talmo/preferenceDraft";

const work = (startTime: string, endTime: string): PrefEntry => ({ kind: "work", startTime, endTime });
const off: PrefEntry = { kind: "off", startTime: "10:00", endTime: "18:00" };

describe("期間とカレンダー", () => {
  it("前半(1〜15日)・後半(16日〜末日)は同じ月の1画面。月跨ぎは月を前後に切り替える", () => {
    expect(monthsOfPeriod("2026-12-01", "2026-12-15")).toEqual(["2026-12"]);
    expect(monthsOfPeriod("2026-12-16", "2026-12-31")).toEqual(["2026-12"]);
    expect(monthsOfPeriod("2026-12-16", "2027-01-15")).toEqual(["2026-12", "2027-01"]);
    expect(monthsOfPeriod("2026-11-20", "2027-01-10")).toEqual(["2026-11", "2026-12", "2027-01"]);
    expect(monthsOfPeriod("2026-12-31", "2026-12-01")).toEqual([]); // 逆順は空
    expect(monthsOfPeriod("bad", "2026-12-01")).toEqual([]);
  });

  it("月のカレンダーは日曜始まりで、月初の前だけ空き。期間の内外を判定できる", () => {
    const cells = monthCells("2026-12"); // 2026-12-01 は火曜
    expect(cells.slice(0, 3)).toEqual([null, null, "2026-12-01"]);
    expect(cells.filter(Boolean)).toHaveLength(31);
    expect(monthCells("2028-02").filter(Boolean)).toHaveLength(29); // うるう年
    expect(inPeriod("2026-12-16", "2026-12-16", "2027-01-15")).toBe(true);
    expect(inPeriod("2026-12-15", "2026-12-16", "2027-01-15")).toBe(false);
    expect(inPeriod("2027-01-16", "2026-12-16", "2027-01-15")).toBe(false);
  });

  it("最初に見せる月: 今日が期間内なら今日の月、前なら最初の月、過ぎていれば最後の月", () => {
    expect(initialMonth("2026-12-16", "2027-01-15", "2027-01-03")).toBe("2027-01");
    expect(initialMonth("2026-12-16", "2027-01-15", "2026-12-01")).toBe("2026-12");
    expect(initialMonth("2026-12-16", "2027-01-15", "2027-03-01")).toBe("2027-01");
  });
});

describe("状態(提出済み・編集中・未入力)と提出内容", () => {
  const saved = savedMap([
    { date: "2026-12-20", kind: "work", startTime: "10:00", endTime: "18:00" },
    { date: "2026-12-21", kind: "off", startTime: null, endTime: null },
    { date: "2026-12-22", kind: "unknown", startTime: null, endTime: null }, // 未知の種類は無視
  ]);

  it("保存済み=提出済み、保存済みと違う編集=編集中、どちらもなし=未入力。同じ値へ戻せば編集中でなくなる", () => {
    expect(Object.keys(saved)).toEqual(["2026-12-20", "2026-12-21"]);
    expect(dayStatus(saved, {}, "2026-12-20")).toBe("submitted");
    expect(dayStatus(saved, {}, "2026-12-23")).toBe("empty");
    expect(dayStatus(saved, { "2026-12-20": work("11:00", "18:00") }, "2026-12-20")).toBe("editing");
    expect(dayStatus(saved, { "2026-12-23": off }, "2026-12-23")).toBe("editing");
    expect(dayStatus(saved, { "2026-12-20": work("10:00", "18:00") }, "2026-12-20")).toBe("submitted");
    // 休み希望は時刻の違いを見ない
    expect(dayStatus(saved, { "2026-12-21": { kind: "off", startTime: "09:00", endTime: "10:00" } }, "2026-12-21")).toBe("submitted");
    expect(pruneEdits(saved, { "2026-12-20": work("10:00", "18:00"), "2026-12-23": off })).toEqual({ "2026-12-23": off });
    expect(effectiveEntry(saved, { "2026-12-20": work("09:00", "17:00") }, "2026-12-20")).toEqual(work("09:00", "17:00"));
    expect(effectiveEntry(saved, {}, "2026-12-20")).toEqual(work("10:00", "18:00"));
  });

  it("提出するのは保存済みと違う日だけ(日付順)。勤務希望は時刻つき、休み希望は種類だけ。期間外は送らない", () => {
    const edits = { "2026-12-24": off, "2026-12-20": work("09:00", "17:00"), "2026-12-21": { kind: "off", startTime: "08:00", endTime: "09:00" } as PrefEntry, "2027-02-01": off };
    const r = buildSubmit(saved, edits, "2026-12-16", "2027-01-15");
    expect(r.invalid).toBeNull();
    expect(r.items).toEqual([
      { date: "2026-12-20", kind: "work", startTime: "09:00", endTime: "17:00" },
      { date: "2026-12-24", kind: "off" },
    ]);
  });

  it("休み希望を維持できる: 休みの日を勤務に変える・勤務の日を休みに変える・休みのまま提出できる", () => {
    expect(buildSubmit({}, { "2026-12-20": off }, "2026-12-16", "2026-12-31").items).toEqual([{ date: "2026-12-20", kind: "off" }]);
    expect(buildSubmit(saved, { "2026-12-21": work("12:00", "20:00") }, "2026-12-16", "2026-12-31").items).toEqual([{ date: "2026-12-21", kind: "work", startTime: "12:00", endTime: "20:00" }]);
    expect(buildSubmit(saved, { "2026-12-20": off }, "2026-12-16", "2026-12-31").items).toEqual([{ date: "2026-12-20", kind: "off" }]);
  });

  it("入力の誤り: 時刻が空・同じ時刻は提出に含めず、最初の誤りを知らせる。日またぎ(終了が開始より前)は有効", () => {
    expect(validateEntry(work("", "18:00"))).toMatch(/時刻/);
    expect(validateEntry(work("10:00", "10:00"))).toMatch(/同じ/);
    expect(validateEntry(work("25:00", "10:00"))).not.toBeNull();
    expect(validateEntry(work("22:00", "02:00"))).toBeNull();
    expect(validateEntry(off)).toBeNull();
    const r = buildSubmit({}, { "2026-12-18": work("10:00", "10:00"), "2026-12-19": work("22:00", "02:00") }, "2026-12-16", "2026-12-31");
    expect(r.invalid).toEqual({ date: "2026-12-18", message: expect.stringContaining("同じ") });
    expect(r.items).toEqual([{ date: "2026-12-19", kind: "work", startTime: "22:00", endTime: "02:00" }]);
  });

  it("日またぎの表示: 終了が開始より前なら「翌」を付ける", () => {
    expect(crossesMidnight(work("22:00", "02:00"))).toBe(true);
    expect(crossesMidnight(work("10:00", "18:00"))).toBe(false);
    expect(crossesMidnight(off)).toBe(false);
    expect(entryLabel(work("22:00", "02:00"))).toBe("勤務希望 22:00〜翌2:00");
    expect(entryLabel(work("10:00", "18:00"))).toBe("勤務希望 10:00〜18:00");
    expect(entryLabel(off)).toBe("休み希望");
    expect(entryLabel(undefined)).toBe("未入力");
  });
});

describe("期間切替・通信失敗・再提出で編集中を失わない", () => {
  it("編集は期間ごとに分かれて持つため、期間Aの編集は期間Bの提出内容に混ざらない", () => {
    const editsByPeriod = { A: { "2026-12-20": off }, B: { "2027-01-05": work("10:00", "18:00") } };
    expect(buildSubmit({}, editsByPeriod.A, "2026-12-16", "2027-01-15").items).toHaveLength(1);
    // B(別の店舗の期間)に A の日付が混ざっても、B の期間外の日は送られない
    expect(buildSubmit({}, { ...editsByPeriod.B, "2026-12-20": off }, "2027-01-01", "2027-01-15").items).toEqual([{ date: "2027-01-05", kind: "work", startTime: "10:00", endTime: "18:00" }]);
  });

  it("通信失敗(提出が通らなかった)なら編集は一切消えず、そのまま再提出できる。成功時は送った内容のままの編集だけが消える", () => {
    const edits = { "2026-12-20": work("09:00", "17:00"), "2026-12-24": off };
    const first = buildSubmit({}, edits, "2026-12-16", "2026-12-31");
    // 失敗: 何も消さない(clearSubmitted を呼ばない) → 再提出の内容は同じ
    expect(buildSubmit({}, edits, "2026-12-16", "2026-12-31").items).toEqual(first.items);
    // 成功: 送信中に20日を別の値へ変えていたら、その編集は残る
    const during = { ...edits, "2026-12-20": work("11:00", "19:00") };
    expect(clearSubmitted(during, first.items)).toEqual({ "2026-12-20": work("11:00", "19:00") });
    expect(clearSubmitted(edits, first.items)).toEqual({});
  });
});

describe("締切", () => {
  it("締切を過ぎたかを時刻で判定する(締切なし・不正な値は過ぎていない)", () => {
    const now = Date.parse("2026-12-20T00:00:00Z");
    expect(isDeadlinePassed("2026-12-19T23:59:59Z", now)).toBe(true);
    expect(isDeadlinePassed("2026-12-20T00:00:01Z", now)).toBe(false);
    expect(isDeadlinePassed(null, now)).toBe(false);
    expect(isDeadlinePassed("not-a-date", now)).toBe(false);
  });
});

describe("画面の契約(静的)", () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
  const panel = read("src/app/(talmo)/talmo/employee/preference-panel.tsx");

  it("既存の入口と契約を保つ: pref-period・日付別の入力のラベル・「提出する」・API(employee/preferences と periodId/items)・?tab=prefs", () => {
    expect(panel).toContain('id="pref-period"');
    expect(panel).toContain("の希望`");
    expect(panel).toContain("の開始時刻`");
    expect(panel).toContain("の終了時刻`");
    expect(panel).toContain('"提出する"');
    expect(panel).toContain('"employee/preferences"');
    expect(panel).toContain("{ periodId: periodKey, items }");
    expect(read("src/app/(talmo)/talmo/employee/employee-app.tsx")).toContain('import { PreferencePanel } from "./preference-panel"');
    expect(read("src/lib/notify/messages.ts")).toContain("/talmo/employee?tab=prefs");
  });

  it("状態は文字で示す(提出済み・編集中・未入力)。シフト追加・給与・前払いを連想させる文言を使わない", () => {
    for (const t of ["提出済み", "編集中", "未入力"]) expect(panel + read("src/lib/talmo/preferenceDraft.ts")).toContain(t);
    expect(panel).not.toMatch(/シフト追加|給与編集|前払い|前借/);
  });

  it("外部サービスのURLや旧ホストを、端末保持・希望提出のソースに書かない(URLは TALMO_PUBLIC_BASE_URL と相対リンクだけ)", () => {
    const files = [
      "src/app/(talmo)/talmo/employee/preference-panel.tsx", "src/lib/talmo/preferenceDraft.ts", "src/lib/auth/trustedDevice.ts", "src/lib/auth/trustedDeviceDb.ts",
      "src/lib/auth/safeNext.ts", "src/app/api/auth/device/restore/route.ts", "src/app/api/auth/logout/route.ts", "src/app/login/login-form.tsx", "src/app/login/page.tsx",
      "src/app/login/two-factor/verify-form.tsx", "prisma/migrations/20261217001000_trusted_devices/migration.sql",
    ];
    for (const f of files) expect(read(f), f).not.toMatch(/https?:\/\/(?!relative\.invalid)/);
  });
});

describe("端末保持の静的確認", () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

  it("Cookieは専用名・HttpOnly・SameSite・本番Secure(__Host-)。トークンをログ・URLに出さない", () => {
    const src = read("src/lib/auth/trustedDevice.ts");
    expect(src).toContain("httpOnly: true");
    expect(src).toContain('sameSite: "lax"');
    expect(src).toContain('"__Host-mor_device"');
    expect(src).toMatch(/secure: process\.env\.NODE_ENV === "production"/);
    for (const f of ["src/lib/auth/trustedDevice.ts", "src/app/api/auth/device/restore/route.ts", "src/app/login/login-form.tsx"]) {
      expect(read(f), f).not.toMatch(/console\.(log|info|warn|error)\([^)]*token/i);
    }
  });

  it("復旧の応答は業務のURLクエリにQRやトークンを載せない(フラグメントは画面側だけで引き継ぐ)", () => {
    const form = read("src/app/login/login-form.tsx");
    expect(form).toContain("window.location.hash");
    expect(form).not.toMatch(/searchParams|\?t=|&t=/);
    expect(read("src/lib/auth/safeNext.ts")).toContain('value.includes("#")');
  });

  it("自動復旧のQRフラグメントは payload.signature の形で、遷移先が正確に /talmo/punch のときだけ持ち越す", () => {
    const form = read("src/app/login/login-form.tsx");
    const re = /const QR_FRAGMENT_ONLY = (\/.*\/);/.exec(form);
    expect(re).not.toBeNull();
    const rx = new RegExp(re![1].slice(1, -1));
    const payload = "A".repeat(30);
    const sig = "B".repeat(43);
    expect(rx.test(`#t=${payload}.${sig}`)).toBe(true);
    for (const bad of [`#t=${payload}`, `#t=${payload}.${"B".repeat(42)}`, `#t=${payload}.${sig}&x=1`, `#x=${payload}.${sig}`, `#t=${"A".repeat(401)}.${sig}`]) expect(rx.test(bad), bad).toBe(false);
    expect(form).toMatch(/to === QR_PUNCH_PATH \? to \+ hash : to/);
    expect(form).toContain('const QR_PUNCH_PATH = "/talmo/punch"');
  });

  it("端末保持の発行は2FA確認の経路(login直後・従業員)だけから呼ぶ", async () => {
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && /issueTrustedDevice\(/.test(fs.readFileSync(p, "utf8")) && !p.endsWith("trustedDevice.ts")) callers.push(p.replaceAll(path.sep, "/"));
      }
    };
    walk(path.join(process.cwd(), "src"));
    expect(callers).toEqual([expect.stringMatching(/src\/app\/api\/auth\/two-factor\/verify\/route\.ts$/)]);
    expect(read("src/app/api/auth/two-factor/verify/route.ts")).toMatch(/ctx\.state === "verify_required" && ctx\.user\.role === "employee"/);
  });
});


describe("希望提出の受付時間", () => {
  it("日本時間9時から受け付け、18時ちょうどから停止する", () => {
    const window = { submitOpensAt: "2026-12-19T00:00:00Z", submitDeadline: "2026-12-19T09:00:00Z" };
    expect(submissionState(window, Date.parse(window.submitOpensAt) - 1)).toBe("upcoming");
    expect(submissionState(window, Date.parse(window.submitOpensAt))).toBe("open");
    expect(submissionState(window, Date.parse(window.submitDeadline) - 1)).toBe("open");
    expect(submissionState(window, Date.parse(window.submitDeadline))).toBe("ended");
  });

  it("開始時刻がない既存期間では、締切を過ぎても受付を続ける", () => {
    const window = { submitOpensAt: null, submitDeadline: "2026-12-19T09:00:00Z" };
    expect(submissionState(window, Date.parse(window.submitDeadline) + 1)).toBe("open");
  });
});
