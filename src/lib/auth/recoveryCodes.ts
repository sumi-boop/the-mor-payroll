/**
 * 回復コード(2FAの認証アプリを失ったときの一回限りのコード)。
 * - 10個・各10文字(紛らわしい文字 0/O/1/I/L を除く31文字から一様に選ぶ。約49.5bit)。表示は XXXXX-XXXXX。
 * - DBには「salt(16 byte)+ scrypt hash」だけを保存する。コード自体は生成直後に一度だけ画面へ返し、以後は復元できない。
 * - 照合は全未使用コードを同じ回数だけ計算し、定数時間で比較する(どのコードに一致したかを処理時間で漏らさない)。
 */
import { randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

export const RECOVERY_CODE_COUNT = 10;
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LEN = 10;
// scrypt: N=2^14, r=8, p=1(約16MB・数十ms)。回復コードは高エントロピーの乱数なので、遅さよりソルトでの個別化を重視する
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

export function generateRecoveryCode(): string {
  let s = "";
  for (let i = 0; i < CODE_LEN; i++) s += ALPHABET[randomInt(ALPHABET.length)]; // randomInt は剰余の偏りなし
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/** 入力を整える(大文字化・空白とハイフン除去)。形式が違えば null */
export function normalizeRecoveryCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.normalize("NFKC").toUpperCase().replace(/[\s-]/g, "");
  return new RegExp(`^[${ALPHABET}]{${CODE_LEN}}$`).test(s) ? s : null;
}

function derive(normalized: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(normalized, salt, 32, SCRYPT, (e, key) => (e ? reject(e) : resolve(key))));
}

export async function hashRecoveryCode(code: string): Promise<{ salt: string; hash: string }> {
  const n = normalizeRecoveryCode(code);
  if (!n) throw new Error("invalid recovery code");
  const salt = randomBytes(16);
  return { salt: salt.toString("hex"), hash: (await derive(n, salt)).toString("hex") };
}

/** 新しい回復コードの一式。plain は画面へ一度だけ返す。rows(salt・hash)だけをDBへ渡す */
export async function generateRecoveryCodeSet(count = RECOVERY_CODE_COUNT): Promise<{ plain: string[]; rows: { salt: string; hash: string }[] }> {
  const plain = new Set<string>();
  while (plain.size < count) plain.add(generateRecoveryCode());
  const list = [...plain];
  const rows: { salt: string; hash: string }[] = [];
  for (const c of list) rows.push(await hashRecoveryCode(c)); // 逐次(メモリのピークを抑える)
  return { plain: list, rows };
}

/** 入力が未使用コードのどれかに一致するか。一致した id を返す。全件を同じ手順で計算する */
export async function matchRecoveryCode(input: unknown, candidates: { id: string; salt: string; codeHash: string }[]): Promise<string | null> {
  const n = normalizeRecoveryCode(input);
  if (!n) return null;
  let matched: string | null = null;
  for (const c of candidates) {
    const got = await derive(n, Buffer.from(c.salt, "hex"));
    const want = Buffer.from(c.codeHash, "hex");
    if (want.length === got.length && timingSafeEqual(got, want)) matched = c.id;
  }
  return matched;
}
