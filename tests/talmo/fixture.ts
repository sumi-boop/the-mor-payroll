import { appPrisma, testPrisma, resetDb, disconnectAll } from "../testDb";
import { seedDemo, seedDemoBankProfiles, type Demo } from "@/lib/talmo/demoData";
import { randomBytes } from "node:crypto";
import { loadActor, type Actor } from "@/lib/talmo/authz";
import { punch } from "@/lib/talmo/services/punch";
import { addDays, parseJst } from "@/lib/talmo/time";

/** サービス・API・repository を呼ぶ接続。アプリ通常ロール(talmo_app)なのでRLSが効く */
export const db = appPrisma;
/** 試験データの投入・削除・結果の直接確認用。管理ロールでRLSの対象外。サービスには渡さない */
export const admin = testPrisma;
export { disconnectAll };
export const MONTH = "2026-12";
export const PAY_DATE = "2026-12-25";

export type World = {
  d: Demo;
  emp1: Actor; emp2: Actor; emp3: Actor; emp4: Actor; empB: Actor;
  mgr1: Actor; mgr2: Actor; mgrB: Actor;
  payA: Actor; payB: Actor;
};

/**
 * 給与の振込先は本人の暗号化口座が唯一の原本なので、試験の既定では全従業員に架空の暗号化口座を登録する。
 * 鍵は試験専用の使い捨て(実行ごとに生成。既に設定されていればそれを使う)。未登録の試験は skipBank で除く。
 */
export async function freshWorld(opts: { skipBank?: boolean } = {}): Promise<World> {
  await resetDb();
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
  const d = await seedDemo(admin);
  if (!opts.skipBank) await seedDemoBankProfiles(admin, d);
  const a = (id: string) => loadActor(db, id);
  return {
    d,
    emp1: await a(d.users.uEmp1.id), emp2: await a(d.users.uEmp2.id), emp3: await a(d.users.uEmp3.id),
    emp4: await a(d.users.uEmp4.id), empB: await a(d.users.uEmpB.id),
    mgr1: await a(d.users.mgr1.id), mgr2: await a(d.users.mgr2.id), mgrB: await a(d.users.mgrB.id),
    payA: await a(d.users.payA.id), payB: await a(d.users.payB.id),
  };
}

let seq = 0;
export const key = () => `req-${Date.now()}-${++seq}-abcdef`;

/** 打刻1勤務(出勤→休憩→退勤)。outDate省略時は同日。日またぎは outDate を翌日にする */
export async function workShift(
  actor: Actor,
  storeId: string,
  date: string,
  inTime: string,
  outTime: string,
  opts: { breakStart?: string; breakEnd?: string; outDate?: string; noOut?: boolean } = {}
) {
  await punch(db, actor, { type: "clock_in", requestKey: key(), storeId }, parseJst(date, inTime));
  if (opts.breakStart && opts.breakEnd) {
    await punch(db, actor, { type: "break_start", requestKey: key() }, parseJst(date, opts.breakStart));
    await punch(db, actor, { type: "break_end", requestKey: key() }, parseJst(date, opts.breakEnd));
  }
  if (!opts.noOut) {
    await punch(db, actor, { type: "clock_out", requestKey: key() }, parseJst(opts.outDate ?? date, outTime));
  }
}

export { addDays };
