/**
 * 給与の振込先。原本は本人の暗号化口座(EmployeePrivateProfile)だけ。Employee.bankInfo(平文の手入力)は新しい給与経路では使わない。
 *
 * - 給与計算・確定: 同法人・本人の EmployeePrivateProfile を復号して口座がそろっているか検証する(readBank)。
 * - 確定: その時点の口座を、明細(PayrollRunLine)ごとに暗号化スナップショットにする(sealBank)。AAD に companyId / employeeId / runLineId / 鍵版を含む。
 *   本人があとで口座を変えても確定版は変わらない。平文の完全な口座番号は PayrollRunLine にも、ログにも、通常のレスポンスにも出さない。
 * - 振込一覧: 確定版のスナップショットを必要なときだけ復号する(openBank)。
 * - 鍵の設定不備は 503(fail closed。暗号化も復号もしない)。復号できない行は「読み出せない」として確定をblockingする。
 */
import { HttpError } from "../authz";
import { tenantDb } from "../tenant";
import type { Db } from "../authz";
import { PiiCryptoError, decryptPii, encryptPii } from "../pii";
import { type BankDetails, bankOfStored } from "../privateProfile";
import { mapCrypto } from "./privateProfile";

export type BankSource = { companyId: string; employeeId: string; encryptedPayload: string; keyVersion: number; version: number };

export type BankStatus =
  | { state: "ok"; bank: BankDetails; profileVersion: number }
  | { state: "missing" } // 本人が未登録、または口座情報が不完全
  | { state: "unreadable" }; // 暗号文を復号できない(改ざん・誤鍵・別行のコピー)

/** 給与の対象者の暗号化口座(暗号文と版)。復号はしない。給与担当の接続でないとRLSで0行になる */
export async function loadBankSources(db: Db, companyId: string, employeeIds: string[]): Promise<Map<string, BankSource>> {
  if (employeeIds.length === 0) return new Map();
  const rows = await tenantDb(db, { companyId }).privateProfiles.bankSources(employeeIds);
  return new Map(rows.map((r) => [r.employeeId, r]));
}

/**
 * 暗号化口座を復号し、振込先としてそろっているか検証する。行が無い・口座が不完全なら missing。
 * 鍵の設定不備は例外(503)で止める。復号できない行だけが unreadable。
 */
export function readBank(src: BankSource | undefined): BankStatus {
  if (!src) return { state: "missing" };
  let plain: unknown;
  try {
    plain = decryptPii(src.encryptedPayload, src.keyVersion, { companyId: src.companyId, employeeId: src.employeeId });
  } catch (e) {
    if (e instanceof PiiCryptoError && e.kind === "decrypt") return { state: "unreadable" };
    return mapCrypto(e);
  }
  const bank = bankOfStored(plain);
  return bank ? { state: "ok", bank, profileVersion: src.version } : { state: "missing" };
}

export async function resolveBanks(db: Db, companyId: string, employeeIds: string[]): Promise<Map<string, BankStatus>> {
  const sources = await loadBankSources(db, companyId, employeeIds);
  return new Map(employeeIds.map((id) => [id, readBank(sources.get(id))]));
}

/** 確定時点の口座を、明細(runLineId)に結び付けて暗号化する。鍵の不備は例外(fail closed) */
export function sealBank(bank: BankDetails, bind: { companyId: string; employeeId: string; runLineId: string }): { encryptedPayload: string; keyVersion: number } {
  try {
    return encryptPii(bank, bind);
  } catch (e) {
    return mapCrypto(e);
  }
}

/** 確定版のスナップショットを復号する。別の明細・法人へコピーされた暗号文、改ざん、鍵なしは例外(口座は返さない) */
export function openBank(row: { companyId: string; employeeId: string; runLineId: string; encryptedPayload: string; keyVersion: number }): BankDetails {
  let plain: unknown;
  try {
    plain = decryptPii(row.encryptedPayload, row.keyVersion, { companyId: row.companyId, employeeId: row.employeeId, runLineId: row.runLineId });
  } catch (e) {
    return mapCrypto(e);
  }
  const bank = bankOfStored(plain);
  if (!bank) throw new HttpError(500, "振込先を読み出せませんでした。管理者へお問い合わせください");
  return bank;
}
