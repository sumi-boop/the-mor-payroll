import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { PrismaBetterSQLite3 } from "@prisma/adapter-better-sqlite3";

const testDbPath = path.join(process.cwd(), "prisma", "test.db");

const adapter = new PrismaBetterSQLite3({ url: testDbPath });
export const testPrisma = new PrismaClient({ adapter });

/** 各テスト間でテーブルを空にする(外部キー制約を考慮した削除順) */
export async function resetDb() {
  // TALMO(子テーブルから順に削除)
  await testPrisma.payrollOutput.deleteMany();
  await testPrisma.payrollRunLine.deleteMany();
  await testPrisma.payrollRun.deleteMany();
  await testPrisma.deductionDecision.deleteMany();
  await testPrisma.monthlyOvertimeInput.deleteMany();
  await testPrisma.payTerm.deleteMany();
  await testPrisma.attendanceRecord.deleteMany();
  await testPrisma.attendanceClose.deleteMany();
  await testPrisma.attendanceCorrection.deleteMany();
  await testPrisma.timeEvent.deleteMany();
  await testPrisma.shiftChangeLog.deleteMany();
  await testPrisma.shiftPublication.deleteMany();
  await testPrisma.shiftAssignment.deleteMany();
  await testPrisma.shiftPreference.deleteMany();
  await testPrisma.shiftPeriod.deleteMany();
  await testPrisma.fixedShift.deleteMany();
  await testPrisma.employeeStore.deleteMany();
  await testPrisma.storeManager.deleteMany();
  await testPrisma.holidayDate.deleteMany();
  await testPrisma.payRule.deleteMany();
  // 旧給与アプリ
  await testPrisma.payrollSnapshot.deleteMany();
  await testPrisma.payrollRecord.deleteMany();
  await testPrisma.monthlyDeduction.deleteMany();
  await testPrisma.payrollImport.deleteMany();
  await testPrisma.auditLog.deleteMany();
  await testPrisma.user.deleteMany();
  await testPrisma.employee.deleteMany();
  await testPrisma.store.deleteMany();
  await testPrisma.company.deleteMany();
}
