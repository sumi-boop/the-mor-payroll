/**
 * 本人情報・振込口座・年末調整基礎情報。API・サービス・DB(RLS・複合FK・不変条件・暗号化保存)を、アプリ通常ロール(talmo_app)の実DBで確認する。
 * 法人A: 従業員 emp1/emp2・店長 mgr1・給与担当 payA / 法人B: 従業員 empB・給与担当 payB。
 */
import { describe, it, expect, beforeEach, afterAll, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { rawClient } from "../testDb";
import { HttpError, type Actor } from "@/lib/talmo/authz";
import { dispatch, type ApiResult } from "@/lib/talmo/api";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import nextConfig from "../../next.config";

let w: World;
const SAVED_KEY = process.env.TALMO_PII_ENCRYPTION_KEY_V1;
beforeAll(() => {
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 = randomBytes(32).toString("base64"); // 試験専用の使い捨て鍵(実行ごとに生成)
});
beforeEach(async () => {
  w = await freshWorld({ skipBank: true }); // 本人が未登録の状態から始める
  resetRateLimits();
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
});
afterAll(async () => {
  if (SAVED_KEY === undefined) delete process.env.TALMO_PII_ENCRYPTION_KEY_V1;
  else process.env.TALMO_PII_ENCRYPTION_KEY_V1 = SAVED_KEY;
  await disconnectAll();
});

const ACCT = "0098765";
const ADDR = "千代田1-2-3試験ビル";
const form = (over: Record<string, unknown> = {}) => ({
  name: "試験 一郎", nameKana: "シケン イチロウ", birthDate: "1991-05-06",
  postalCode: "1000001", prefecture: "東京都", city: "千代田区", street: ADDR, building: "401号室", currentSameAsResident: true,
  currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "",
  lineName: "中央線", stationName: "東京", phone: "0312345678", email: "ichiro@example.com",
  bankCode: "0001", bankName: "試験銀行", branchCode: "001", branchName: "本店", accountType: "ordinary", accountNumber: ACCT, accountHolderKana: "シケン イチロウ",
  expectedVersion: 0, ...over,
});
const call = (actor: Actor, method: "GET" | "POST", path: string, body?: unknown, query = "") => dispatch(db, actor, method, path, new URLSearchParams(query), body);
const failure = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x) => x);
  expect(e, "拒否されるはず").toBeInstanceOf(HttpError);
  return e as HttpError;
};
const json = (r: ApiResult) => {
  expect(r.kind).toBe("json");
  return (r as { kind: "json"; data: any }).data; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const csvOf = (r: ApiResult) => {
  expect(r.kind).toBe("binary");
  const b = (r as { kind: "binary"; body: Buffer }).body;
  expect([...b.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  return b.subarray(3).toString("utf8");
};
const save = (a: Actor, over: Record<string, unknown> = {}) => call(a, "POST", "employee/private-profile", form(over));
const employeeId = (a: Actor) => a.employeeId!;

describe("本人の保存・取得", () => {
  it("保存できる。応答は入力を反射せず、口座番号は末尾4桁と登録済みだけ。DBには暗号文だけが入る", async () => {
    const r = json(await save(w.emp1));
    expect(r).toEqual({ saved: true, version: 1, complete: true, missing: [], bankAccountConfigured: true, bankAccountLast4: "8765" });
    expect(JSON.stringify(r)).not.toContain(ACCT);
    expect(JSON.stringify(r)).not.toContain(ADDR);

    const row = await admin.employeePrivateProfile.findFirstOrThrow({ where: { employeeId: employeeId(w.emp1) } });
    expect(row.companyId).toBe(w.d.companyA.id);
    expect(row.keyVersion).toBe(1);
    expect(row.completeness).toBe(31);
    const stored = JSON.stringify(row);
    for (const s of [ACCT, ADDR, "試験 一郎", "ichiro@example.com", "0312345678", "試験銀行"]) expect(stored).not.toContain(s);

    const got = json(await call(w.emp1, "GET", "employee/private-profile"));
    expect(got.version).toBe(1);
    expect(got.profile).toMatchObject({ name: "試験 一郎", street: ADDR, stationName: "東京", bankAccountLast4: "8765", bankAccountConfigured: true });
    expect(JSON.stringify(got)).not.toContain(ACCT); // 完全な口座番号は本人にも返さない
    expect(got.profile).not.toHaveProperty("accountNumber");
  });

  it("未保存の本人は exists=false。部分保存では未入力項目が分かる。口座番号が空の更新は既存の口座番号を保つ", async () => {
    expect(json(await call(w.emp1, "GET", "employee/private-profile"))).toMatchObject({ exists: false, version: 0, profile: null, complete: false });
    const r = json(await save(w.emp1, { phone: "", email: "", accountNumber: "" }));
    expect(r.complete).toBe(false);
    expect(r.missing).toEqual(["振込口座"]); // 電話・メールは必須ではない(電話は入力欄を廃止、個人メールは任意)
    expect(r.bankAccountConfigured).toBe(false);
    // 口座番号を入れて保存 → 空で更新しても保たれる
    await save(w.emp1, { expectedVersion: 1 });
    const r3 = json(await save(w.emp1, { expectedVersion: 2, accountNumber: "", stationName: "新宿" }));
    expect(r3).toMatchObject({ version: 3, bankAccountConfigured: true, bankAccountLast4: "8765", complete: true });
    // 既存の口座番号が保たれていることは、口座番号つきCSV(給与担当の専用操作)で確認する
    const full = csvOf(await call(w.payA, "POST", "payroll/private-profiles/export-with-bank", { employeeIds: [employeeId(w.emp1)], confirm: "INCLUDE_FULL_BANK_ACCOUNT" }));
    expect(full).toContain(`"${ACCT}"`);
  });

  it("現住所が住民票と同じなら、現住所の入力は保存しない。異なる現住所が空でも住所は任意なので完了のまま", async () => {
    const r = json(await save(w.emp1, { currentSameAsResident: true, currentPrefecture: "大阪府", currentCity: "大阪市", currentStreet: "x", currentPostalCode: "5300001" }));
    expect(r.complete).toBe(true);
    const diff = json(await save(w.emp1, { expectedVersion: 1, currentSameAsResident: false }));
    expect(diff.complete).toBe(true);
    expect(diff.missing).toEqual([]);
  });

  it("住民票・現住所とも空のまま通常のAPI保存でき、get/status/給与担当の一覧すべてで完了(住所は任意)", async () => {
    const blank = { postalCode: "", prefecture: "", city: "", street: "", building: "", currentSameAsResident: false, currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "" };
    const r = json(await save(w.emp1, blank));
    expect(r).toMatchObject({ saved: true, version: 1, complete: true, missing: [] });
    const got = json(await call(w.emp1, "GET", "employee/private-profile"));
    expect(got).toMatchObject({ exists: true, complete: true, missing: [] });
    expect(got.profile).toMatchObject({ postalCode: "", street: "" });
    const st = json(await call(w.emp1, "GET", "employee/private-profile/status"));
    expect(st).toMatchObject({ complete: true, missing: [] });
    expect(st.items.map((i: { key: string }) => i.key)).toEqual(["identity", "station", "bank"]);
    const list = json(await call(w.payA, "GET", "payroll/private-profiles"));
    expect(list.employees.find((e: { employeeId: string }) => e.employeeId === employeeId(w.emp1))).toMatchObject({ registered: true, complete: true, missing: [] });
    expect(list.completeCount).toBe(1);
  });

  it("不正な入力・未知のキー(マイナンバー・法人ID・従業員ID)は400で、保存されない", async () => {
    for (const extra of [{ myNumber: "123456789012" }, { companyId: w.d.companyB.id }, { employeeId: employeeId(w.emp2) }, { postalCode: "12" }, { accountNumber: "12" }, { expectedVersion: -1 }]) {
      const e = await failure(save(w.emp1, extra));
      expect(e.status).toBe(400);
      expect(e.message).not.toContain("123456789012");
    }
    expect(await admin.employeePrivateProfile.count()).toBe(0);
  });

  it("二重送信・古い版からの更新は409(黙って上書きしない)。同時の初回保存は1件だけ", async () => {
    await save(w.emp1);
    expect((await failure(save(w.emp1))).status).toBe(409); // 同じ版(0)の再送
    await save(w.emp1, { expectedVersion: 1, stationName: "渋谷" });
    expect((await failure(save(w.emp1, { expectedVersion: 1, stationName: "上書き" }))).status).toBe(409);
    expect(json(await call(w.emp1, "GET", "employee/private-profile")).profile.stationName).toBe("渋谷");

    const results = await Promise.allSettled([save(w.emp2), save(w.emp2), save(w.emp2)]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    for (const x of results) if (x.status === "rejected") expect((x.reason as HttpError).status).toBe(409);
    expect(await admin.employeePrivateProfile.count({ where: { employeeId: employeeId(w.emp2) } })).toBe(1);

    // 同じ版からの同時更新も1件だけ成功
    const upd = await Promise.allSettled([save(w.emp2, { expectedVersion: 1, stationName: "A" }), save(w.emp2, { expectedVersion: 1, stationName: "B" })]);
    expect(upd.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await admin.employeePrivateProfile.findFirstOrThrow({ where: { employeeId: employeeId(w.emp2) } })).version).toBe(2);
  });

  it("暗号鍵が未設定なら 503 で fail closed。行は作られず、監査ログも残らない(ロールバック)", async () => {
    const k = process.env.TALMO_PII_ENCRYPTION_KEY_V1;
    delete process.env.TALMO_PII_ENCRYPTION_KEY_V1;
    try {
      const e = await failure(save(w.emp1));
      expect(e.status).toBe(503);
      expect(e.message).not.toContain(ACCT);
      expect(await admin.employeePrivateProfile.count()).toBe(0);
      expect(await admin.auditLog.count({ where: { action: "employee_private_profile_update" } })).toBe(0);
    } finally {
      process.env.TALMO_PII_ENCRYPTION_KEY_V1 = k;
    }
  });

  it("別の鍵で暗号化された行は復号できず 500(個人情報・暗号文は出さない)", async () => {
    await save(w.emp1);
    const k = process.env.TALMO_PII_ENCRYPTION_KEY_V1;
    process.env.TALMO_PII_ENCRYPTION_KEY_V1 = randomBytes(32).toString("base64");
    try {
      const e = await failure(call(w.emp1, "GET", "employee/private-profile"));
      expect(e.status).toBe(500);
      expect(e.message).not.toMatch(/v1\./);
    } finally {
      process.env.TALMO_PII_ENCRYPTION_KEY_V1 = k;
    }
  });

  it("暗号文を別の従業員の行へコピーしても復号できない(AAD)", async () => {
    await save(w.emp1);
    await save(w.emp2, { name: "別人 二郎" });
    const a = await admin.employeePrivateProfile.findFirstOrThrow({ where: { employeeId: employeeId(w.emp1) } });
    await admin.employeePrivateProfile.update({ where: { employeeId: employeeId(w.emp2) }, data: { encryptedPayload: a.encryptedPayload, version: 2 } });
    expect((await failure(call(w.emp2, "GET", "employee/private-profile"))).status).toBe(500);
  });
});

describe("権限(本人は自分だけ / 給与担当は自法人だけ / 店長・別法人は拒否)", () => {
  beforeEach(async () => {
    await save(w.emp1);
    await save(w.empB, { name: "法人B 太郎" });
  });

  it("従業員は自分の1件だけ。他人の従業員ID・法人IDをクエリや本文に入れても無視される", async () => {
    const got = json(await call(w.emp2, "GET", "employee/private-profile", undefined, `employeeId=${employeeId(w.emp1)}&companyId=${w.d.companyA.id}`));
    expect(got.exists).toBe(false); // emp2 は未登録。emp1 の行は見えない
    expect(JSON.stringify(got)).not.toContain(ADDR);
    expect((await failure(save(w.emp2, { employeeId: employeeId(w.emp1) }))).status).toBe(400);
  });

  it("店長は給与担当用のルートを呼べない(403)。従業員も同様", async () => {
    for (const a of [w.mgr1, w.emp1, w.mgrB]) {
      expect((await failure(call(a, "GET", "payroll/private-profiles"))).status).toBe(403);
      expect((await failure(call(a, "POST", "payroll/private-profiles/export", { employeeIds: [employeeId(w.emp1)] }))).status).toBe(403);
      expect((await failure(call(a, "POST", "payroll/private-profiles/export-with-bank", { employeeIds: [employeeId(w.emp1)], confirm: "INCLUDE_FULL_BANK_ACCOUNT" }))).status).toBe(403);
    }
    expect(await admin.auditLog.count({ where: { action: { startsWith: "payroll_private_profile" } } })).toBe(0);
  });

  it("給与担当の一覧は自法人の在籍従業員だけで、入力状況のみ(個人情報・口座番号を含まない)", async () => {
    const a = json(await call(w.payA, "GET", "payroll/private-profiles"));
    const names = a.employees.map((e: { name: string }) => e.name);
    expect(names).not.toContain("法人B 太郎");
    const e1 = a.employees.find((e: { employeeId: string }) => e.employeeId === employeeId(w.emp1));
    expect(e1).toMatchObject({ registered: true, complete: true, missing: [] });
    expect(a.employees.find((e: { employeeId: string }) => e.employeeId === employeeId(w.emp2))).toMatchObject({ registered: false, complete: false });
    const s = JSON.stringify(a);
    for (const x of [ACCT, ADDR, "ichiro@example.com", "0312345678"]) expect(s).not.toContain(x);
    const b = json(await call(w.payB, "GET", "payroll/private-profiles"));
    expect(b.employees.map((e: { employeeId: string }) => e.employeeId)).not.toContain(employeeId(w.emp1));
  });

  it("CSV: 既定は口座列なし。別法人・存在しないID・未登録は区別なく対象外。出力が0件なら404", async () => {
    const csv = csvOf(await call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [employeeId(w.emp1), employeeId(w.empB), "no-such", employeeId(w.emp2)] }));
    expect(csv).toContain("試験 一郎");
    expect(csv).toContain(ADDR);
    expect(csv).not.toContain("法人B 太郎");
    expect(csv).not.toContain(ACCT);
    expect(csv).not.toContain("口座");
    expect((await failure(call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [employeeId(w.empB)] }))).status).toBe(404);
    expect((await failure(call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: ["no-such"] }))).status).toBe(404);
    expect((await failure(call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [employeeId(w.empB)], companyId: w.d.companyB.id }))).status).toBe(400);
    expect((await failure(call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [] }))).status).toBe(400);
  });

  it("口座番号つきCSVは、確認の値が無ければ実行できず、実行すると別の操作名で監査ログに残る(値は残らない)", async () => {
    const ids = [employeeId(w.emp1)];
    expect((await failure(call(w.payA, "POST", "payroll/private-profiles/export-with-bank", { employeeIds: ids }))).status).toBe(400);
    expect((await failure(call(w.payA, "POST", "payroll/private-profiles/export-with-bank", { employeeIds: ids, confirm: "yes" }))).status).toBe(400);
    expect(await admin.auditLog.count({ where: { action: { startsWith: "payroll_private_profile" } } })).toBe(0);
    const csv = csvOf(await call(w.payA, "POST", "payroll/private-profiles/export-with-bank", { employeeIds: ids, confirm: "INCLUDE_FULL_BANK_ACCOUNT" }));
    expect(csv).toContain(`"${ACCT}"`);
    await call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: ids });
    const logs = await admin.auditLog.findMany({ where: { action: { startsWith: "payroll_private_profile" } }, orderBy: { createdAt: "asc" } });
    expect(logs.map((l) => l.action)).toEqual(["payroll_private_profile_export_bank", "payroll_private_profile_export"]);
    for (const l of logs) expect(l).toMatchObject({ companyId: w.d.companyA.id, userId: w.payA.userId, targetType: "Company", targetId: w.d.companyA.id, detail: "count=1" });
  });

  it("CSVインジェクション: = で始まる氏名は無害化されて出力される", async () => {
    await save(w.emp2, { name: "=cmd|' /C calc'!A0", street: "+1-2-3", building: "@x" });
    const csv = csvOf(await call(w.payA, "POST", "payroll/private-profiles/export", { employeeIds: [employeeId(w.emp2)] }));
    expect(csv).toContain(`"'=cmd|' /C calc'!A0"`);
    expect(csv).toContain(`"'+1-2-3"`);
    expect(csv).toContain(`"'@x"`);
  });

  it("監査ログには操作名・操作者・対象だけ。住所・口座・電話・メールの値は一切入らない", async () => {
    await save(w.emp1, { expectedVersion: 1, stationName: "渋谷" });
    const logs = await admin.auditLog.findMany();
    const mine = logs.filter((l) => l.action === "employee_private_profile_update");
    expect(mine).toHaveLength(3); // emp1 ×2 + empB ×1
    for (const l of mine) expect(l).toMatchObject({ targetType: "Employee", detail: null });
    const s = JSON.stringify(logs);
    for (const x of [ACCT, ADDR, "ichiro@example.com", "0312345678", "試験 一郎", "渋谷"]) expect(s).not.toContain(x);
  });

  it("入力エラー・権限エラーの文面に個人情報の値が含まれない", async () => {
    const msgs: string[] = [];
    for (const p of [save(w.emp1, { phone: "9999" }), save(w.emp1, { accountNumber: "12ab" }), call(w.mgr1, "GET", "payroll/private-profiles"), save(w.emp1, { secret: ACCT })]) msgs.push((await failure(p)).message);
    for (const m of msgs) for (const x of [ACCT, "9999", "12ab"]) expect(m).not.toContain(x);
  });

  it("レート制限: 保存は1分に20回まで(21回目は429)", async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) {
      const e = await call(w.emp2, "POST", "employee/private-profile", { bogus: true }).then(() => 0, (x: HttpError) => x.status);
      last = e;
    }
    expect(last).toBe(429);
  });
});

describe("DB: RLS・複合外部キー・不変条件", () => {
  beforeEach(async () => {
    await save(w.emp1);
    await save(w.empB);
  });
  const A = () => w.d.companyA.id;
  const as = async <T,>(userId: string, companyId: string, fn: (c: Awaited<ReturnType<typeof rawClient>>) => Promise<T>) => {
    const c = await rawClient("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [companyId, userId]);
      const r = await fn(c);
      await c.query("ROLLBACK");
      return r;
    } finally {
      await c.end();
    }
  };
  const count = (c: Awaited<ReturnType<typeof rawClient>>) => c.query(`SELECT count(*)::int AS n FROM employee_private_profiles`).then((r) => r.rows[0].n as number);

  it("読めるのは本人と同法人の給与担当だけ。同法人の店長・他の従業員・別法人・コンテキストなしは0行", async () => {
    expect(await as(w.d.users.uEmp1.id, A(), count)).toBe(1);
    expect(await as(w.d.users.payA.id, A(), count)).toBe(1);
    expect(await as(w.d.users.mgr1.id, A(), count)).toBe(0);
    expect(await as(w.d.users.uEmp2.id, A(), count)).toBe(0);
    expect(await as(w.d.users.payB.id, w.d.companyB.id, count)).toBe(1); // 法人Bの行(empB)だけ
    const c = await rawClient("app");
    try {
      expect(await count(c)).toBe(0);
    } finally {
      await c.end();
    }
  });

  it("書けるのは本人だけ。給与担当・店長でも他人の行は更新・追加できず、DELETEは権限がない", async () => {
    const upd = (c: Awaited<ReturnType<typeof rawClient>>) => c.query(`UPDATE employee_private_profiles SET version = version + 1 WHERE "companyId" = $1`, [A()]).then((r) => r.rowCount);
    expect(await as(w.d.users.uEmp1.id, A(), upd)).toBe(1);
    expect(await as(w.d.users.payA.id, A(), upd)).toBe(0);
    expect(await as(w.d.users.mgr1.id, A(), upd)).toBe(0);
    const ins = (c: Awaited<ReturnType<typeof rawClient>>) =>
      c.query(`INSERT INTO employee_private_profiles (id, "companyId", "employeeId", "encryptedPayload", "keyVersion", "updatedAt") VALUES ('x1', $1, $2, $3, 1, now())`, [A(), employeeId(w.emp2), "v1." + "A".repeat(16) + "." + "A".repeat(22) + ".AAAAAAAAAAAA"]);
    await expect(as(w.d.users.payA.id, A(), ins)).rejects.toThrow(/row-level security/);
    await expect(as(w.d.users.uEmp1.id, A(), ins)).rejects.toThrow(/row-level security/); // 他人(emp2)の行は本人でも作れない
    await expect(as(w.d.users.uEmp1.id, A(), (c) => c.query(`DELETE FROM employee_private_profiles`))).rejects.toThrow(/permission denied/);
    await expect(as(w.d.users.uEmp1.id, A(), (c) => c.query(`TRUNCATE employee_private_profiles`))).rejects.toThrow(/permission denied/);
  });

  it("利用者の偽造: 検証済みの法人コンテキスト内で app.user_id を給与担当へ set_config しても、証明が合わず0行・書込不可(本人の行も読めなくなる)", async () => {
    const forgeAs = (target: string) => async (c: Awaited<ReturnType<typeof rawClient>>) => {
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [target]);
      return count(c);
    };
    // 店長・他の従業員が給与担当(payA)に化けても読めない
    expect(await as(w.d.users.mgr1.id, A(), forgeAs(w.d.users.payA.id))).toBe(0);
    expect(await as(w.d.users.uEmp2.id, A(), forgeAs(w.d.users.payA.id))).toBe(0);
    // 本人(emp1)が別人に切り替えると、自分の行も見えない(user_id と証明の組が崩れる)
    expect(await as(w.d.users.uEmp1.id, A(), forgeAs(w.d.users.uEmp2.id))).toBe(0);
    // 証明そのものの偽造(任意文字列・他の証明の流用)も無効
    expect(await as(w.d.users.mgr1.id, A(), async (c) => {
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [w.d.users.payA.id]);
      await c.query(`SELECT set_config('app.user_proof', 'deadbeef', true)`);
      return count(c);
    })).toBe(0);
    expect(await as(w.d.users.mgr1.id, A(), async (c) => {
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [w.d.users.payA.id]);
      await c.query(`SELECT set_config('app.user_proof', current_setting('app.tenant_proof'), true)`); // 法人の証明は利用者の証明ではない
      return count(c);
    })).toBe(0);
    // current_user_id() は偽造を NULL にし、正規の利用者IDだけを返す
    expect(await as(w.d.users.mgr1.id, A(), async (c) => (await c.query(`SELECT app_auth.current_user_id() AS u`)).rows[0].u)).toBe(w.d.users.mgr1.id);
    expect(await as(w.d.users.mgr1.id, A(), async (c) => {
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [w.d.users.payA.id]);
      return (await c.query(`SELECT app_auth.current_user_id() AS u`)).rows[0].u;
    })).toBeNull();
    // 書込も同様(本人になりすました UPDATE は0件)
    expect(await as(w.d.users.mgr1.id, A(), async (c) => {
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [w.d.users.uEmp1.id]);
      return (await c.query(`UPDATE employee_private_profiles SET version = version + 1`)).rowCount;
    })).toBe(0);
  });

  it("別ユーザーへの切替: 同一トランザクションで enter_tenant を別の利用者(給与担当)で呼び直せない。別トランザクションで正規に入ったときだけ読める", async () => {
    const r = await as(w.d.users.mgr1.id, A(), async (c) => {
      await c.query("SAVEPOINT sp");
      const e = await c.query(`SELECT app_auth.enter_tenant($1, $2)`, [A(), w.d.users.payA.id]).then(() => null, (x: Error) => x.message);
      await c.query("ROLLBACK TO SAVEPOINT sp");
      return { e, n: await count(c), u: (await c.query(`SELECT app_auth.current_user_id() AS u`)).rows[0].u };
    });
    expect(r.e).toMatch(/user switch/);
    expect(r.n).toBe(0);
    expect(r.u).toBe(w.d.users.mgr1.id);
    // 同じ利用者での再入場は冪等
    expect(await as(w.d.users.payA.id, A(), async (c) => {
      await c.query(`SELECT app_auth.enter_tenant($1, $2)`, [A(), w.d.users.payA.id]);
      return count(c);
    })).toBe(1);
  });

  it("無効化された利用者: 入場後に無効化されると current_user_id が NULL になり0行。既に無効なら入場できない", async () => {
    const c = await rawClient("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [A(), w.d.users.payA.id]);
      expect(await count(c)).toBe(1);
      await admin.user.update({ where: { id: w.d.users.payA.id }, data: { isActive: false } });
      expect(await count(c)).toBe(0);
      expect((await c.query(`SELECT app_auth.current_user_id() AS u`)).rows[0].u).toBeNull();
      await c.query("ROLLBACK");
      await c.query("BEGIN");
      await expect(c.query("SELECT app_auth.enter_tenant($1, $2)", [A(), w.d.users.payA.id])).rejects.toThrow(/user/);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });

  it("system コンテキスト(enter_tenant_system)は利用者なし。バッチが偽の user_id を足しても個人情報は読めず、権限も無い。利用者コンテキストの後に system へは移れない", async () => {
    const b = await rawClient("batch");
    try {
      await b.query("BEGIN");
      await b.query("SELECT app_auth.enter_tenant_system($1)", [A()]);
      expect((await b.query(`SELECT app_auth.current_company_id() AS c`)).rows[0].c).toBe(A());
      await expect(b.query(`SELECT app_auth.current_user_id()`)).rejects.toThrow(/permission denied/); // batch は実行できない
      await b.query("ROLLBACK");
    } finally {
      await b.end();
    }
    // 法人コンテキストが検証済みでも、利用者の証明が空なら current_user_id は NULL(admin ロールで関数を直接確認)
    const a = await rawClient("admin");
    try {
      await a.query("BEGIN");
      await a.query("SELECT app_auth.enter_tenant_system($1)", [A()]);
      await a.query(`SELECT set_config('app.user_id', $1, true)`, [w.d.users.payA.id]);
      expect((await a.query(`SELECT app_auth.current_user_id() AS u`)).rows[0].u).toBeNull();
      expect((await a.query(`SELECT current_setting('app.user_proof', true) AS p`)).rows[0].p).toBe("");
      await a.query("ROLLBACK");
      // 利用者コンテキストの後の system 入場は拒否(admin はテーブル所有者で関数の実行権限がある)
      await a.query("BEGIN");
      await a.query("SELECT app_auth.enter_tenant($1, $2)", [A(), w.d.users.payA.id]);
      await expect(a.query("SELECT app_auth.enter_tenant_system($1)", [A()])).rejects.toThrow(/system context/);
      await a.query("ROLLBACK");
    } finally {
      await a.end();
    }
  });

  it("関数の権限: user_proof は誰にも実行不可(PUBLICも)、current_user_id は talmo_app だけ。SECURITY DEFINER は search_path 固定", async () => {
    for (const role of ["app", "batch"] as const) {
      const c = await rawClient(role);
      try {
        await expect(c.query(`SELECT app_auth.user_proof($1, $2)`, [A(), w.d.users.payA.id])).rejects.toThrow(/permission denied/);
      } finally {
        await c.end();
      }
    }
    const a = await rawClient("admin");
    try {
      const rows = (await a.query(`
        SELECT p.proname, p.prosecdef, p.proconfig, p.proacl::text AS acl,
               has_function_privilege('talmo_app', p.oid, 'EXECUTE') AS app_x, has_function_privilege('talmo_batch', p.oid, 'EXECUTE') AS batch_x,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public_x
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app_auth' AND p.proname IN ('user_proof', 'current_user_id', 'enter_tenant', 'enter_tenant_system')`)).rows;
      const by = Object.fromEntries(rows.map((r) => [r.proname, r]));
      for (const r of rows) {
        expect(r.prosecdef, r.proname).toBe(true);
        expect((r.proconfig ?? []).join(","), r.proname).toMatch(/search_path=pg_catalog$/);
        expect(r.public_x, r.proname).toBe(false);
      }
      expect([by.user_proof.app_x, by.user_proof.batch_x]).toEqual([false, false]);
      expect([by.current_user_id.app_x, by.current_user_id.batch_x]).toEqual([true, false]);
      expect([by.enter_tenant.app_x, by.enter_tenant.batch_x]).toEqual([true, true]);
      expect([by.enter_tenant_system.app_x, by.enter_tenant_system.batch_x]).toEqual([false, true]);
      // ポリシーは app.user_id を直接参照しない(検証済みの current_user_id だけ)
      const pol = (await a.query(`SELECT polqual::text, polwithcheck::text FROM pg_policy WHERE polrelid = 'public.employee_private_profiles'::regclass`)).rows;
      expect(pol.length).toBe(3);
      for (const r of pol) expect(`${r.polqual}${r.polwithcheck}`).not.toMatch(/current_setting|app\.user_id/);
    } finally {
      await a.end();
    }
  });

  it("バッチロールは個人情報の表に触れない", async () => {
    const c = await rawClient("batch");
    try {
      await expect(c.query(`SELECT count(*) FROM employee_private_profiles`)).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });

  it("管理ロールで直接操作しても、不変条件をDBが守る(別法人の従業員・companyId/employeeId変更・版の飛ばし・平文保存・重複)", async () => {
    const run = (sql: string, p: unknown[] = []) => admin.$executeRawUnsafe(sql, ...p);
    const good = "v1." + "A".repeat(16) + "." + "A".repeat(22) + ".AAAAAAAAAAAA";
    // 別法人の従業員を自法人の行として登録できない(複合外部キー)
    await expect(run(`INSERT INTO employee_private_profiles (id, "companyId", "employeeId", "encryptedPayload", "keyVersion", "updatedAt") VALUES ('y1', '${A()}', '${employeeId(w.empB)}', '${good}', 1, now())`)).rejects.toThrow(/foreign key|violates/i);
    // 1従業員1件
    await expect(run(`INSERT INTO employee_private_profiles (id, "companyId", "employeeId", "encryptedPayload", "keyVersion", "updatedAt") VALUES ('y2', '${A()}', '${employeeId(w.emp1)}', '${good}', 1, now())`)).rejects.toThrow(/unique|duplicate/i);
    // 平文・空の companyId
    await expect(run(`INSERT INTO employee_private_profiles (id, "companyId", "employeeId", "encryptedPayload", "keyVersion", "updatedAt") VALUES ('y3', '${A()}', '${employeeId(w.emp2)}', '{"name":"平文"}', 1, now())`)).rejects.toThrow(/payload_format/);
    await expect(run(`INSERT INTO employee_private_profiles (id, "companyId", "employeeId", "encryptedPayload", "keyVersion", "updatedAt") VALUES ('y4', '', '${employeeId(w.emp2)}', '${good}', 1, now())`)).rejects.toThrow(/company_nonempty|foreign key/i);
    // 不変条件
    await expect(run(`UPDATE employee_private_profiles SET "companyId" = '${w.d.companyB.id}' WHERE "employeeId" = '${employeeId(w.emp1)}'`)).rejects.toThrow(/immutable|foreign key/i);
    await expect(run(`UPDATE employee_private_profiles SET "employeeId" = '${employeeId(w.emp2)}', version = version + 1 WHERE "employeeId" = '${employeeId(w.emp1)}'`)).rejects.toThrow(/immutable/);
    await expect(run(`UPDATE employee_private_profiles SET version = version + 5 WHERE "employeeId" = '${employeeId(w.emp1)}'`)).rejects.toThrow(/exactly 1/);
    await expect(run(`UPDATE employee_private_profiles SET version = version WHERE "employeeId" = '${employeeId(w.emp1)}'`)).rejects.toThrow(/exactly 1/);
    expect(await admin.employeePrivateProfile.count()).toBe(2);
  });
});

describe("キャッシュ防止・セキュリティヘッダー", () => {
  it("APIは no-store/private と nosniff を全応答に付け、POSTは同一オリジンだけ", () => {
    const src = fs.readFileSync("src/app/api/talmo/[...path]/route.ts", "utf8");
    expect(src).toContain('"Cache-Control": "no-store, private"');
    expect(src).toContain('"X-Content-Type-Options": "nosniff"');
    expect(src).toContain("isSameOriginRequest(request.headers)");
    expect(src).not.toMatch(/"Cache-Control": "no-store"[^,]/);
  });
  it("next.config: CSP(frame-ancestors none)・Referrer-Policy・Permissions-Policy。画面とAPIは no-store", async () => {
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === "/:path*")!.headers;
    const get = (k: string) => all.find((h) => h.key === k)?.value ?? "";
    expect(get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(get("Content-Security-Policy")).toContain("object-src 'none'");
    expect(get("Referrer-Policy")).toBe("no-referrer");
    expect(get("Permissions-Policy")).toContain("camera=()");
    expect(get("X-Content-Type-Options")).toBe("nosniff");
    expect(all.some((h) => h.key === "Strict-Transport-Security")).toBe(process.env.NODE_ENV === "production"); // HSTS は本番(HTTPS)だけ
    for (const s of ["/talmo/:path*", "/api/:path*"]) expect(rules.find((r) => r.source === s)!.headers).toContainEqual({ key: "Cache-Control", value: "no-store, private" });
  });
  it("画面・状態管理に localStorage / sessionStorage を使わない", () => {
    for (const f of ["src/app/(talmo)/talmo/employee/private-profile-panel.tsx", "src/app/(talmo)/talmo/payroll/private-profiles-panel.tsx"]) {
      const code = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""); // コメントを除いたコード
      expect(code).not.toMatch(/localStorage|sessionStorage|console\.(log|error|warn)/);
    }
  });
});

describe("ホームの入力状況(employee/private-profile/status): 状態だけで、値を返さない", () => {
  it("未登録は全項目が未。保存後は済になり、住所・口座番号・氏名などの値は応答に一切含まれない", async () => {
    const none = json(await call(w.emp1, "GET", "employee/private-profile/status"));
    expect(none).toMatchObject({ applicable: true, exists: false, version: 0, complete: false, bankAccountConfigured: false });
    expect(none.items.map((i: { key: string; done: boolean }) => [i.key, i.done])).toEqual([["identity", false], ["station", false], ["bank", false]]);

    await save(w.emp1);
    const done = json(await call(w.emp1, "GET", "employee/private-profile/status"));
    expect(done).toMatchObject({ applicable: true, exists: true, version: 1, complete: true, missing: [], bankAccountConfigured: true });
    expect(done.items.every((i: { done: boolean }) => i.done)).toBe(true);
    const text = JSON.stringify(done);
    for (const s of [ACCT, "8765", ADDR, "試験 一郎", "ichiro@example.com", "0312345678", "試験銀行", "東京"]) expect(text).not.toContain(s);
  });

  it("一部だけ入力済みなら、未入力の項目だけが未になる(任意項目の建物名・路線名は判定に使わない)", async () => {
    await save(w.emp1, { accountNumber: "", bankCode: "", bankName: "", branchCode: "", branchName: "", accountType: "", accountHolderKana: "", stationName: "", building: "", lineName: "" });
    const s = json(await call(w.emp1, "GET", "employee/private-profile/status"));
    expect(s.items.filter((i: { done: boolean }) => !i.done).map((i: { key: string }) => i.key)).toEqual(["station", "bank"]);
    expect(s.bankAccountConfigured).toBe(false);
    expect(s.complete).toBe(false);
  });

  it("本人の分だけ。別の従業員の保存は影響せず、従業員との紐付けがない利用者は applicable=false(未登録とは扱わない)", async () => {
    await save(w.emp2);
    expect(json(await call(w.emp1, "GET", "employee/private-profile/status"))).toMatchObject({ exists: false });
    expect(json(await call(w.emp2, "GET", "employee/private-profile/status"))).toMatchObject({ exists: true });
    const unlinked = { ...w.mgr1, employeeId: null } as unknown as Actor;
    expect(json(await call(unlinked, "GET", "employee/private-profile/status"))).toEqual({ applicable: false });
    // 店長は給与担当用の一覧を呼べない(従来どおり)
    expect((await failure(call(w.mgr1, "GET", "payroll/private-profiles"))).status).toBe(403);
  });

  it("ホーム・個人ページの画面コードは localStorage / sessionStorage を使わず、打刻・認証のキャッシュ(サービスワーカー)を持たない", () => {
    for (const f of ["src/app/(talmo)/talmo/employee/employee-home.tsx", "src/app/(talmo)/talmo/employee/employee-app.tsx"]) {
      const code = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, f).not.toMatch(/localStorage|sessionStorage|serviceWorker|console\.(log|error|warn)/);
    }
    expect(fs.existsSync("public/sw.js")).toBe(false);
    const manifest = fs.readFileSync("src/app/manifest.ts", "utf8");
    expect(manifest).toContain('display: "standalone"');
    expect(manifest).toContain('start_url: "/talmo/employee"');
  });
});
