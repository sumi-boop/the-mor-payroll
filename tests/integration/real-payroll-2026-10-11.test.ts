/**
 * 実給与2期間(2026年10月分・11月分)の再現照合
 *
 * 入力は匿名化資料のみ(tests/fixtures/real-payroll-2026-10-11/。氏名はE001形式の匿名キー、
 * 銀行・口座情報は含まない)。原本値は一切書き換えず、次の3層で照合する。
 *
 *   A. AIRシフト月次集計CSV × 本番CSVパーサー(decodeCsvBuffer → parseCsvText)
 *   B. 確定給与(本番画面・控除画面・振込一覧の匿名転記)の内部整合と、AIRシフトとの個人別突合
 *   C. 旧給与アプリの実ルートハンドラ(取込プレビュー → 取込確定 → 従業員設定 → 控除登録 →
 *      給与計算確認 → 確定)と振込先一覧ページを、試験用PostgreSQL(legacy schema)で実際に通した再現
 *
 * C で差し替えるのは「認証(管理者セッション)」と「DBの接続先(試験用PostgreSQL)」だけ。
 * 計算・検証・警告・確定の判定はすべて製品コードのまま実行する。
 *
 * 既知の要確認(両月1名の振込先未登録 / 11月E001の厚生年金0円・雇用保険23,790円の区分)は、
 * 合格扱いで消さずに「警告が出ること」を検証する。
 *
 * 11月E009の雇用保険料0円警告は、オーナー確認(2026-12-15)により「E009は雇用保険に未加入で、
 * 本番従業員マスタの加入マークが誤設定」と判明した。保険料0円は正しく、給与差異ではない。
 * ここでは本番マスタの誤加入マークを再現し、R2の `employment_insurance_missing` がそれを検知して
 * 確定を止めること(安全機能)と、加入フラグの修正候補を試験DBにだけ適用すれば同じ金額のまま
 * 確定できることを検証する。本番マスタは変更しない。
 *
 * 照合結果(original_* と talmo_* の対照表)は evidence/real_payroll_2026-10-11/ へ出力する
 * (evidence/ はgit管理外・再生成可能)。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import React, { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";

const session = vi.hoisted(() => ({
  userId: "",
  loginId: "replay-admin",
  name: "照合試験",
  role: "admin",
  credentialVersion: "replay",
}));

vi.mock("@/lib/db", async () => {
  // 旧給与アプリのルートも、アプリ通常ロール(talmo_app)で動かす(法人コンテキストなし = legacy schemaだけが見える)
  const { appPrisma } = await import("../testDb");
  return { prisma: appPrisma };
});
vi.mock("@/lib/auth/apiAuth", () => ({
  requireApiAdmin: async () => ({ session }),
  requireApiSession: async () => ({ session }),
}));
// 振込先一覧(クライアント部品)を静的HTMLへ描画するため、ルーターだけ空実装にする
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {} }),
}));

import { testPrisma, resetDb } from "../testDb";
import { decodeCsvBuffer } from "@/lib/csv/encoding";
import { parseCsvText, type ParsedCsvRow } from "@/lib/csv/parseCsv";
import { calcTotalDeduction, calcNetPayment } from "@/lib/payroll/calc";
import { POST as previewPOST } from "@/app/api/import/preview/route";
import { POST as commitPOST } from "@/app/api/import/commit/route";
import { PATCH as employeePATCH } from "@/app/api/employees/[id]/route";
import { PUT as deductionPUT } from "@/app/api/deductions/route";
import { GET as payrollGET } from "@/app/api/payroll/route";
import { POST as confirmPOST } from "@/app/api/payroll/confirm/route";
import TransferListPage from "@/app/(app)/payroll/transfer-list/page";
import { TransferList } from "@/app/(app)/payroll/transfer-list/transfer-list";

// ---------------------------------------------------------------------------
// 期待値(指示書の期待値。原本: 本番給与画面・控除画面・振込一覧の読み取り専用確認)
// ---------------------------------------------------------------------------
type Period = "2026-10" | "2026-11";
const PERIODS: Period[] = ["2026-10", "2026-11"];

const EXPECTED: Record<
  Period,
  {
    employeeCount: number;
    workMinutes: number;
    overtimeMinutes: number;
    nightMinutes: number;
    gross: number;
    deductions: number;
    net: number;
    transferTotal: number;
  }
> = {
  "2026-10": {
    employeeCount: 8,
    workMinutes: 35244,
    overtimeMinutes: 1447,
    nightMinutes: 646,
    gross: 860868,
    deductions: 51265,
    net: 809603,
    transferTotal: 809603,
  },
  "2026-11": {
    employeeCount: 9,
    workMinutes: 30464,
    overtimeMinutes: 1814,
    nightMinutes: 727,
    gross: 813800,
    deductions: 51675,
    net: 762125,
    transferTotal: 762125,
  },
};

/** 匿名化資料のSHA-256(照合パックから複製した時点の値。改変検知用) */
const SOURCE_SHA256: Record<string, string> = {
  "source/2026-10_airshift_estimate_anonymized.csv":
    "3662de0ab3e8d3c42780f190c9565391db08ac6d95d7b9aa5e38b41c2a904353",
  "source/2026-11_airshift_estimate_anonymized.csv":
    "4efdb3830c60150be5b356691309d0c85f3cf62b26c7f19784c42bcd299f8f08",
  "source/confirmed_payroll_ui_anonymized.csv":
    "85d00cb5dfafbf15434cae9857ff816226a7670b8c681c65ecfe7e80f665e35b",
  "source/airshift_baseline_summary.csv":
    "f4f18e0c8126678db273dd72e3be39e7a656cb35ed14b4b8a81f300e02010fef",
  "source/period_reconciliation_status.csv":
    "281afe6c3a3aac6fdc9414d2c7965a3b35852279a1cf6b19e7b8ac6c0ec1e5ef",
};

// ---------------------------------------------------------------------------
// 資料の読み込み
// ---------------------------------------------------------------------------
const FIXTURE_DIR = path.join(process.cwd(), "tests", "fixtures", "real-payroll-2026-10-11");
const EVIDENCE_DIR = path.join(process.cwd(), "evidence", "real_payroll_2026-10-11");

function fixturePath(rel: string) {
  return path.join(FIXTURE_DIR, rel);
}

/** 匿名化資料は引用符・カンマ入りセルを含まない単純CSV(読み込み時に検証する) */
function readSimpleCsv(rel: string): Record<string, string>[] {
  const text = fs.readFileSync(fixturePath(rel), "utf8");
  expect(text.includes('"')).toBe(false);
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const header = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    expect(cells.length).toBe(header.length);
    return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
  });
}

type ConfirmedRow = {
  period: Period;
  key: string;
  workDays: number;
  gross: number;
  health: number;
  care: number;
  pension: number;
  employment: number;
  incomeTax: number;
  residentTax: number;
  other: number;
  totalDeduction: number;
  net: number;
  status: string;
  warning: string;
};

const confirmedRows: ConfirmedRow[] = readSimpleCsv("source/confirmed_payroll_ui_anonymized.csv").map(
  (r) => ({
    period: r.period as Period,
    key: r.employee_key,
    workDays: Number(r.work_days),
    gross: Number(r.gross),
    health: Number(r.health_insurance),
    care: Number(r.care_insurance),
    pension: Number(r.pension_insurance),
    employment: Number(r.employment_insurance),
    incomeTax: Number(r.income_tax),
    residentTax: Number(r.resident_tax),
    other: Number(r.other_deduction),
    totalDeduction: Number(r.total_deduction),
    net: Number(r.net_payment),
    status: r.payroll_status,
    warning: r.warning,
  })
);

const statusRows = readSimpleCsv("source/period_reconciliation_status.csv");
const baselineRows = readSimpleCsv("source/airshift_baseline_summary.csv");

function confirmedOf(period: Period) {
  return confirmedRows.filter((r) => r.period === period);
}
function statusOf(period: Period) {
  const s = statusRows.find((r) => r.period === period);
  if (!s) throw new Error(`period_reconciliation_status.csv に ${period} がありません`);
  return s;
}
function importFileName(period: Period) {
  return `${period}_airshift_import.csv`;
}
function parseAir(period: Period) {
  const buffer = fs.readFileSync(fixturePath(importFileName(period)));
  const decoded = decodeCsvBuffer(buffer);
  return { buffer, decoded, parsed: parseCsvText(decoded.text) };
}
function sum<T>(rows: T[], f: (r: T) => number) {
  return rows.reduce((s, r) => s + f(r), 0);
}
function byKey<T>(rows: T[], key: (r: T) => string): Map<string, T> {
  return new Map(rows.map((r) => [key(r), r]));
}

// ---------------------------------------------------------------------------
// 既知の要確認(合格扱いで消さない)
// ---------------------------------------------------------------------------
/** 両月とも振込先未登録 */
const BANK_MISSING_KEY = "E007";
/**
 * 11月: 雇用保険料0円で「雇用保険加入」の警告。
 * オーナー確認: E009は雇用保険に未加入。本番従業員マスタの加入マークが誤設定(保険料0円は正しい)。
 * → 給与差異ではなく、従業員マスタの加入フラグ修正候補。
 */
const EMPLOYMENT_FLAG_MISSET = { period: "2026-11" as Period, key: "E009" };
/** 11月: 厚生年金0円・雇用保険23,790円(10月は厚生年金23,790円・雇用保険0円) */
const CATEGORY_REVIEW = { key: "E001" };

describe("0. 匿名化資料の固定(改変検知)", () => {
  it("複製した匿名化資料のSHA-256が照合パックの値と一致する", () => {
    for (const [rel, sha] of Object.entries(SOURCE_SHA256)) {
      const actual = createHash("sha256").update(fs.readFileSync(fixturePath(rel))).digest("hex");
      expect({ rel, sha: actual }).toEqual({ rel, sha });
    }
  });

  it.each(PERIODS)("%s: 取込用CSVは匿名化資料の先頭セル(employee_key→氏名)だけを変えたもの", (period) => {
    const source = fs.readFileSync(fixturePath(`source/${period}_airshift_estimate_anonymized.csv`), "utf8");
    const forImport = fs.readFileSync(fixturePath(importFileName(period)), "utf8");
    expect(source.startsWith("employee_key,")).toBe(true);
    expect(forImport).toBe(source.replace(/^employee_key,/, "氏名,"));
  });

  it("資料に個人名・口座情報らしき値がない(氏名列はE+3桁の匿名キーのみ)", () => {
    for (const period of PERIODS) {
      const { parsed } = parseAir(period);
      for (const r of parsed.rows) expect(r.rawName).toMatch(/^E\d{3}$/);
    }
    for (const r of confirmedRows) expect(r.key).toMatch(/^E\d{3}$/);
    const confirmedText = fs.readFileSync(fixturePath("source/confirmed_payroll_ui_anonymized.csv"), "utf8");
    // 確定給与資料はASCIIのみ(氏名・銀行名などの日本語値を含まない)
    expect(/[^\x00-\x7F]/.test(confirmedText)).toBe(false);
  });
});

describe("A. AIRシフト月次集計CSV × 本番CSVパーサー", () => {
  it.each(PERIODS)("%s: 匿名化したままの見出し(employee_key)は本番パーサーで不適合になる(取込用は氏名へ置換が必要)", (period) => {
    const text = fs.readFileSync(fixturePath(`source/${period}_airshift_estimate_anonymized.csv`), "utf8");
    const parsed = parseCsvText(text);
    expect(parsed.headerValid).toBe(false);
    expect(parsed.headerErrors).toEqual([
      '1列目のヘッダーが不正です(期待: "氏名", 実際: "employee_key")',
    ]);
  });

  it.each(PERIODS)("%s: ヘッダー適合・取込エラー0・重複0・金額不一致0", (period) => {
    const { decoded, parsed } = parseAir(period);
    expect(decoded.encoding).toBe("utf-8");
    expect(parsed.headerValid).toBe(true);
    expect(parsed.headerErrors).toEqual([]);
    expect(parsed.errorRowCount).toBe(0);
    expect(parsed.rows.flatMap((r) => r.errors)).toEqual([]);
    expect(parsed.duplicateNameCount).toBe(0);
    expect(parsed.rows.filter((r) => r.isDuplicateName)).toEqual([]);
    expect(parsed.rows.filter((r) => r.amountMismatch)).toEqual([]);
    expect(parsed.rows.every((r) => r.amountMismatchDiff === 0)).toBe(true);
  });

  it.each(PERIODS)("%s: 対象者数・労働分・時間外分・深夜分・総支給が期待値と一致", (period) => {
    const { parsed } = parseAir(period);
    const e = EXPECTED[period];
    const rows = parsed.rows;
    const actual = {
      employeeCount: parsed.totalRowCount,
      workMinutes: sum(rows, (r) => r.workMinutes!),
      overtimeMinutes: sum(rows, (r) => r.overtimeMinutes!),
      nightMinutes: sum(rows, (r) => r.nightMinutes!),
      gross: sum(rows, (r) => r.computedTotal!),
      grossCsv: sum(rows, (r) => r.totalAllowanceCsv!),
    };
    expect(actual).toEqual({
      employeeCount: e.employeeCount,
      workMinutes: e.workMinutes,
      overtimeMinutes: e.overtimeMinutes,
      nightMinutes: e.nightMinutes,
      gross: e.gross,
      grossCsv: e.gross,
    });

    // 照合パック側の基準集計(airshift_baseline_summary.csv)とも一致
    const b = baselineRows.find((r) => r.period === period)!;
    expect({
      employeeCount: Number(b.employee_count),
      workMinutes: Number(b.work_minutes),
      overtimeMinutes: Number(b.overtime_minutes),
      nightMinutes: Number(b.night_minutes),
      gross: Number(b.gross_estimate),
      formulaMismatch: Number(b.formula_mismatch_count),
    }).toEqual({
      employeeCount: e.employeeCount,
      workMinutes: e.workMinutes,
      overtimeMinutes: e.overtimeMinutes,
      nightMinutes: e.nightMinutes,
      gross: e.gross,
      formulaMismatch: 0,
    });
  });
});

describe("B. 確定給与(画面転記) × AIRシフト(個人別)", () => {
  it.each(PERIODS)("%s: 対象者がAIRシフトと同一で、個人別の総支給差0・出勤日数差0・期間合計差0", (period) => {
    const { parsed } = parseAir(period);
    const conf = confirmedOf(period);
    const air = byKey(parsed.rows, (r) => r.rawName);
    expect([...air.keys()].sort()).toEqual(conf.map((r) => r.key).sort());

    const diffs = conf.map((c) => {
      const a = air.get(c.key)!;
      return { key: c.key, grossDiff: c.gross - a.computedTotal!, workDaysDiff: c.workDays - a.workDays! };
    });
    expect(diffs).toEqual(conf.map((c) => ({ key: c.key, grossDiff: 0, workDaysDiff: 0 })));
    expect(sum(conf, (r) => r.gross) - sum(parsed.rows, (r) => r.computedTotal!)).toBe(0);
    expect(conf.every((r) => r.status === "confirmed")).toBe(true);
  });

  it.each(PERIODS)("%s: 控除各区分の合計=控除合計、総支給−控除=差引支給(個人別・本番の計算関数)", (period) => {
    for (const c of confirmedOf(period)) {
      const td = calcTotalDeduction({
        healthInsurance: c.health,
        careInsurance: c.care,
        pensionInsurance: c.pension,
        employmentInsurance: c.employment,
        incomeTax: c.incomeTax,
        residentTax: c.residentTax,
        otherDeduction: c.other,
      });
      expect({ key: c.key, td }).toEqual({ key: c.key, td: c.totalDeduction });
      expect({ key: c.key, net: calcNetPayment(c.gross, td) }).toEqual({ key: c.key, net: c.net });
    }
  });

  it.each(PERIODS)("%s: 期間合計(総支給・控除・差引)が期待値と一致し、差引支給合計と振込一覧合計の差0", (period) => {
    const conf = confirmedOf(period);
    const e = EXPECTED[period];
    const s = statusOf(period);
    expect({
      count: conf.length,
      gross: sum(conf, (r) => r.gross),
      deductions: sum(conf, (r) => r.totalDeduction),
      net: sum(conf, (r) => r.net),
    }).toEqual({ count: e.employeeCount, gross: e.gross, deductions: e.deductions, net: e.net });
    expect(e.gross - e.deductions).toBe(e.net);

    expect({
      transferCount: Number(s.transfer_list_count),
      transferTotal: Number(s.transfer_list_total),
      confirmedGross: Number(s.confirmed_gross),
      confirmedDeductions: Number(s.confirmed_deductions),
      confirmedNet: Number(s.confirmed_net),
    }).toEqual({
      transferCount: e.employeeCount,
      transferTotal: e.transferTotal,
      confirmedGross: e.gross,
      confirmedDeductions: e.deductions,
      confirmedNet: e.net,
    });
    expect(sum(conf, (r) => r.net) - Number(s.transfer_list_total)).toBe(0);
  });

  it("既知の要確認が資料上に残っている(消していない)", () => {
    for (const period of PERIODS) {
      const r = confirmedOf(period).find((x) => x.key === BANK_MISSING_KEY)!;
      expect(r.warning).toBe("bank_information_missing");
    }
    // E009: 資料の警告名は本番画面の表示どおり(原本のまま)。原因は保険料の入力漏れではなく
    // 本番マスタの誤加入マーク(オーナー確認)。雇用保険料0円・控除・差引は正しい値として扱う
    const e009 = confirmedOf(EMPLOYMENT_FLAG_MISSET.period).find((x) => x.key === EMPLOYMENT_FLAG_MISSET.key)!;
    expect(e009.warning).toBe("employment_insurance_member_but_premium_missing");
    expect({ gross: e009.gross, employment: e009.employment, totalDeduction: e009.totalDeduction, net: e009.net }).toEqual({
      gross: 17564,
      employment: 0,
      totalDeduction: 0,
      net: 17564,
    });

    const oct = confirmedOf("2026-10").find((x) => x.key === CATEGORY_REVIEW.key)!;
    const nov = confirmedOf("2026-11").find((x) => x.key === CATEGORY_REVIEW.key)!;
    expect({ pension: oct.pension, employment: oct.employment }).toEqual({ pension: 23790, employment: 0 });
    expect({ pension: nov.pension, employment: nov.employment }).toEqual({ pension: 0, employment: 23790 });
    expect(nov.warning).toBe("category_review_required_pension_zero_employment_23790");

    // 期間別の未解決件数(照合パック受領時点の記録。原本のまま): 10月1件、11月3件
    // 11月の3件のうちE009は、その後のオーナー確認で「給与は正しく、マスタの加入フラグ修正候補」と判明
    expect(Number(statusOf("2026-10").unresolved_data_quality_items)).toBe(1);
    expect(Number(statusOf("2026-11").unresolved_data_quality_items)).toBe(3);
  });
});

describe("参考: AIRシフト月次集計からは基本給を円単位で再計算できない(日別打刻がないため)", () => {
  it("時給×労働分÷60(四捨五入)とAIRシフト基本給の差は最大3円で、0にならない行がある", () => {
    // AIRシフトは日別に端数処理しているとみられ、月次集計(合計分×時給)では一致しない。
    // TALMOの打刻→勤怠→給与経路(payEngine)の再現には日別打刻が必要で、本資料では検証できない。
    const diffs: Record<string, number> = {};
    for (const period of PERIODS) {
      for (const r of parseAir(period).parsed.rows) {
        const d = r.baseSalary! - Math.round((r.workMinutes! * r.hourlyWage!) / 60);
        if (d !== 0) diffs[`${period}/${r.rawName}`] = d;
      }
    }
    expect(diffs).toEqual({
      "2026-10/E001": -2,
      "2026-10/E002": 3,
      "2026-10/E003": -1,
      "2026-10/E007": 1,
      "2026-10/E008": 3,
      "2026-11/E001": 2,
      "2026-11/E003": -1,
      "2026-11/E004": -1,
      "2026-11/E005": 2,
      "2026-11/E007": -1,
    });
  });
});

// ---------------------------------------------------------------------------
// C. 製品経路(旧給与アプリの実ルートハンドラ)での再現
// ---------------------------------------------------------------------------
type PreviewRow = ParsedCsvRow & { suggestedEmployeeId: string | null; candidates: unknown[] };
type PayrollItem = {
  record: {
    id: string;
    employeeId: string;
    targetMonth: string;
    isConfirmed: boolean;
    workDays: number;
    workMinutes: number;
    overtimeMinutes: number;
    nightMinutes: number;
    totalPayment: number;
    employee: { name: string };
  };
  effectiveDeduction: Record<string, number | boolean | string | null>;
  totalDeduction: number;
  netPayment: number;
  warnings: { code: string; severity: "error" | "warning" }[];
};

const URL_BASE = "http://localhost";
const employeeIdByKey = new Map<string, string>();
const replayResult: Partial<Record<Period, { items: PayrollItem[]; transferRows: TransferRowProps[]; transferTotal: number }>> = {};
type TransferRowProps = { employeeId: string; name: string; bankInfo: string | null; netPayment: number };

async function json<T>(res: Response, expectedStatus = 200): Promise<T> {
  const body = await res.json();
  expect({ status: res.status, body }).toMatchObject({ status: expectedStatus });
  return body as T;
}

async function preview(period: Period) {
  const buffer = fs.readFileSync(fixturePath(importFileName(period)));
  const form = new FormData();
  form.set("file", new File([buffer], importFileName(period), { type: "text/csv" }));
  form.set("targetMonth", period);
  // 支給日は照合対象外(資料に記載なし)。試験用の仮値
  form.set("payDate", `${period}-28`);
  // 実ブラウザ同様 Content-Length を付ける(欠落したmultipartは安全側で拒否される)
  const probe = new Request(URL_BASE, { method: "POST", body: form });
  const bytes = new Uint8Array(await probe.arrayBuffer());
  const res = await previewPOST(
    new NextRequest(`${URL_BASE}/api/import/preview`, { method: "POST", body: bytes, headers: { "content-type": probe.headers.get("content-type")!, "content-length": String(bytes.byteLength) } })
  );
  return json<{
    headerValid: boolean;
    encoding: string;
    fileName: string;
    fileSize: number;
    totalRowCount: number;
    errorRowCount: number;
    duplicateNameCount: number;
    rows: PreviewRow[];
  }>(res);
}

async function commit(period: Period, p: Awaited<ReturnType<typeof preview>>) {
  // プレビュー行をそのまま送る(candidates等の余分な項目は取込確定ルートのスキーマが除去する)
  const rows = p.rows.map((row) => ({
    ...row,
    // 画面と同じ既定: 氏名(匿名キー)が既存従業員1名に一致すれば紐付け、なければ新規登録
    resolution: row.suggestedEmployeeId
      ? { type: "existing" as const, employeeId: row.suggestedEmployeeId }
      : { type: "new" as const },
    amountMismatchAck: false,
  }));
  const res = await commitPOST(
    new NextRequest(`${URL_BASE}/api/import/commit`, {
      method: "POST",
      body: JSON.stringify({
        targetMonth: period,
        payDate: `${period}-28`,
        fileName: p.fileName,
        fileSize: p.fileSize,
        encoding: p.encoding,
        rows,
      }),
    })
  );
  return json<{ results: { rowNumber: number; status: string; employeeId?: string }[] }>(res);
}

async function patchEmployee(key: string, body: Record<string, unknown>) {
  const id = employeeIdByKey.get(key)!;
  const res = await employeePATCH(
    new NextRequest(`${URL_BASE}/api/employees/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) }
  );
  return json<{ employee: { socialInsurance: boolean; employmentInsurance: boolean; bankInfo: string | null } }>(res);
}

/**
 * 従業員設定(本番マスタの再現。E009以外の設定値は資料にないため控除実績から推定)
 * - E001: 健康保険・厚生年金の控除実績(10月)があるため社会保険加入(推定)
 * - E009: 本番マスタの状態を再現して雇用保険「加入」。ただし実際は未加入で、これは本番の誤加入マーク
 *         (オーナー確認)。修正候補(未加入)は確定の試験で試験DBにだけ適用する
 * - E007: 振込先未登録(両月の警告どおり)。他は試験用ダミー文字列(実口座ではない)
 * PATCHは部分更新でも既定値が入るため、関係する項目を毎回すべて送る。
 */
function employeeSettings(key: string, overrides: { socialInsurance?: boolean; employmentInsurance?: boolean } = {}) {
  return {
    status: "active",
    socialInsurance: overrides.socialInsurance ?? key === CATEGORY_REVIEW.key,
    employmentInsurance: overrides.employmentInsurance ?? key === EMPLOYMENT_FLAG_MISSET.key,
    bankInfo: key === BANK_MISSING_KEY ? null : "試験用ダミー(実口座ではない)",
  };
}

async function putDeductions(period: Period) {
  for (const c of confirmedOf(period)) {
    const res = await deductionPUT(
      new NextRequest(`${URL_BASE}/api/deductions`, {
        method: "PUT",
        body: JSON.stringify({
          employeeId: employeeIdByKey.get(c.key),
          targetMonth: period,
          healthInsurance: c.health,
          careInsurance: c.care,
          pensionInsurance: c.pension,
          employmentInsurance: c.employment,
          incomeTax: c.incomeTax,
          residentTax: c.residentTax,
          otherDeduction: c.other,
          residentTaxConfirmed: true,
          socialInsuranceConfirmed: true,
          incomeTaxConfirmed: true,
        }),
      })
    );
    await json(res);
  }
}

async function payrollList(period: Period) {
  const res = await payrollGET(new NextRequest(`${URL_BASE}/api/payroll?targetMonth=${period}`));
  const { items } = await json<{ items: PayrollItem[] }>(res);
  return items;
}

async function confirm(recordIds: string[]) {
  const res = await confirmPOST(
    new NextRequest(`${URL_BASE}/api/payroll/confirm`, { method: "POST", body: JSON.stringify({ recordIds }) })
  );
  return json<{ results: { recordId: string; status: string; warnings?: string[] }[] }>(res);
}

function findElement(node: ReactNode, type: unknown): ReactElement | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const f = findElement(n, type);
      if (f) return f;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === type) return node;
  return findElement((node.props as { children?: ReactNode }).children, type);
}

async function transferList(period: Period) {
  const page = await TransferListPage({ searchParams: Promise.resolve({ month: period }) });
  const el = findElement(page, TransferList);
  expect(el).not.toBeNull();
  const props = el!.props as {
    targetMonth: string;
    rows: TransferRowProps[];
    totalAmount: number;
    unconfirmedCount: number;
  };
  const html = renderToStaticMarkup(React.createElement(TransferList, props));
  return { props, html };
}

function keyOfEmployeeId(id: string) {
  for (const [k, v] of employeeIdByKey) if (v === id) return k;
  throw new Error(`unknown employee ${id}`);
}

describe("C. 製品経路での再現(取込→控除→給与計算確認→確定→振込先一覧)", () => {
  beforeAll(async () => {
    await resetDb();
    const user = await testPrisma.legacyUser.create({
      data: { loginId: "replay-admin", name: "照合試験", passwordHash: "dummy-hash", role: "admin" },
    });
    session.userId = user.id;
  });

  afterAll(async () => {
    writeReconciliationEvidence();
    await testPrisma.$disconnect();
  });

  // 実運用と同じく10月→11月の順に、同じDBへ続けて取り込む(11月は既存従業員へ紐付く)
  for (const period of PERIODS) {
    describe(period, () => {
      let items: PayrollItem[] = [];

      it("取込プレビュー(実ルート): ヘッダー適合・エラー0・重複0・金額不一致0", async () => {
        const p = await preview(period);
        expect(p.headerValid).toBe(true);
        expect(p.encoding).toBe("utf-8");
        expect(p.totalRowCount).toBe(EXPECTED[period].employeeCount);
        expect(p.errorRowCount).toBe(0);
        expect(p.duplicateNameCount).toBe(0);
        expect(p.rows.filter((r) => r.amountMismatch)).toEqual([]);

        const c = await commit(period, p);
        expect(c.results).toHaveLength(EXPECTED[period].employeeCount);
        expect(c.results.every((r) => r.status === "created")).toBe(true);
        for (const [i, r] of c.results.entries()) {
          const key = p.rows[i].rawName;
          if (employeeIdByKey.has(key)) expect(r.employeeId).toBe(employeeIdByKey.get(key));
          employeeIdByKey.set(key, r.employeeId!);
        }
        if (period === "2026-11") {
          // 11月は10月の8名へ紐付き、E009だけ新規
          expect(await testPrisma.legacyEmployee.count()).toBe(9);
        }
        for (const key of p.rows.map((r) => r.rawName)) await patchEmployee(key, employeeSettings(key));
      });

      it("控除登録(実ルート)後の給与計算確認(実ルート): 個人別・期間合計が確定値と一致", async () => {
        await putDeductions(period);
        items = await payrollList(period);
        const conf = byKey(confirmedOf(period), (r) => r.key);
        const air = byKey(parseAir(period).parsed.rows, (r) => r.rawName);
        expect(items).toHaveLength(EXPECTED[period].employeeCount);

        const perEmployee = items.map((i) => {
          const key = i.record.employee.name;
          return {
            key,
            workMinutes: i.record.workMinutes,
            gross: i.record.totalPayment,
            totalDeduction: i.totalDeduction,
            net: i.netPayment,
          };
        });
        expect(perEmployee).toEqual(
          items.map((i) => {
            const key = i.record.employee.name;
            return {
              key,
              workMinutes: air.get(key)!.workMinutes,
              gross: conf.get(key)!.gross,
              totalDeduction: conf.get(key)!.totalDeduction,
              net: conf.get(key)!.net,
            };
          })
        );

        const e = EXPECTED[period];
        expect({
          count: items.length,
          workMinutes: sum(items, (i) => i.record.workMinutes),
          overtimeMinutes: sum(items, (i) => i.record.overtimeMinutes),
          nightMinutes: sum(items, (i) => i.record.nightMinutes),
          gross: sum(items, (i) => i.record.totalPayment),
          deductions: sum(items, (i) => i.totalDeduction),
          net: sum(items, (i) => i.netPayment),
        }).toEqual({
          count: e.employeeCount,
          workMinutes: e.workMinutes,
          overtimeMinutes: e.overtimeMinutes,
          nightMinutes: e.nightMinutes,
          gross: e.gross,
          deductions: e.deductions,
          net: e.net,
        });
      });

      it("確定(実ルート): R2の確定判定の結果をそのまま記録する", async () => {
        const errorCodes = Object.fromEntries(
          items
            .map((i) => [i.record.employee.name, i.warnings.filter((w) => w.severity === "error").map((w) => w.code)] as const)
            .filter(([, codes]) => codes.length > 0)
        );
        const result = await confirm(items.map((i) => i.record.id));
        const blocked = result.results
          .filter((r) => r.status === "blocked")
          .map((r) => items.find((i) => i.record.id === r.recordId)!.record.employee.name)
          .sort();

        if (period === "2026-10") {
          expect(errorCodes).toEqual({});
          expect(blocked).toEqual([]);
        } else {
          // 本番では確定済みだが、R2の確定判定は次の2名を「エラー」として確定を止める。
          //   E009: 本番マスタの誤加入マーク(雇用保険「加入」)で保険料0円 → employment_insurance_missing。
          //         オーナー確認で実際は未加入。R2がマスタ誤設定を検知して確定を止めた = 安全機能として正しい動作
          //   E001: 社会保険加入(推定)で厚生年金0円 → social_insurance_missing(区分疑義は未解消)
          expect(errorCodes).toEqual({
            E001: ["social_insurance_missing"],
            E009: ["employment_insurance_missing"],
          });
          expect(blocked).toEqual(["E001", "E009"]);

          const idOf = (key: string) => items.find((i) => i.record.employee.name === key)!.record.id;

          // E009: 従業員マスタの加入フラグ修正候補(雇用保険 未加入)を試験DBにだけ適用する(本番は変更しない)。
          // 控除・金額は一切変えずに確定でき、警告も消える(=原因がマスタのフラグだけだったことの確認)
          await patchEmployee("E009", employeeSettings("E009", { employmentInsurance: false }));
          const fixedE009 = await confirm([idOf("E009")]);
          expect(fixedE009.results.map((r) => r.status)).toEqual(["confirmed"]);

          // E001: 区分疑義は未解消。本番の確定時点の加入設定が資料にないため、金額の再現を続ける目的に限り
          // 加入設定を一時的に外して確定し、直後に元へ戻す(金額・控除は一切変えない)。
          // → 「R2では推定設定のまま確定できない」ことは上の検証で残る(未解消の要確認として記録)。
          await patchEmployee("E001", employeeSettings("E001", { socialInsurance: false }));
          const retryE001 = await confirm([idOf("E001")]);
          expect(retryE001.results.map((r) => r.status)).toEqual(["confirmed"]);
          await patchEmployee("E001", employeeSettings("E001"));
        }

        const after = await payrollList(period);
        expect(after.every((i) => i.record.isConfirmed)).toBe(true);
        // 確定後も金額は確定値のまま(確定版の控除・差引を使う)
        const conf = byKey(confirmedOf(period), (r) => r.key);
        expect(after.map((i) => ({ key: i.record.employee.name, td: i.totalDeduction, net: i.netPayment }))).toEqual(
          after.map((i) => ({
            key: i.record.employee.name,
            td: conf.get(i.record.employee.name)!.totalDeduction,
            net: conf.get(i.record.employee.name)!.net,
          }))
        );
        // 確定版レコード(DB)の控除区分・合計・差引が確定値と一致
        const records = await testPrisma.payrollRecord.findMany({ where: { targetMonth: period }, include: { employee: true } });
        for (const r of records) {
          const c = conf.get(r.employee.name)!;
          expect({
            key: c.key,
            health: r.healthInsurance,
            care: r.careInsurance,
            pension: r.pensionInsurance,
            employment: r.employmentInsurance,
            incomeTax: r.incomeTax,
            residentTax: r.residentTax,
            other: r.otherDeduction,
            totalDeduction: r.totalDeduction,
            net: r.netPayment,
            gross: r.totalPayment,
          }).toEqual({
            key: c.key,
            health: c.health,
            care: c.care,
            pension: c.pension,
            employment: c.employment,
            incomeTax: c.incomeTax,
            residentTax: c.residentTax,
            other: c.other,
            totalDeduction: c.totalDeduction,
            net: c.net,
            gross: c.gross,
          });
        }
        expect(await testPrisma.payrollSnapshot.count({ where: { targetMonth: period, reason: "confirm" } })).toBe(
          EXPECTED[period].employeeCount
        );

        // 確定後の給与計算確認画面に残る警告(消していないこと)
        // E001の区分疑義は残る。E009はマスタ修正候補の適用後なので警告は出ない(給与額は確定値のまま)
        const remainingErrors = Object.fromEntries(
          after
            .map((i) => [i.record.employee.name, i.warnings.filter((w) => w.severity === "error").map((w) => w.code)] as const)
            .filter(([, codes]) => codes.length > 0)
        );
        expect(remainingErrors).toEqual(
          period === "2026-10" ? {} : { E001: ["social_insurance_missing"] }
        );
        replayResult[period] = { items: after, transferRows: [], transferTotal: 0 };
      });

      it("振込先一覧(実ページ): 人数・合計が差引支給合計と一致し、振込先未登録1名の警告が出る", async () => {
        const { props, html } = await transferList(period);
        const e = EXPECTED[period];
        expect(props.targetMonth).toBe(period);
        expect(props.rows).toHaveLength(e.employeeCount);
        expect(props.totalAmount).toBe(e.transferTotal);
        expect(props.totalAmount - e.net).toBe(0);
        expect(props.unconfirmedCount).toBe(0);

        const conf = byKey(confirmedOf(period), (r) => r.key);
        for (const r of props.rows) expect({ key: r.name, net: r.netPayment }).toEqual({ key: r.name, net: conf.get(r.name)!.net });

        const missing = props.rows.filter((r) => !r.bankInfo || !r.bankInfo.trim()).map((r) => r.name);
        expect(missing).toEqual([BANK_MISSING_KEY]);
        expect(html).toContain("振込先情報が未登録の従業員が1名います");
        expect(html).toContain(`合計(${e.employeeCount}名)`);
        expect(keyOfEmployeeId(props.rows.find((r) => r.name === BANK_MISSING_KEY)!.employeeId)).toBe(BANK_MISSING_KEY);

        replayResult[period]!.transferRows = props.rows;
        replayResult[period]!.transferTotal = props.totalAmount;
      });
    });
  }
});

// ---------------------------------------------------------------------------
// 照合表の出力(照合パックのテンプレート列に合わせる。給与担当の確認欄は空欄のまま)
// ---------------------------------------------------------------------------
function csvLine(cells: (string | number)[]) {
  return cells.map((c) => String(c)).join(",");
}

function writeReconciliationEvidence() {
  if (!PERIODS.every((p) => replayResult[p]?.transferRows.length)) return; // 途中失敗時は出力しない
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const empHeader = [
    "period", "employee_key",
    "original_work_minutes", "talmo_work_minutes", "work_minutes_diff",
    "original_gross", "talmo_gross", "gross_diff",
    "original_deductions", "talmo_deductions", "deductions_diff",
    "original_net", "talmo_net", "net_diff",
    "difference_reason", "evidence_ref", "status", "reviewed_by", "reviewed_at",
  ];
  const empLines = [csvLine(empHeader)];
  const periodHeader = [
    "period",
    "original_employee_count", "talmo_employee_count", "employee_count_diff",
    "original_work_minutes", "talmo_work_minutes", "work_minutes_diff",
    "original_gross", "talmo_gross", "gross_diff",
    "original_deductions", "talmo_deductions", "deductions_diff",
    "original_net", "talmo_net", "net_diff",
    "original_transfer_total", "talmo_transfer_total", "transfer_total_diff",
    "unexplained_difference_count", "payroll_reviewer", "payroll_reviewed_at", "result",
  ];
  const periodLines = [csvLine(periodHeader)];

  for (const period of PERIODS) {
    const r = replayResult[period]!;
    const air = byKey(parseAir(period).parsed.rows, (x) => x.rawName);
    let unexplained = 0;
    for (const c of confirmedOf(period)) {
      const it = r.items.find((i) => i.record.employee.name === c.key)!;
      const ow = air.get(c.key)!.workMinutes!;
      const diffs = [it.record.workMinutes - ow, it.record.totalPayment - c.gross, it.totalDeduction - c.totalDeduction, it.netPayment - c.net];
      if (diffs.some((d) => d !== 0)) unexplained++;
      empLines.push(
        csvLine([
          period, c.key,
          ow, it.record.workMinutes, diffs[0],
          c.gross, it.record.totalPayment, diffs[1],
          c.totalDeduction, it.totalDeduction, diffs[2],
          c.net, it.netPayment, diffs[3],
          "", `tests/integration/real-payroll-2026-10-11.test.ts`, diffs.every((d) => d === 0) ? "matched" : "unexplained", "", "",
        ])
      );
    }
    const s = statusOf(period);
    const conf = confirmedOf(period);
    const ow = EXPECTED[period].workMinutes;
    const tw = sum(r.items, (i) => i.record.workMinutes);
    const tg = sum(r.items, (i) => i.record.totalPayment);
    const td = sum(r.items, (i) => i.totalDeduction);
    const tn = sum(r.items, (i) => i.netPayment);
    const og = sum(conf, (x) => x.gross), od = sum(conf, (x) => x.totalDeduction), on = sum(conf, (x) => x.net);
    const ot = Number(s.transfer_list_total);
    periodLines.push(
      csvLine([
        period,
        conf.length, r.items.length, r.items.length - conf.length,
        ow, tw, tw - ow,
        og, tg, tg - og,
        od, td, td - od,
        on, tn, tn - on,
        ot, r.transferTotal, r.transferTotal - ot,
        unexplained, "", "", unexplained === 0 ? "replay_matched_pending_payroll_review" : "unexplained_difference",
      ])
    );
  }
  fs.writeFileSync(path.join(EVIDENCE_DIR, "employee_reconciliation.csv"), empLines.join("\n") + "\n");
  fs.writeFileSync(path.join(EVIDENCE_DIR, "period_summary.csv"), periodLines.join("\n") + "\n");
}
