/**
 * リクエスト本文のサイズ制限つき読み取り(メモリ圧迫対策)。
 * request.text()/json()/formData() は本文を全量メモリに載せてから判定するため、使わずにこちらを使う。
 *  1. Content-Length があれば、本文を読む前に検証する(不正値は400、上限超過は413)
 *  2. 本文(ReadableStream)はチャンク単位で読み、累計バイト数(UTF-8のbytes。文字数ではない)が上限を超えた時点で
 *     reader.cancel() して即時413にする。Content-Length が無い/偽りのchunked送信でも上限を超えて確保しない
 */
import { HttpError } from "@/lib/talmo/httpError";

/** 本文の読み取りの失敗(400形式不正・411長さ不明・413超過)。HttpError なので既存のルートの例外処理でそのまま応答になる */
export class BodyReadError extends HttpError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = "BodyReadError";
  }
}

/** 上限超過(413) */
export class BodyLimitError extends BodyReadError {
  constructor(message = "リクエストが大きすぎます") {
    super(413, message);
    this.name = "BodyLimitError";
  }
}

/** 用途別の上限(bytes) */
export const BODY_LIMITS = {
  /** 公開login/招待/パスワード再設定 */
  publicAuth: 4 * 1024,
  /** 定時実行(HMAC) */
  scheduler: 1024,
  /** Stripe webhook(rawのまま署名検証する) */
  stripeWebhook: 512 * 1024,
  /** 2FA(コード・パスワード) */
  twoFactor: 4 * 1024,
  /** パスキー(WebAuthn の応答JSON。attestationObject・authenticatorData を含む) */
  passkey: 32 * 1024,
  /** パスワード変更 */
  passwordChange: 8 * 1024,
  /** checkout(プランIDのみ) */
  checkout: 1024,
  /** TALMO業務API(シフト・申請・勤怠など) */
  talmoApi: 256 * 1024,
  /** 旧API(小さい操作) */
  legacySmall: 16 * 1024,
  /** 旧API(従業員・給与・控除など) */
  legacyStandard: 256 * 1024,
  /** 旧API(取込確定。プレビュー行を含む) */
  legacyImportCommit: 8 * 1024 * 1024,
  /** CSV取込プレビューのmultipart全体(ファイル5MiB + 枠・項目の余裕) */
  importMultipart: 5 * 1024 * 1024 + 64 * 1024,
} as const;

function parseContentLength(request: Request): number | null {
  const raw = request.headers.get("content-length");
  if (raw === null) return null;
  if (!/^\d{1,15}$/.test(raw.trim())) throw new BodyReadError(400, "リクエストの形式が不正です");
  return Number(raw.trim());
}

function assertLimit(maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("maxBytes must be a non-negative integer");
}

/** 本文を最大 maxBytes まで読む。超過は BodyLimitError(413)。本文なしは空のバイト列 */
export async function readBodyBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  assertLimit(maxBytes);
  const declared = parseContentLength(request);
  if (declared !== null && declared > maxBytes) {
    // 本文は読まずに破棄する
    await request.body?.cancel().catch(() => undefined);
    throw new BodyLimitError();
  }
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyLimitError();
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof BodyReadError) throw e;
    throw new BodyReadError(400, "リクエストの形式が不正です"); // 通信の途中切断など
  } finally {
    reader.releaseLock();
  }
  // 宣言より短い本文は(切断・改ざんの可能性があるため)受け付けない
  if (declared !== null && total !== declared) throw new BodyReadError(400, "リクエストの形式が不正です");

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** UTF-8として読む。不正なUTF-8は400 */
export async function readTextBody(request: Request, maxBytes: number): Promise<string> {
  const bytes = await readBodyBytes(request, maxBytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new BodyReadError(400, "リクエストの形式が不正です");
  }
}

/** JSONとして読む。上限超過は413、JSONでなければ400 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<unknown> {
  const text = await readTextBody(request, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new BodyReadError(400, "リクエストの形式が不正です");
  }
}

/**
 * 旧APIルート向け: 不正なJSONは null(従来どおり入力検証で400)、上限超過などは Response を返す。
 * 呼び出し側は `if (!r.ok) return r.response;` で返す。
 */
export async function readJsonOrNull(
  request: Request,
  maxBytes: number
  // 旧ルートは従来 request.json()(any)の結果を直接参照していたため、型を揃える(値は各ルートのzod等で検証)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ ok: true; body: any } | { ok: false; response: Response }> {
  try {
    return { ok: true, body: await readJsonBody(request, maxBytes) };
  } catch (e) {
    if (e instanceof BodyLimitError) {
      return { ok: false, response: Response.json({ error: e.message }, { status: 413, headers: { "Cache-Control": "no-store, private" } }) };
    }
    return { ok: true, body: null };
  }
}

/**
 * multipart/form-data を読む。Content-Length を必須とし(無ければ411相当で拒否)、上限内のときだけ本文を読む。
 * 読んだバイト列から同じヘッダーのRequestを組み直して解析する。
 */
export async function readFormDataBody(request: Request, maxBytes: number): Promise<FormData> {
  if (request.headers.get("content-length") === null) {
    await request.body?.cancel().catch(() => undefined);
    throw new BodyReadError(411, "Content-Length が必要です");
  }
  const bytes = await readBodyBytes(request, maxBytes);
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) throw new BodyReadError(400, "リクエストの形式が不正です");
  try {
    return await new Request("http://localhost/", { method: "POST", headers: { "content-type": contentType }, body: bytes as BodyInit }).formData();
  } catch {
    throw new BodyReadError(400, "フォームの送信内容が不正です");
  }
}
