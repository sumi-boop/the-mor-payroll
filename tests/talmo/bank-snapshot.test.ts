/**
 * 給与の振込先の一本化: 本人の暗号化口座(EmployeePrivateProfile)が唯一の原本。確定時に明細ごとの暗号化スナップショットにする。
 * アプリ通常ロール(talmo_app)の実DBで、サービス・API・DB(RLS・複合FK・トリガー)・暗号化(AAD・鍵なしfail-closed)を確認する。
 * 法人A: emp3(月給)・emp4(時給)が支払い対象 / 法人B: empB。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { db, freshWorld, workShift, MONTH, PAY_DATE, type World, admin, disconnectAll } from "./fixture";
import { rawClient } from "../testDb";
import { HttpError, type Actor } from "@/lib/talmo/authz";
import { dispatch, type ApiResult } from "@/lib/talmo/api";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import { decryptPii } from "@/lib/talmo/pii";
import { openBank } from "@/lib/talmo/services/bank";
import * as pay from "@/lib/talmo/services/payroll";
import * as att from "@/lib/talmo/services/attendance";
import * as out from "@/lib/talmo/services/outputs";

let w: World;
const KEY = "TALMO_PII_ENCRYPTION_KEY_V1";
let savedKey: string | undefined;

beforeEach(async () => {
  savedKey = process.env[KEY];
  w = await freshWorld();
  resetRateLimits();
});
afterEach(() => {
  if (savedKey === undefined) delete process.env[KEY];
  else process.env[KEY] = savedKey;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await disconnectAll();
});

// 架空の口座(seedDemoBankProfiles): 番号 = "000" + 従業員番号の数字4桁
const ACCT3 = "0000003";
const ACCT4 = "0000004";
const NEW_ACCT = "9876543";

const failure = async (p: Promise<unknown>, status?: number) => {
  const e = await p.then(() => null, (x) => x);
  expect(e, "拒否されるはず").toBeInstanceOf(HttpError);
  if (status !== undefined) expect((e as HttpError).status).toBe(status);
  return e as HttpError;
};
const call = (actor: Actor, method: "GET" | "POST", path: string, body?: unknown, query = "") => dispatch(db, actor, method, path, new URLSearchParams(query), body);
const csvText = (r: { body: Buffer }) => r.body.toString("utf8").replace(/^\uFEFF/, "");

/** 支払い対象: 試験三郎(月給25万円)と試験四郎(時給1,000円×5時間)。他は0円(銀行不要) */
async function setup() {
  const term = (employeeId: string, t: object) => pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...t } as Parameters<typeof pay.setPayTerm>[2]);
  await term(w.d.emp1.id, { payType: "hourly", hourlyWage: 1200 });
  await term(w.d.emp2.id, { payType: "hourly", hourlyWage: 1100 });
  await term(w.d.emp3.id, { payType: "monthly", monthlyAmount: 250000 });
  await term(w.d.emp4.id, { payType: "hourly", hourlyWage: 1000 });
  const emps = await admin.employee.findMany({ where: { companyId: w.d.companyA.id } });
  for (const e of emps) {
    const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
    for (const kind of kinds) await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
  }
  await workShift(w.emp4, w.d.store1.id, "2026-12-02", "13:00", "18:00");
  await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
}
const draft = () => pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
const flagsOf = (run: Awaited<ReturnType<typeof draft>>, employeeId: string) => run.lines.find((l) => l.employeeId === employeeId)!.flags.map((f) => f.code);

/** 本人が口座を保存する(APIの検証つき)。現在の版から更新する */
async function saveBank(actor: Actor, over: Record<string, unknown> = {}) {
  const cur = await admin.employeePrivateProfile.findFirstOrThrow({ where: { employeeId: actor.employeeId! } });
  const body = {
    name: "試験 四郎", nameKana: "シケン シロウ", birthDate: "1991-05-06",
    postalCode: "1000001", prefecture: "東京都", city: "千代田区", street: "千代田1-2-3", building: "", currentSameAsResident: true,
    currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "",
    lineName: "", stationName: "東京", phone: "0312345678", email: "a@example.com",
    bankCode: "0001", bankName: "新銀行", branchCode: "002", branchName: "新支店", accountType: "ordinary", accountNumber: NEW_ACCT, accountHolderKana: "シケン シロウ",
    expectedVersion: cur.version, ...over,
  };
  const r = await call(actor, "POST", "employee/private-profile", body);
  expect(r.kind).toBe("json");
}
const snapshots = () => admin.payrollLineBankSnapshot.findMany({ orderBy: { employeeId: "asc" } });
const bankOf = async (employeeId: string) => {
  const s = await admin.payrollLineBankSnapshot.findFirstOrThrow({ where: { employeeId } });
  return openBank(s);
};

describe("給与計算(下書き): 本人の暗号化口座だけを原本に、口座の有無を検証する", () => {
  it("口座が登録済みなら要確認なし。確定前でも、下書きの明細に口座情報(平文・暗号文)は保存されない", async () => {
    await setup();
    const run = await draft();
    expect(run.blockingCount).toBe(0);
    for (const l of run.lines) expect(l.bankInfo).toBeNull();
    expect(run.lines.find((l) => l.employeeId === w.d.emp3.id)!.bankProfileVersion).toBe(1);
    expect(run.lines.find((l) => l.employeeId === w.d.emp1.id)!.bankProfileVersion).toBeNull(); // 0円の人は口座不要
    expect(await snapshots()).toHaveLength(0); // スナップショットは確定時にだけ作る
    expect((await admin.payrollRun.findFirstOrThrow({})).bankSnapshotVersion).toBe(1);
  });

  it("本人が口座未登録なら、Employee.bankInfo(平文の手入力)があっても要確認(bank_missing)で、確定をblockingする。登録後に再計算すれば確定できる", async () => {
    await setup();
    await admin.employeePrivateProfile.deleteMany({ where: { employeeId: w.d.emp3.id } });
    expect((await admin.employee.findUniqueOrThrow({ where: { id: w.d.emp3.id } })).bankInfo).toContain("ダミー銀行"); // 旧デモの平文は残っているが使わない
    const run = await draft();
    expect(flagsOf(run, w.d.emp3.id)).toContain("bank_missing");
    expect(run.blockingCount).toBe(1);
    await failure(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
    expect(await snapshots()).toHaveLength(0);
    expect((await admin.payrollRun.findFirstOrThrow({})).status).toBe("draft");

    // 本人がスマホで登録(新規作成): 登録後に再計算すれば確定できる
    await admin.employeePrivateProfile.deleteMany({ where: { employeeId: w.d.emp3.id } }); // (念のため空の状態)
    const body = { name: "試験 三郎", nameKana: "シケン サブロウ", birthDate: "1991-05-06", postalCode: "1000001", prefecture: "東京都", city: "千代田区", street: "1-2-3", building: "", currentSameAsResident: true, currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "", lineName: "", stationName: "東京", phone: "0312345678", email: "s@example.com", bankCode: "0001", bankName: "試験銀行", branchCode: "001", branchName: "本店", accountType: "ordinary", accountNumber: ACCT3, accountHolderKana: "シケン サブロウ", expectedVersion: 0 };
    await call(w.emp3, "POST", "employee/private-profile", body);
    const again = await draft();
    expect(again.blockingCount).toBe(0);
    await pay.finalizeRun(db, w.payA, { runId: again.id });
    expect(await snapshots()).toHaveLength(2);
  });

  it("口座情報が不完全(口座番号が空)でも未登録と同じ。下書きの画面では明示のフラグで分かる", async () => {
    await setup();
    await saveBank(w.emp4, { accountNumber: "" }); // 空の口座番号は既存を保つ(完全なまま)
    expect(flagsOf(await draft(), w.d.emp4.id)).not.toContain("bank_missing");
    // 口座名義を消す(必須項目の欠落)
    await saveBank(w.emp4, { accountHolderKana: "" });
    const run = await draft();
    expect(flagsOf(run, w.d.emp4.id)).toContain("bank_missing");
    expect(pay.FLAG_DEFS.bank_missing.blocking).toBe(true);
    expect(pay.FLAG_DEFS.bank_missing.label).toContain("未登録");
  });

  it("復号できない行(別の鍵で暗号化・改ざん)は bank_unreadable でblocking。口座の中身・暗号文は出さない", async () => {
    await setup();
    const row = await admin.employeePrivateProfile.findFirstOrThrow({ where: { employeeId: w.d.emp3.id } });
    const parts = row.encryptedPayload.split(".");
    parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith("AA") ? "BB" : "AA"); // 暗号文の改ざん
    await admin.employeePrivateProfile.update({ where: { id: row.id }, data: { encryptedPayload: parts.join("."), version: row.version + 1 } });
    const run = await draft();
    expect(flagsOf(run, w.d.emp3.id)).toContain("bank_unreadable");
    expect(JSON.stringify(run)).not.toContain(parts[3]);
    await failure(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
  });

  it("暗号鍵が無ければ fail closed: 計算(下書き)も確定も 503。下書き・スナップショット・確定は作られない", async () => {
    await setup();
    const ok = await draft();
    delete process.env[KEY];
    await failure(draft(), 503);
    await failure(pay.finalizeRun(db, w.payA, { runId: ok.id }), 503);
    expect(await snapshots()).toHaveLength(0);
    expect((await admin.payrollRun.findFirstOrThrow({})).status).toBe("draft");
  });

  it("下書きの計算後に本人が口座を変えたら(口座の版が変わる)確定せず再計算を求める。再計算すれば確定できる", async () => {
    await setup();
    const run = await draft();
    await saveBank(w.emp4); // 楽観ロックの版が進む
    const e = await failure(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
    expect(e.message).toContain("再計算");
    expect(await snapshots()).toHaveLength(0);
    const again = await draft();
    expect(again.lines.find((l) => l.employeeId === w.d.emp4.id)!.bankProfileVersion).toBe(2);
    await pay.finalizeRun(db, w.payA, { runId: again.id });
    expect((await bankOf(w.d.emp4.id)).accountNumber).toBe(NEW_ACCT);
  });

  it("別法人の従業員・別法人の給与担当は、この法人の口座を使えない/確定できない", async () => {
    await setup();
    const run = await draft();
    await failure(pay.finalizeRun(db, w.payB, { runId: run.id }), 404);
    // 法人Bの給与担当の接続では、法人Aの本人口座は0行(RLS)=未登録扱い。法人Aの従業員を指す計算経路は法人Bには無い
    const c = await rawClient("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [w.d.companyB.id, w.d.users.payB.id]);
      expect((await c.query(`SELECT count(*)::int AS n FROM employee_private_profiles WHERE "employeeId" = $1`, [w.d.emp3.id])).rows[0].n).toBe(0);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});

describe("給与の確定: 暗号化スナップショット", () => {
  it("確定で、支払い対象の明細ごとにスナップショットができる。DBには平文の口座情報がなく、明細の bankInfo は NULL", async () => {
    await setup();
    const run = await draft();
    const fin = await pay.finalizeRun(db, w.payA, { runId: run.id });
    expect(fin.alreadyFinalized).toBe(false);

    const snaps = await snapshots();
    expect(snaps.map((s) => s.employeeId).sort()).toEqual([w.d.emp3.id, w.d.emp4.id].sort());
    const lines = await admin.payrollRunLine.findMany({ where: { runId: run.id } });
    for (const l of lines) expect(l.bankInfo).toBeNull();
    const dump = JSON.stringify({ snaps, lines, run: await admin.payrollRun.findFirstOrThrow({}) });
    for (const s of [ACCT3, ACCT4, "ダミー銀行", "ダミー支店", "シケン", "9999", "ordinary"]) expect(dump, `DBに平文 ${s} がない`).not.toContain(s);
    for (const s of snaps) {
      expect(s).toMatchObject({ companyId: w.d.companyA.id, runId: run.id, keyVersion: 1, sourceProfileVersion: 1 });
      expect(s.encryptedPayload).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/);
      const line = lines.find((l) => l.id === s.runLineId)!;
      expect(line.employeeId).toBe(s.employeeId);
    }
    expect(await bankOf(w.d.emp4.id)).toEqual({ bankCode: "9999", bankName: "ダミー銀行", branchCode: "999", branchName: "ダミー支店", accountType: "ordinary", accountNumber: ACCT4, accountHolderKana: "シケン" });
    // 監査ログは件数だけ
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "payroll_finalize" } });
    expect(log.detail).toContain("bankSnapshots=2");
    expect(JSON.stringify(log)).not.toContain(ACCT4);
  });

  it("確定後に本人が口座を変えても、確定版の振込先は変わらない。次の訂正版は新しい口座を使う", async () => {
    await setup();
    const v1 = await draft();
    await pay.finalizeRun(db, w.payA, { runId: v1.id });
    await saveBank(w.emp4);
    const csv1 = csvText(await out.transferCsv(db, w.payA, v1.id));
    expect(csv1).toContain(ACCT4);
    expect(csv1).not.toContain(NEW_ACCT);
    expect((await bankOf(w.d.emp4.id)).accountNumber).toBe(ACCT4);

    // 締め後の訂正(時給改定で増額)で第2版。訂正版の差額は、その時点の新しい口座へ振り込む
    await pay.setPayTerm(db, w.payA, { employeeId: w.d.emp4.id, effectiveFrom: "2026-12-01", payType: "hourly", hourlyWage: 1200 });
    const v2 = await draft();
    expect(v2.version).toBe(2);
    await pay.finalizeRun(db, w.payA, { runId: v2.id });
    const csv2 = csvText(await out.transferCsv(db, w.payA, v2.id));
    expect(csv2).toContain(`"${NEW_ACCT}"`);
    expect(csv2).not.toContain(`"${ACCT4}"`);
    const snapsV2 = await admin.payrollLineBankSnapshot.findMany({ where: { runId: v2.id } });
    const mine = snapsV2.find((s) => s.employeeId === w.d.emp4.id)!;
    expect(mine.sourceProfileVersion).toBe(2);
    expect(openBank(mine).accountNumber).toBe(NEW_ACCT);
    // 第1版は変わらない
    expect(csvText(await out.transferCsv(db, w.payA, v1.id))).toBe(csv1);
  });

  it("AAD: 暗号文を別の明細・別の従業員・別の法人へ付け替えても復号できない。鍵なしも復号できない(口座は返らない)", async () => {
    await setup();
    const run = await draft();
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    const [a, b] = await snapshots();
    const base = { companyId: a.companyId, employeeId: a.employeeId, runLineId: a.runLineId, encryptedPayload: a.encryptedPayload, keyVersion: a.keyVersion };
    expect(openBank(base).accountNumber).toMatch(/^0000/);
    await failure(Promise.resolve().then(() => openBank({ ...base, runLineId: b.runLineId })), 500); // 別の明細
    await failure(Promise.resolve().then(() => openBank({ ...base, employeeId: b.employeeId })), 500); // 別の従業員
    await failure(Promise.resolve().then(() => openBank({ ...base, companyId: w.d.companyB.id })), 500); // 別の法人
    await failure(Promise.resolve().then(() => openBank({ ...base, keyVersion: 2 })), 503); // 別の鍵版(鍵なし)
    // 本人情報の暗号文(用途が違う=AADが違う)を明細のスナップショットとして読もうとしても失敗する
    const prof = await admin.employeePrivateProfile.findFirstOrThrow({ where: { employeeId: a.employeeId } });
    await failure(Promise.resolve().then(() => openBank({ ...base, encryptedPayload: prof.encryptedPayload, keyVersion: prof.keyVersion })), 500);
    expect(() => decryptPii(a.encryptedPayload, a.keyVersion, { companyId: a.companyId, employeeId: a.employeeId })).toThrow(); // 本人情報としても読めない
    delete process.env[KEY];
    await failure(Promise.resolve().then(() => openBank(base)), 503);
  });

  it("同じ版の二重・同時の確定は1回だけ(スナップショットも1組)", async () => {
    await setup();
    const run = await draft();
    const rs = await Promise.all([pay.finalizeRun(db, w.payA, { runId: run.id }), pay.finalizeRun(db, w.payA, { runId: run.id })]);
    expect(rs.filter((r) => r.alreadyFinalized).length).toBe(1);
    expect(await snapshots()).toHaveLength(2);
    expect((await pay.finalizeRun(db, w.payA, { runId: run.id })).alreadyFinalized).toBe(true);
    expect(await snapshots()).toHaveLength(2);
  });

  it("応答・ログに完全な口座番号・名義は出ない(確定・画面・振込一覧・API)", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    await setup();
    const run = await draft();
    const fin = await pay.finalizeRun(db, w.payA, { runId: run.id });
    const got = await pay.getRun(db, w.payA, run.id);
    const list = await out.transferList(db, w.payA, run.id);
    const api = await call(w.payA, "GET", "payroll/transfer-list", undefined, `id=${run.id}`);
    for (const r of [run, fin, got, list, api]) {
      const t = JSON.stringify(r);
      for (const s of [ACCT3, ACCT4, "シケン", "9999"]) expect(t).not.toContain(s);
    }
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toMatch(/000000[34]/);
  });
});

describe("振込一覧(画面)とCSV: 確定版スナップショットを必要時だけ復号する", () => {
  async function finalized() {
    await setup();
    const run = await draft();
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    return run;
  }

  it("画面は口座番号をマスク(末尾4桁)し、完全な番号・名義・コードは返さない。復号した閲覧は件数だけ監査ログに残る", async () => {
    const run = await finalized();
    const tl = await out.transferList(db, w.payA, run.id);
    expect(tl.rows.map((r) => r.bankInfo).sort()).toEqual(["ダミー銀行 ダミー支店 普通 ****0003", "ダミー銀行 ダミー支店 普通 ****0004"]);
    expect(tl.rows.every((r) => r.bankSource === "snapshot")).toBe(true);
    for (const r of tl.rows) expect(Object.keys(r).sort()).toEqual(["amount", "bankInfo", "bankSource", "employeeName", "employeeNumber", "key", "kind"]);
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "payroll_transfer_list_view" } });
    expect(log.detail).toBe("count=2");
  });

  it("CSVは給与担当だけ。完全な口座番号を確定版スナップショットから出し、出力記録・監査ログを残す。店長・従業員は403、別法人は404", async () => {
    const run = await finalized();
    for (const a of [w.mgr1, w.emp3, w.emp4]) {
      await failure(call(a, "GET", "payroll/transfer-csv", undefined, `id=${run.id}`), 403);
      await failure(call(a, "GET", "payroll/transfer-list", undefined, `id=${run.id}`), 403);
    }
    await failure(call(w.payB, "GET", "payroll/transfer-csv", undefined, `id=${run.id}`), 404);
    await failure(call(w.payB, "GET", "payroll/transfer-list", undefined, `id=${run.id}`), 404);

    const r = (await call(w.payA, "GET", "payroll/transfer-csv", undefined, `id=${run.id}`)) as Extract<ApiResult, { kind: "binary" }>;
    expect(r.kind).toBe("binary");
    const lines = csvText(r).trim().split("\r\n");
    expect(lines[0]).toBe('"振込管理キー","従業員番号","氏名","金融機関コード","金融機関名","支店コード","支店名","口座種別","口座番号","口座名義カナ","振込額","区分","支給日"');
    expect(lines.length).toBe(3);
    const mine = lines.find((l) => l.includes("試験 四郎"))!;
    expect(mine).toContain(`"${ACCT4}"`);
    expect(mine).toContain('"普通"');
    expect(mine.split('","')[10]).toBe("5000");
    const out1 = await admin.payrollOutput.findFirstOrThrow({ where: { kind: "transfer_csv" } });
    expect(out1).toMatchObject({ runId: run.id, lineCount: 2, totalAmount: 255000 });
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "payroll_output_transfer_csv" } });
    expect(JSON.stringify([out1, log])).not.toMatch(/000000[34]/);
  });

  it("CSV数式注入対策: 先頭が = + - @ タブ 改行 のセルは ' を付けて文字列にする(氏名・口座名義)", async () => {
    await setup();
    await admin.employee.update({ where: { id: w.d.emp3.id }, data: { name: "=HYPERLINK(\"http://x\")" } });
    await saveBank(w.emp4, { accountHolderKana: "-ABC" });
    const run = await draft();
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    const text = csvText(await out.transferCsv(db, w.payA, run.id));
    expect(text).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(text).toContain(`"'-ABC"`);
    for (const row of text.trim().split("\r\n").slice(1)) {
      for (const cell of row.slice(1, -1).split('","')) expect(cell).not.toMatch(/^[=+\-@\t]/);
    }
    expect(out.csvCell("\nSUM(1)")).toBe(`"'\nSUM(1)"`);
  });

  it("暗号鍵が無ければ fail closed: 画面もCSVも 503。口座を返さず、出力記録・監査ログも残さない", async () => {
    const run = await finalized();
    delete process.env[KEY];
    await failure(out.transferList(db, w.payA, run.id), 503);
    await failure(out.transferCsv(db, w.payA, run.id), 503);
    expect(await admin.payrollOutput.count({ where: { kind: "transfer_csv" } })).toBe(0);
    expect(await admin.auditLog.count({ where: { action: { in: ["payroll_output_transfer_csv", "payroll_transfer_list_view"] } } })).toBe(0);
  });

  it("確定版にスナップショットが無い(欠損)なら、本人の現在の口座で代用せず出力しない(fail closed)", async () => {
    const run = await finalized();
    await admin.payrollLineBankSnapshot.deleteMany({ where: { employeeId: w.d.emp4.id } }); // 管理ロールでの欠損の再現
    await failure(out.transferCsv(db, w.payA, run.id), 500);
    await failure(out.transferList(db, w.payA, run.id), 500);
  });

  it("API: レート制限(CSVは1分10回)", async () => {
    const run = await finalized();
    for (let i = 0; i < 10; i++) await call(w.payA, "GET", "payroll/transfer-csv", undefined, `id=${run.id}`);
    await failure(call(w.payA, "GET", "payroll/transfer-csv", undefined, `id=${run.id}`), 429);
  });
});

describe("旧方式(bankSnapshotVersion=0)は読み取り互換だけ。新規の確定では使わない", () => {
  const LEGACY_BANK = "ダミー銀行 ダミー支店 普通 0001234567 シケン";
  async function legacyFinalized() {
    const run = await admin.payrollRun.create({
      data: { companyId: w.d.companyA.id, targetMonth: "2026-10", version: 1, status: "finalized", payDate: "2026-10-25", finalizedAt: new Date(), finalizedById: w.d.users.payA.id },
    });
    await admin.payrollRunLine.create({
      data: {
        companyId: w.d.companyA.id, runId: run.id, employeeId: w.d.emp1.id, employeeName: "試験 一郎", employeeNumber: "T-A001", payType: "hourly",
        totalPayment: 10000, netPayment: 10000, payableDelta: 10000, bankInfo: LEGACY_BANK,
      },
    });
    return run;
  }

  it("既存の確定版(旧方式)の振込一覧は読める。画面は数字列をマスクし、CSVは従来の形式(振込先1列)のまま", async () => {
    const run = await legacyFinalized();
    expect(run.bankSnapshotVersion).toBe(0);
    const tl = await out.transferList(db, w.payA, run.id);
    expect(tl.rows[0]).toMatchObject({ bankInfo: "ダミー銀行 ダミー支店 普通 ****4567 シケン", bankSource: "legacy", amount: 10000 });
    const csv = csvText(await out.transferCsv(db, w.payA, run.id)).trim().split("\r\n");
    expect(csv[0]).toBe('"振込管理キー","従業員番号","氏名","振込先","振込額","区分","支給日"');
    expect(csv[1]).toContain(LEGACY_BANK);
    expect(await admin.auditLog.count({ where: { action: "payroll_transfer_list_view" } })).toBe(0);
    // 給与期間の取得(画面・API)でも、旧方式の振込先の写しは数字列をマスクして返す
    const got = await pay.getRun(db, w.payA, run.id);
    expect(got.lines[0].bankInfo).toBe("ダミー銀行 ダミー支店 普通 ****4567 シケン");
    expect(JSON.stringify(got)).not.toContain("0001234567");
  });

  it("旧方式の下書きは確定できない(再計算で新方式へ切り替わり、平文の振込先の写しは消える)", async () => {
    await setup();
    const run = await draft();
    // 旧方式の下書きを再現(管理ロール): 版を0へ戻し、明細へ平文の振込先を写す。DBはこの変更を拒否しない(下書きの 1→0 はトリガーが拒否する)
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_runs SET "bankSnapshotVersion" = 0 WHERE id = '${run.id}'`)).rejects.toThrow(/0 to 1/);
    await admin.$executeRawUnsafe(`ALTER TABLE payroll_runs DISABLE TRIGGER trg_payroll_run_bank_guard`);
    try {
      await admin.$executeRawUnsafe(`UPDATE payroll_runs SET "bankSnapshotVersion" = 0 WHERE id = '${run.id}'`);
    } finally {
      await admin.$executeRawUnsafe(`ALTER TABLE payroll_runs ENABLE TRIGGER trg_payroll_run_bank_guard`);
    }
    await admin.payrollRunLine.updateMany({ where: { runId: run.id }, data: { bankInfo: LEGACY_BANK } });
    await failure(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
    const again = await draft();
    expect(again.id).toBe(run.id);
    const row = await admin.payrollRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row.bankSnapshotVersion).toBe(1);
    expect((await admin.payrollRunLine.findMany({ where: { runId: run.id } })).every((l) => l.bankInfo === null)).toBe(true);
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    expect(await snapshots()).toHaveLength(2);
  });
});

describe("DB: RLS・複合FK・トリガー・権限(アプリ通常ロール talmo_app / talmo_batch)", () => {
  const as = async <T,>(userId: string, companyId: string, fn: (c: Awaited<ReturnType<typeof rawClient>>) => Promise<T>, role: "app" | "batch" = "app") => {
    const c = await rawClient(role);
    try {
      await c.query("BEGIN");
      if (userId) await c.query("SELECT app_auth.enter_tenant($1, $2)", [companyId, userId]);
      const r = await fn(c);
      await c.query("ROLLBACK");
      return r;
    } finally {
      await c.end();
    }
  };
  const count = (c: Awaited<ReturnType<typeof rawClient>>) => c.query(`SELECT count(*)::int AS n FROM payroll_line_bank_snapshots`).then((r) => r.rows[0].n as number);
  const denied = (c: Awaited<ReturnType<typeof rawClient>>, sql: string, params: unknown[], re: RegExp) =>
    c.query("SAVEPOINT s").then(() => c.query(sql, params)).then(
      () => { throw new Error(`拒否されるはず: ${sql}`); },
      async (e: Error) => { expect(e.message).toMatch(re); await c.query("ROLLBACK TO SAVEPOINT s"); }
    );

  it("読める・書けるのは同法人の給与担当だけ。同法人の店長・従業員・別法人・コンテキストなし・バッチは0行/権限なし", async () => {
    await setup();
    const run = await draft();
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    expect(await as(w.d.users.payA.id, w.d.companyA.id, count)).toBe(2);
    expect(await as(w.d.users.mgr1.id, w.d.companyA.id, count)).toBe(0);
    expect(await as(w.d.users.uEmp3.id, w.d.companyA.id, count)).toBe(0); // 本人でも、確定版の振込先スナップショットは読めない
    expect(await as(w.d.users.uEmp4.id, w.d.companyA.id, count)).toBe(0);
    expect(await as(w.d.users.payB.id, w.d.companyB.id, count)).toBe(0);
    expect(await as("", "", count)).toBe(0);
    expect(await as("", "", (c) => denied(c, `SELECT 1 FROM payroll_line_bank_snapshots`, [], /permission denied/), "batch")).toBeUndefined();
    await as(w.d.users.payA.id, w.d.companyA.id, async (c) => {
      // 更新・削除の権限なし(給与担当でも)
      await denied(c, `UPDATE payroll_line_bank_snapshots SET "keyVersion" = 1`, [], /permission denied/);
      await denied(c, `DELETE FROM payroll_line_bank_snapshots`, [], /permission denied/);
      // 確定版には追加もできない(トリガー)
      const line = (await c.query(`SELECT id, "employeeId", "runId" FROM payroll_run_lines WHERE "employeeId" = $1`, [w.d.emp1.id])).rows[0];
      await denied(
        c,
        `INSERT INTO payroll_line_bank_snapshots (id, "companyId", "runId", "runLineId", "employeeId", "encryptedPayload", "keyVersion", "sourceProfileVersion")
         VALUES ('x1', $1, $2, $3, $4, $5, 1, 1)`,
        [w.d.companyA.id, line.runId, line.id, line.employeeId, `v1.${"A".repeat(16)}.${"A".repeat(22)}.${"A".repeat(10)}`],
        /draft run/
      );
    });
  });

  it("作成の制約: 下書きの新方式の版にだけ。給与担当以外(RLS)・平文形式・別法人の従業員(複合FK)・別の明細の組み合わせは拒否される", async () => {
    await setup();
    const run = await draft();
    const lineOf = (employeeId: string) => admin.payrollRunLine.findFirstOrThrow({ where: { runId: run.id, employeeId } });
    const l3 = await lineOf(w.d.emp3.id);
    const l4 = await lineOf(w.d.emp4.id);
    const fake = `v1.${"A".repeat(16)}.${"A".repeat(22)}.${"B".repeat(30)}`;
    const ins = `INSERT INTO payroll_line_bank_snapshots (id, "companyId", "runId", "runLineId", "employeeId", "encryptedPayload", "keyVersion", "sourceProfileVersion") VALUES ($1, $2, $3, $4, $5, $6, 1, 1)`;
    // 店長・従業員は(同法人でも)書けない
    await as(w.d.users.mgr1.id, w.d.companyA.id, (c) => denied(c, ins, ["a1", w.d.companyA.id, run.id, l3.id, l3.employeeId, fake], /row-level security/));
    await as(w.d.users.uEmp3.id, w.d.companyA.id, (c) => denied(c, ins, ["a2", w.d.companyA.id, run.id, l3.id, l3.employeeId, fake], /row-level security/));
    // 別法人の給与担当は、法人Aの明細に書けない(法人Aの給与期間が見えないのでトリガー、または行レベルセキュリティで拒否)
    await as(w.d.users.payB.id, w.d.companyB.id, (c) => denied(c, ins, ["a3", w.d.companyA.id, run.id, l3.id, l3.employeeId, fake], /row-level security|draft run/));
    await as(w.d.users.payA.id, w.d.companyA.id, async (c) => {
      await denied(c, ins, ["b1", w.d.companyA.id, run.id, l3.id, l3.employeeId, '{"accountNumber":"1234567"}'], /payload_format_check/); // 平文は保存できない
      await denied(c, ins, ["b2", w.d.companyA.id, run.id, l3.id, w.d.empB.id, fake], /foreign key/); // 別法人の従業員(明細と一致しない)
      await denied(c, ins, ["b3", w.d.companyA.id, run.id, l3.id, l4.employeeId, fake], /foreign key/); // 別の従業員の明細の組み合わせ
      await denied(c, ins, ["b4", w.d.companyB.id, run.id, l3.id, l3.employeeId, fake], /row-level security|draft run/); // 法人の不一致
      await c.query(ins, ["ok1", w.d.companyA.id, run.id, l3.id, l3.employeeId, fake]); // 正しい組み合わせは(形式が正しければ)入る
      await denied(c, ins, ["ok2", w.d.companyA.id, run.id, l3.id, l3.employeeId, fake], /duplicate|unique/); // 1明細1件
    });
  });

  it("不変条件(管理ロールを含む): スナップショットは更新不可 / 新方式の版は平文の bankInfo を保存不可 / スナップショットなしでは確定不可 / 旧方式の版は確定不可", async () => {
    await setup();
    const run = await draft();
    const l4 = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: run.id, employeeId: w.d.emp4.id } });
    // 新方式の明細へ平文の振込先は書けない
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_run_lines SET "bankInfo" = 'x 0001234567' WHERE id = '${l4.id}'`)).rejects.toThrow(/plaintext bank info/);
    await expect(admin.payrollRunLine.create({ data: { companyId: w.d.companyA.id, runId: run.id, employeeId: w.d.emp1.id, employeeName: "x", payType: "hourly", bankInfo: "x" } })).rejects.toThrow(/plaintext bank info/);
    // スナップショット無しでは確定できない(アプリを経由しない直接のUPDATEでも)
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_runs SET status = 'finalized' WHERE id = '${run.id}'`)).rejects.toThrow(/encrypted bank snapshot/);
    expect((await admin.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("draft");
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    // 作成後は更新できない(所有者でも)
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_line_bank_snapshots SET "keyVersion" = 2`)).rejects.toThrow(/immutable/);
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_line_bank_snapshots SET "companyId" = '${w.d.companyB.id}'`)).rejects.toThrow();
    // 確定後は保存方式を変えられない
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_runs SET "bankSnapshotVersion" = 0 WHERE id = '${run.id}'`)).rejects.toThrow(/0 to 1/);
    // 旧方式の版は確定できない
    const legacy = await admin.payrollRun.create({ data: { companyId: w.d.companyA.id, targetMonth: "2026-09", version: 1, payDate: "2026-09-25" } });
    expect(legacy.bankSnapshotVersion).toBe(0);
    await expect(admin.$executeRawUnsafe(`UPDATE payroll_runs SET status = 'finalized' WHERE id = '${legacy.id}'`)).rejects.toThrow(/encrypted bank snapshots to be finalized/);
    // 旧方式の既存の確定版は、そのまま存在できる(読み取り互換)
    const fin = await admin.payrollRun.create({ data: { companyId: w.d.companyA.id, targetMonth: "2026-08", version: 1, payDate: "2026-08-25", status: "finalized" } });
    expect(fin.status).toBe("finalized");
  });
});
