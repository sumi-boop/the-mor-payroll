/**
 * 先行試験・自動テスト用の架空データ。実在の法人・店舗・人物・口座とは無関係。
 * パスワードは試験専用のダミー値で、本番では使用しない。
 */
import bcrypt from "bcryptjs";
import type { PrismaClient } from "@prisma/client";
import { encryptPii } from "./pii";
import { EMPTY_PROFILE, type ProfilePayload, completenessOf } from "./privateProfile";

export const DEMO_PASSWORD = "Demo-Pass-1234!";

export type Demo = Awaited<ReturnType<typeof seedDemo>>;

export async function seedDemo(db: Pick<PrismaClient, "company" | "store" | "employee" | "employeeStore" | "user" | "storeManager" | "payRule" | "fixedShift">, opts: { realHash?: boolean } = {}) {
  // 自動テストでは速度のためダミーのハッシュ値を使う(ログインしない)
  const hash = opts.realHash ? await bcrypt.hash(DEMO_PASSWORD, 10) : "dummy-hash-not-for-login";
  const bank = (n: string, kana: string) => `ダミー銀行 ダミー支店 普通 000${n} ${kana}`;

  const companyA = await db.company.create({ data: { name: "架空商事(試験用)" } });
  const companyB = await db.company.create({ data: { name: "架空フーズ(試験用)" } });
  const store1 = await db.store.create({ data: { companyId: companyA.id, name: "架空・本店", requiredHeadcount: 2 } });
  const store2 = await db.store.create({ data: { companyId: companyA.id, name: "架空・駅前店", requiredHeadcount: 1 } });
  const storeB = await db.store.create({ data: { companyId: companyB.id, name: "別法人・A店", requiredHeadcount: 1 } });

  const mkEmp = (companyId: string, name: string, no: string, extra: Record<string, unknown> = {}) =>
    db.employee.create({
      data: { companyId, name, nameNormalized: name.replace(/\s/g, ""), employeeNumber: no, bankInfo: bank(no.slice(-3), "シケン"), ...extra },
    });
  // emp1: 時給・本店所属+駅前店応援 / emp2: 時給・社保加入 / emp3: 月給・駅前店 / emp4: 時給・本店
  const emp1 = await mkEmp(companyA.id, "試験 一郎", "T-A001");
  const emp2 = await mkEmp(companyA.id, "試験 二郎", "T-A002", { socialInsurance: true, employmentInsurance: true });
  const emp3 = await mkEmp(companyA.id, "試験 三郎", "T-A003", { payType: "monthly" });
  const emp4 = await mkEmp(companyA.id, "試験 四郎", "T-A004");
  const empB = await mkEmp(companyB.id, "別法人 花子", "T-B001");

  const link = (employeeId: string, storeId: string, kind: string, companyId: string) => db.employeeStore.create({ data: { companyId, employeeId, storeId, kind } });
  await link(emp1.id, store1.id, "primary", companyA.id);
  await link(emp1.id, store2.id, "support", companyA.id);
  await link(emp2.id, store1.id, "primary", companyA.id);
  await link(emp3.id, store2.id, "primary", companyA.id);
  await link(emp4.id, store1.id, "primary", companyA.id);
  await link(empB.id, storeB.id, "primary", companyB.id);

  const mkUser = (loginId: string, name: string, role: string, companyId: string, employeeId?: string) =>
    db.user.create({ data: { loginId, name, passwordHash: hash, role, companyId, employeeId } });
  const uEmp1 = await mkUser("emp-a1", "試験 一郎", "employee", companyA.id, emp1.id);
  const uEmp2 = await mkUser("emp-a2", "試験 二郎", "employee", companyA.id, emp2.id);
  const uEmp3 = await mkUser("emp-a3", "試験 三郎", "employee", companyA.id, emp3.id);
  const uEmp4 = await mkUser("emp-a4", "試験 四郎", "employee", companyA.id, emp4.id);
  const uEmpB = await mkUser("emp-b1", "別法人 花子", "employee", companyB.id, empB.id);
  const mgr1 = await mkUser("mgr-a1", "本店 店長(試験)", "manager", companyA.id);
  const mgr2 = await mkUser("mgr-a2", "駅前店 店長(試験)", "manager", companyA.id);
  const mgrB = await mkUser("mgr-b1", "別法人 店長(試験)", "manager", companyB.id);
  const payA = await mkUser("pay-a", "給与担当A(試験)", "payroll", companyA.id);
  const payB = await mkUser("pay-b", "給与担当B(試験)", "payroll", companyB.id);
  await db.storeManager.create({ data: { companyId: companyA.id, userId: mgr1.id, storeId: store1.id } });
  await db.storeManager.create({ data: { companyId: companyA.id, userId: mgr2.id, storeId: store2.id } });
  await db.storeManager.create({ data: { companyId: companyB.id, userId: mgrB.id, storeId: storeB.id } });

  // 給与計算ルール(架空の試験設定): 週の起算日=月曜、法定休日=毎週日曜、四捨五入・月内の項目ごとに合算後に1回
  for (const [companyId, userId] of [[companyA.id, payA.id], [companyB.id, payB.id]]) {
    await db.payRule.create({
      data: { companyId, weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "round", roundingScope: "month_item", updatedById: userId },
    });
  }

  // 固定勤務: 試験二郎は本店の月曜 10:00-19:00
  await db.fixedShift.create({ data: { companyId: companyA.id, employeeId: emp2.id, storeId: store1.id, weekday: 1, startTime: "10:00", endTime: "19:00" } });

  return {
    companyA, companyB, store1, store2, storeB,
    emp1, emp2, emp3, emp4, empB,
    users: { uEmp1, uEmp2, uEmp3, uEmp4, uEmpB, mgr1, mgr2, mgrB, payA, payB },
  };
}

/**
 * 架空の暗号化口座(EmployeePrivateProfile)を、従業員ごとに登録する。本番の給与の振込先の原本は、この本人の暗号化口座だけ。
 * 暗号鍵(TALMO_PII_ENCRYPTION_KEY_V<n>)が必要(無ければ例外。fail closed)。実在の口座とは無関係なダミー値。
 * Employee.bankInfo(旧デモの平文)は互換のため残るが、新しい給与経路では使われない。
 */
export async function seedDemoBankProfiles(
  db: Pick<PrismaClient, "employeePrivateProfile">,
  demo: Pick<Demo, "emp1" | "emp2" | "emp3" | "emp4" | "empB">,
  opts: { skip?: string[] } = {}
) {
  for (const e of [demo.emp1, demo.emp2, demo.emp3, demo.emp4, demo.empB]) {
    if (opts.skip?.includes(e.id)) continue;
    const payload: ProfilePayload = {
      ...EMPTY_PROFILE,
      name: e.name,
      bankCode: "9999",
      bankName: "ダミー銀行",
      branchCode: "999",
      branchName: "ダミー支店",
      accountType: "ordinary",
      accountNumber: `000${(e.employeeNumber ?? "0000").replace(/\D/g, "").padStart(4, "0").slice(-4)}`,
      accountHolderKana: "シケン",
    };
    const enc = encryptPii(payload, { companyId: e.companyId, employeeId: e.id });
    await db.employeePrivateProfile.create({
      data: { companyId: e.companyId, employeeId: e.id, encryptedPayload: enc.encryptedPayload, keyVersion: enc.keyVersion, completeness: completenessOf(payload) },
    });
  }
}
