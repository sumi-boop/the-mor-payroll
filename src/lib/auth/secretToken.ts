/**
 * ワンタイムトークン(招待・パスワード再設定)。
 * - 32 byte(256 bit)の暗号学的乱数を base64url で表す(43文字)。
 * - DBに保存するのは SHA-256 のhash(64桁hex)だけ。トークン自体は高エントロピーなので、ソルトなしの高速hashで十分(総当たり不能)。
 * - トークンはURLのフラグメント(#t=...)でだけ運ぶ。サーバーのログ・Refererには出ない。本文(POST)でAPIへ渡す。
 */
import { createHash, randomBytes } from "node:crypto";

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 形式が正しいトークンだけ hash にする(不正な形式は null。DBへ問い合わせない) */
export function hashIfWellFormed(token: unknown): string | null {
  return typeof token === "string" && TOKEN_RE.test(token) ? hashToken(token) : null;
}
