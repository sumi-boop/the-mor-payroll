/**
 * 試験専用の仮想認証器(ソフトウェアのWebAuthn認証器)。ブラウザの navigator.credentials.create/get の代わりに、
 * サーバーが出した options を受けて、仕様どおりの応答(clientDataJSON・attestationObject(fmt:none)・authenticatorData・ES256署名)を作る。
 * 本番コードでは使わない(署名の検証は本番側が @simplewebauthn/server で行う。ここは検証される側の「正しい/壊した」応答を作るだけ)。
 * 実ブラウザの仮想認証器(CDP WebAuthn)を使う通し試験は scripts/talmo-passkey-browser-e2e.ts。
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

// --- 最小のCBOR(整数・バイト列・文字列・マップだけ) ---
function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  throw new Error("too large");
}
type Cbor = number | Buffer | string | Map<Cbor, Cbor>;
function cbor(v: Cbor): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") { const b = Buffer.from(v, "utf8"); return Buffer.concat([head(3, b.length), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const parts: Buffer[] = [head(5, v.size)];
  for (const [k, x] of v) parts.push(cbor(k), cbor(x));
  return Buffer.concat(parts);
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();
const b64u = (b: Buffer) => b.toString("base64url");
const FROM = (s: string) => Buffer.from(s, "base64url");

export type Tamper = Partial<{
  /** clientDataJSON の origin を差し替える */
  origin: string;
  /** rpIdHash の元になる RP ID を差し替える */
  rpId: string;
  /** ユーザー検証(UVフラグ)を立てない */
  noUserVerification: boolean;
  /** ユーザー存在確認(UPフラグ)を立てない */
  noUserPresence: boolean;
  /** チャレンジを差し替える */
  challenge: string;
  /** 署名を壊す */
  badSignature: boolean;
  /** 署名カウンターを固定値にする */
  counter: number;
  /** clientDataJSON の type を差し替える */
  type: string;
  /** userHandle を差し替える(base64url) */
  userHandle: string;
}>;

export class VirtualAuthenticator {
  readonly credentialId = randomBytes(32);
  private readonly privateKey: KeyObject;
  private readonly cose: Buffer;
  counter = 0;
  /** BE/BS フラグ(同期されるパスキー)にするか */
  multiDevice = false;

  constructor(private readonly origin = "http://localhost:3000", private readonly rpId = "localhost") {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, FROM(jwk.x!)], [-3, FROM(jwk.y!)]]));
  }

  get id() { return b64u(this.credentialId); }

  private flags(t: Tamper, attested: boolean) {
    let f = 0;
    if (!t.noUserPresence) f |= 0x01;
    if (!t.noUserVerification) f |= 0x04;
    if (this.multiDevice) f |= 0x08 | 0x10;
    if (attested) f |= 0x40;
    return f;
  }

  private clientData(type: string, challenge: string, t: Tamper) {
    return Buffer.from(JSON.stringify({ type: t.type ?? type, challenge: t.challenge ?? challenge, origin: t.origin ?? this.origin, crossOrigin: false }), "utf8");
  }

  /** navigator.credentials.create の結果(RegistrationResponseJSON) */
  create(options: { challenge: string; rp: { id?: string } }, t: Tamper = {}) {
    const rpId = t.rpId ?? options.rp.id ?? this.rpId;
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(t.counter ?? this.counter);
    const credLen = Buffer.alloc(2);
    credLen.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([sha256(rpId), Buffer.from([this.flags(t, true)]), counterBuf, Buffer.alloc(16), credLen, this.credentialId, this.cose]);
    const attestationObject = cbor(new Map<Cbor, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key" as const,
      authenticatorAttachment: "platform" as const,
      clientExtensionResults: {},
      response: { clientDataJSON: b64u(this.clientData("webauthn.create", options.challenge, t)), attestationObject: b64u(attestationObject), transports: ["internal"] },
    };
  }

  /** navigator.credentials.get の結果(AuthenticationResponseJSON)。成功のたびにカウンターを進める */
  get(options: { challenge: string; rpId?: string }, userHandleUserId: string | null, t: Tamper = {}) {
    const rpId = t.rpId ?? options.rpId ?? this.rpId;
    if (t.counter === undefined) this.counter += 1;
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(t.counter ?? this.counter);
    const authData = Buffer.concat([sha256(rpId), Buffer.from([this.flags(t, false)]), counterBuf]);
    const clientDataJSON = this.clientData("webauthn.get", options.challenge, t);
    let signature = sign("sha256", Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);
    if (t.badSignature) signature = Buffer.from(signature.map((x, i) => (i === signature.length - 1 ? x ^ 1 : x)));
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key" as const,
      authenticatorAttachment: "platform" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
        ...(t.userHandle !== undefined ? { userHandle: t.userHandle } : userHandleUserId ? { userHandle: b64u(Buffer.from(userHandleUserId, "utf8")) } : {}),
      },
    };
  }
}
