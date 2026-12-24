/** 連絡先メール・メールに載せる秘密リンクの暗号化(AES-256-GCM。用途と結び付け先をAADに含める) */
import { decryptBlob, encryptBlob } from "@/lib/talmo/pii";
import { CONTACT_EMAIL_PURPOSE, SECRET_LINK_PURPOSE } from "./dispatch-constants";

export const sealContactEmail = (email: string, companyId: string, employeeId: string) => encryptBlob(email, CONTACT_EMAIL_PURPOSE, [companyId, employeeId]);
export const openContactEmail = (enc: string, keyVersion: number, companyId: string, employeeId: string) =>
  decryptBlob(enc, keyVersion, CONTACT_EMAIL_PURPOSE, [companyId, employeeId]);
/** 秘密リンク(送信までの一時保管)。結び付け先 = 種別 + トークンの行ID(推測不能なUUID。別の行へコピーしても復号できない) */
export const sealSecretLink = (link: string, kind: "account_invitation" | "password_reset" | "recovery_email_confirm", refId: string) =>
  encryptBlob(link, SECRET_LINK_PURPOSE, [kind, refId]);

/** メールアドレスの正規化。空は null、形式不正は undefined */
export function normalizeEmail(raw: string | null | undefined): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  const v = raw.normalize("NFKC").trim().toLowerCase();
  if (v === "") return null;
  if (v.length > 254 || !/^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(v)) return undefined;
  return v;
}
