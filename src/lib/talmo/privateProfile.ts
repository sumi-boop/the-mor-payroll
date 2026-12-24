/**
 * 従業員本人の個人情報・振込口座・年末調整基礎情報の入力形式・完了判定・表示用の整形・CSV。
 * 暗号化と保存は pii.ts / services/privateProfile.ts。ここは純粋関数だけ(DB・環境変数に触れない)。
 *
 * 対象外(入力・保存・出力しない): マイナンバー、扶養家族、保険料控除証明書。未知のキーは400で拒否する(strict)。
 */
import { z } from "zod";

/** 全角英数字を半角にそろえ、前後の空白を除く */
const norm = (s: string) => s.normalize("NFKC").trim();
const digits = (s: string) => norm(s).replace(/[\s-]/g, "");

const KATAKANA = /^[ァ-ヶー゛゜・ \u3000]+$/u;
// 口座名義はカナのほか、英大文字・数字・全銀で使える記号を許す(NFKCで半角カナは全角カナになる)
const HOLDER_KANA = /^[ァ-ヶー゛゜・A-Z0-9 \u3000().\-]+$/u;

/** 空文字は「未入力」。入力があれば形式を検証する */
const optional = <T extends z.ZodType<string>>(inner: T) => z.union([z.literal(""), inner]);
const text = (max: number) => z.string().transform(norm).pipe(z.string().max(max));
const req = (max: number) => optional(z.string().transform(norm).pipe(z.string().min(1).max(max)));

const postal = z.string().transform(digits).pipe(optional(z.string().regex(/^\d{7}$/, "郵便番号は7桁の数字で入力してください")));
const phone = z.string().transform(digits).pipe(optional(z.string().regex(/^0\d{9,10}$/, "電話番号は市外局番から10〜11桁の数字で入力してください")));
const kana = z.string().transform(norm).pipe(optional(z.string().max(60).regex(KATAKANA, "全角カナで入力してください")));
const holderKana = z.string().transform(norm).pipe(optional(z.string().max(60).regex(HOLDER_KANA, "口座名義は全角カナ・英大文字・数字で入力してください")));
const birthDate = z.string().transform(norm).pipe(
  optional(
    z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "生年月日の形式が正しくありません").refine((v) => {
      const d = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && v >= "1900-01-01" && v <= new Date().toISOString().slice(0, 10);
    }, "生年月日が正しくありません")
  )
);
const email = z.string().transform(norm).pipe(optional(z.string().max(254).email("メールアドレスの形式が正しくありません")));
const bankCode = z.string().transform(digits).pipe(optional(z.string().regex(/^\d{4}$/, "金融機関コードは4桁の数字です")));
const branchCode = z.string().transform(digits).pipe(optional(z.string().regex(/^\d{3}$/, "支店コードは3桁の数字です")));
const accountNumber = z.string().transform(digits).pipe(optional(z.string().regex(/^\d{4,8}$/, "口座番号は4〜8桁の数字です")));

/** 保存される(暗号化される)内容。口座番号以外は本人へ返す */
export const PROFILE_FIELDS = {
  name: req(60),
  nameKana: kana,
  birthDate,
  postalCode: postal,
  prefecture: req(10),
  city: req(60),
  street: req(100),
  building: text(100),
  currentSameAsResident: z.boolean(),
  currentPostalCode: postal,
  currentPrefecture: req(10),
  currentCity: req(60),
  currentStreet: req(100),
  currentBuilding: text(100),
  lineName: text(60),
  stationName: req(60),
  phone,
  email,
  bankCode,
  bankName: req(60),
  branchCode,
  branchName: req(60),
  accountType: z.enum(["", "ordinary", "checking"]),
  accountNumber,
  accountHolderKana: holderKana,
};

/** 本人の保存リクエスト。strict なので、マイナンバー等の未知のキーは保存されず400になる。法人ID・従業員IDはそもそも受け取らない */
// 電話番号は業務で使わないため、本人の入力欄から外した。旧データ・旧APIとの互換のため、送られてきたときだけ検証して保存する。
// 送られなかった(phone なし)ときは、保存済みの電話番号をそのまま残す(他の項目の保存で消さない)
export const saveProfileInput = z.strictObject({ ...PROFILE_FIELDS, phone: phone.optional(), expectedVersion: z.number().int().min(0).max(1_000_000) });
export type SaveProfileInput = z.infer<typeof saveProfileInput>;

export type ProfilePayload = Omit<SaveProfileInput, "expectedVersion" | "phone"> & { phone: string };
export type ProfileView = Omit<ProfilePayload, "accountNumber"> & { bankAccountLast4: string; bankAccountConfigured: boolean };

export const EMPTY_PROFILE: ProfilePayload = {
  name: "", nameKana: "", birthDate: "", postalCode: "", prefecture: "", city: "", street: "", building: "",
  currentSameAsResident: true, currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "",
  lineName: "", stationName: "", phone: "", email: "", bankCode: "", bankName: "", branchCode: "", branchName: "",
  accountType: "", accountNumber: "", accountHolderKana: "",
};

/** 保存済みの値を(将来の項目追加にも耐えるよう)既定値で補って取り出す */
export function normalizeStored(raw: unknown): ProfilePayload {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...EMPTY_PROFILE };
  for (const k of Object.keys(EMPTY_PROFILE)) if (typeof o[k] === typeof EMPTY_PROFILE[k as keyof ProfilePayload]) out[k] = o[k];
  return out as ProfilePayload;
}

/**
 * 入力完了状況のbitset。1=本人情報 2=住所(任意・入力済みの参考) 4=最寄駅 8=(旧)連絡先(任意) 16=振込口座。
 * 登録完了に必要なのは 1・4・16 だけ。住所(bit 2)は任意で、空のままでも未入力・未完了として扱わない
 * (住民票・現住所とも全項目がそろっているときだけ参考として bit 2 を立てる)。8(旧「電話・メール」)も同様に必須外。
 * 保存済みの旧データは bit 2・8 の有無にかかわらず、必須の3つだけで判定する(ビットの意味・保存値は変えない)。
 */
export const COMPLETENESS_BITS = [
  { bit: 1, key: "identity", label: "氏名・カナ・生年月日" },
  { bit: 4, key: "station", label: "最寄駅" },
  { bit: 16, key: "bank", label: "振込口座" },
] as const;
export const COMPLETE_ALL = 1 | 4 | 16;
/** 保存済みの完了状況(旧データ含む)が「すべて登録済み」か */
export const isComplete = (completeness: number) => (completeness & COMPLETE_ALL) === COMPLETE_ALL;

const filled = (...v: string[]) => v.every((x) => x.length > 0);

// ---------------------------------------------------------------------------
// 振込口座(給与の振込先)。EmployeePrivateProfile の暗号化された口座が唯一の原本。
// ---------------------------------------------------------------------------

/** 給与の振込先として使う口座(確定版の暗号化スナップショットにも、この形で保存される) */
export type BankDetails = {
  bankCode: string;
  bankName: string;
  branchCode: string;
  branchName: string;
  accountType: "ordinary" | "checking";
  accountNumber: string;
  accountHolderKana: string;
};

/** 口座情報がすべてそろっているか(振込先として使える状態か) */
export function hasCompleteBank(p: ProfilePayload): boolean {
  return filled(p.bankCode, p.bankName, p.branchCode, p.branchName, p.accountType, p.accountNumber, p.accountHolderKana);
}

/** 口座がそろっていれば取り出す。そろっていなければ null(給与の確定をblockingする) */
export function bankOf(p: ProfilePayload): BankDetails | null {
  if (!hasCompleteBank(p) || (p.accountType !== "ordinary" && p.accountType !== "checking")) return null;
  return {
    bankCode: p.bankCode, bankName: p.bankName, branchCode: p.branchCode, branchName: p.branchName,
    accountType: p.accountType, accountNumber: p.accountNumber, accountHolderKana: p.accountHolderKana,
  };
}

/** 保存済みの暗号文の復号結果(信頼できない形かもしれない)から口座を取り出す。形が不正なら null */
export function bankOfStored(raw: unknown): BankDetails | null {
  return bankOf(normalizeStored(raw));
}

/** 旧方式の自由記述(Employee.bankInfo の写し)から、5桁以上の数字列を末尾4桁以外マスクする(画面・API応答用) */
export const maskDigitRuns = (t: string) => t.replace(/\d{5,}/g, (m) => `****${m.slice(-4)}`);

export const accountTypeLabel = (t: BankDetails["accountType"] | string) => (t === "ordinary" ? "普通" : t === "checking" ? "当座" : "");

/** 画面用のマスク。口座番号は末尾4桁だけ。名義・コードは出さない */
export function maskedBankLabel(b: BankDetails): string {
  return `${b.bankName} ${b.branchName} ${accountTypeLabel(b.accountType)} ****${last4(b.accountNumber)}`;
}

export function completenessOf(p: ProfilePayload): number {
  let bits = 0;
  if (filled(p.name, p.nameKana, p.birthDate)) bits |= 1;
  const resident = filled(p.postalCode, p.prefecture, p.city, p.street);
  const current = p.currentSameAsResident || filled(p.currentPostalCode, p.currentPrefecture, p.currentCity, p.currentStreet);
  if (resident && current) bits |= 2; // 参考(任意。必須ではない)
  if (filled(p.stationName)) bits |= 4;
  if (filled(p.email)) bits |= 8; // 参考(必須ではない)
  if (hasCompleteBank(p)) bits |= 16;
  return bits;
}

export function missingLabels(completeness: number): string[] {
  return COMPLETENESS_BITS.filter((b) => (completeness & b.bit) === 0).map((b) => b.label);
}

export const last4 = (accountNumber: string) => (accountNumber.length >= 4 ? accountNumber.slice(-4) : "");

/** 本人・画面へ返す形。完全な口座番号は含めない */
export function toView(p: ProfilePayload): ProfileView {
  const { accountNumber, ...rest } = p;
  return { ...rest, bankAccountLast4: last4(accountNumber), bankAccountConfigured: accountNumber.length > 0 };
}

// ---------------------------------------------------------------------------
// CSV(UTF-8 BOM・CRLF)
// ---------------------------------------------------------------------------

/** CSVインジェクション対策: 表計算ソフトが式として解釈しうる先頭文字( = + - @ タブ CR LF )のセルは、先頭に ' を付けて文字列にする */
export function csvCell(value: string): string {
  let v = String(value);
  if (/^[=+\-@\t\r\n]/.test(v)) v = `'${v}`;
  return `"${v.replace(/"/g, '""')}"`;
}

export type ExportRow = { employeeNumber: string; profile: ProfilePayload };

const BASE_HEADER = [
  "従業員番号", "氏名", "氏名カナ", "生年月日",
  "住民票_郵便番号", "住民票_都道府県", "住民票_市区町村", "住民票_町名・番地", "住民票_建物名・部屋番号",
  "現住所は住民票と同じ", "現住所_郵便番号", "現住所_都道府県", "現住所_市区町村", "現住所_町名・番地", "現住所_建物名・部屋番号",
  "最寄駅_路線名", "最寄駅_駅名", "電話番号", "メールアドレス",
];
const BANK_HEADER = ["振込先_金融機関コード", "振込先_金融機関名", "振込先_支店コード", "振込先_支店名", "振込先_口座種別", "振込先_口座番号", "振込先_口座名義カナ"];

export function buildCsv(rows: ExportRow[], opts: { includeBank: boolean }): Buffer {
  const header = opts.includeBank ? [...BASE_HEADER, ...BANK_HEADER] : BASE_HEADER;
  const lines = [header.map(csvCell).join(",")];
  for (const { employeeNumber, profile: p } of rows) {
    const same = p.currentSameAsResident;
    const cells = [
      employeeNumber, p.name, p.nameKana, p.birthDate,
      p.postalCode, p.prefecture, p.city, p.street, p.building,
      same ? "はい" : "いいえ",
      same ? p.postalCode : p.currentPostalCode, same ? p.prefecture : p.currentPrefecture, same ? p.city : p.currentCity,
      same ? p.street : p.currentStreet, same ? p.building : p.currentBuilding,
      p.lineName, p.stationName, p.phone, p.email,
    ];
    if (opts.includeBank) {
      cells.push(p.bankCode, p.bankName, p.branchCode, p.branchName, p.accountType === "ordinary" ? "普通" : p.accountType === "checking" ? "当座" : "", p.accountNumber, p.accountHolderKana);
    }
    lines.push(cells.map(csvCell).join(","));
  }
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join("\r\n") + "\r\n", "utf8")]);
}
