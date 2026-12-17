/**
 * バックアップの暗号化(AES-256-GCM のチャンク形式)と、マニフェストの改ざん検出(HMAC-SHA256)。
 *
 * 形式(.tbk):
 *   ヘッダ(32 byte): "TALMOBK1"(8) | 鍵ID(uint32 BE) | チャンクサイズ(uint32 BE) | ファイルID(16 byte 乱数)
 *   本文: チャンクの繰り返し。各チャンク = 暗号文長(uint32 BE) | 暗号文 | 認証タグ(16 byte)
 *   - ファイルごとの鍵 = HKDF-SHA256(マスター鍵, salt=ファイルID, info="talmo-backup-v1")。同じマスター鍵でもファイルごとに別の鍵になる。
 *   - nonce(12 byte) = ファイルIDの先頭4 byte | チャンク番号(uint64 BE)。
 *   - AAD = ヘッダ | チャンク番号(uint64 BE) | 最終チャンクか(1 byte)。並べ替え・欠落・末尾の切り詰め・別ファイルへの差し替えを検出する。
 *   - 平文は、後続のチャンクの検証が終わるまで(最終チャンクは終端の検証が終わるまで)出力しない。認証されていない平文を下流へ流さない。
 * マスター鍵は TALMO_BACKUP_ENCRYPTION_KEY(32 byteのbase64)。PII鍵・TOTP鍵とは別の鍵にする。
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";

export const MAGIC = Buffer.from("TALMOBK1", "ascii");
export const HEADER_BYTES = 32;
export const TAG_BYTES = 16;
export const DEFAULT_CHUNK = 1 << 20; // 1 MiB
const MAX_CHUNK = 16 << 20;

export class BackupCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupCryptoError";
  }
}

export function parseMasterKey(raw: string | undefined): Buffer {
  if (!raw || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) throw new BackupCryptoError("TALMO_BACKUP_ENCRYPTION_KEY が未設定または形式不正です(32 byteの標準base64)");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new BackupCryptoError("TALMO_BACKUP_ENCRYPTION_KEY が32 byteではありません");
  if (new Set(k).size < 12) throw new BackupCryptoError("TALMO_BACKUP_ENCRYPTION_KEY が弱い値です(乱数で生成してください)");
  return k;
}

const fileKey = (master: Buffer, fileId: Buffer) => Buffer.from(hkdfSync("sha256", master, fileId, "talmo-backup-v1", 32));
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const nonceFor = (fileId: Buffer, index: number) => Buffer.concat([fileId.subarray(0, 4), u64(index)]);
const aadFor = (header: Buffer, index: number, final: boolean) => Buffer.concat([header, u64(index), Buffer.from([final ? 1 : 0])]);

export function makeHeader(keyId: number, chunk: number, fileId: Buffer = randomBytes(16)): Buffer {
  const h = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(h, 0);
  h.writeUInt32BE(keyId, 8);
  h.writeUInt32BE(chunk, 12);
  fileId.copy(h, 16);
  return h;
}

export class EncryptStream extends Transform {
  private buf: Buffer = Buffer.alloc(0);
  private index = 0;
  private readonly header: Buffer;
  private readonly key: Buffer;
  private readonly fileId: Buffer;
  private started = false;
  constructor(master: Buffer, readonly keyId = 1, private readonly chunk = DEFAULT_CHUNK) {
    super();
    if (chunk < 1024 || chunk > MAX_CHUNK) throw new BackupCryptoError("チャンクサイズが範囲外です");
    this.fileId = randomBytes(16);
    this.header = makeHeader(keyId, chunk, this.fileId);
    this.key = fileKey(master, this.fileId);
  }
  private seal(plain: Buffer, final: boolean): Buffer {
    const c = createCipheriv("aes-256-gcm", this.key, nonceFor(this.fileId, this.index), { authTagLength: TAG_BYTES });
    c.setAAD(aadFor(this.header, this.index, final));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(ct.length);
    this.index += 1;
    return Buffer.concat([len, ct, c.getAuthTag()]);
  }
  _transform(data: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    if (!this.started) { this.push(this.header); this.started = true; }
    this.buf = Buffer.concat([this.buf, data]);
    // 後続のデータがあると分かっているときだけ「最終でない」チャンクを出す(ちょうどチャンクサイズで終わる場合も最終チャンクに印を付けるため)
    while (this.buf.length > this.chunk) {
      this.push(this.seal(this.buf.subarray(0, this.chunk), false));
      this.buf = this.buf.subarray(this.chunk);
    }
    cb();
  }
  _flush(cb: TransformCallback) {
    if (!this.started) { this.push(this.header); this.started = true; }
    this.push(this.seal(this.buf, true));
    cb();
  }
}

export class DecryptStream extends Transform {
  private buf: Buffer = Buffer.alloc(0);
  private header: Buffer | null = null;
  private key: Buffer | null = null;
  private fileId: Buffer | null = null;
  private chunk = 0;
  private index = 0;
  private pending: { ct: Buffer; tag: Buffer } | null = null;
  keyId = 0;
  constructor(private readonly master: Buffer) {
    super();
  }
  private open(p: { ct: Buffer; tag: Buffer }, final: boolean): Buffer {
    try {
      const d = createDecipheriv("aes-256-gcm", this.key!, nonceFor(this.fileId!, this.index), { authTagLength: TAG_BYTES });
      d.setAAD(aadFor(this.header!, this.index, final));
      d.setAuthTag(p.tag);
      const plain = Buffer.concat([d.update(p.ct), d.final()]);
      this.index += 1;
      return plain;
    } catch {
      throw new BackupCryptoError("バックアップの復号に失敗しました(鍵の相違・改ざん・破損・途中で切れている可能性があります)");
    }
  }
  _transform(data: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    try {
      this.buf = Buffer.concat([this.buf, data]);
      if (!this.header) {
        if (this.buf.length < HEADER_BYTES) return cb();
        const h = this.buf.subarray(0, HEADER_BYTES);
        if (!h.subarray(0, 8).equals(MAGIC)) throw new BackupCryptoError("バックアップ形式ではありません");
        this.keyId = h.readUInt32BE(8);
        this.chunk = h.readUInt32BE(12);
        if (this.chunk < 1024 || this.chunk > MAX_CHUNK) throw new BackupCryptoError("バックアップのヘッダが不正です");
        this.header = Buffer.from(h);
        this.fileId = Buffer.from(h.subarray(16, 32));
        this.key = fileKey(this.master, this.fileId);
        this.buf = this.buf.subarray(HEADER_BYTES);
      }
      for (;;) {
        if (this.buf.length < 4) break;
        const len = this.buf.readUInt32BE(0);
        if (len > this.chunk) throw new BackupCryptoError("バックアップのチャンクが不正です");
        if (this.buf.length < 4 + len + TAG_BYTES) break;
        const frame = { ct: Buffer.from(this.buf.subarray(4, 4 + len)), tag: Buffer.from(this.buf.subarray(4 + len, 4 + len + TAG_BYTES)) };
        this.buf = this.buf.subarray(4 + len + TAG_BYTES);
        if (this.pending) this.push(this.open(this.pending, false)); // 次のチャンクがある = 直前は最終ではない
        this.pending = frame;
      }
      cb();
    } catch (e) {
      cb(e as Error);
    }
  }
  _flush(cb: TransformCallback) {
    try {
      if (!this.header || this.buf.length !== 0 || !this.pending) throw new BackupCryptoError("バックアップが途中で切れています");
      this.push(this.open(this.pending, true));
      this.pending = null;
      cb();
    } catch (e) {
      cb(e as Error);
    }
  }
}

// ---- マニフェストの改ざん検出 ----
const canonical = (o: unknown): string => JSON.stringify(o, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

export function manifestMac(manifest: Record<string, unknown>, master: Buffer): string {
  const { mac: _ignore, ...rest } = manifest;
  void _ignore;
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "talmo-backup-manifest-v1", 32));
  return createHmac("sha256", key).update(canonical(rest)).digest("hex");
}

export function verifyManifestMac(manifest: Record<string, unknown>, master: Buffer): boolean {
  const got = typeof manifest.mac === "string" ? manifest.mac : "";
  const want = manifestMac(manifest, master);
  return got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
