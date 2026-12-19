/**
 * 動的QR打刻の、DB関数(app_punch.*)の呼び出し口。生SQLを使うのはこのファイルだけ(静的な固定: tests/talmo/phase-b-static.test.ts)。
 *
 * - session_state(セッションID, 時刻): 表示セッションの有効性。停止・期限・開始前・発行者の権限喪失(無効化・役割変更・担当店舗の解除)を、
 *   RLSの外(SECURITY DEFINER)で判定する。打刻の確定(アプリ)と、打刻を書くDBトリガーの両方が同じ関数を使う。
 * - authenticate_display(トークンhash, 時刻): 表示端末のトークンから表示セッションを1件引く。法人コンテキストの前に必要な唯一のRLS越え読取。
 * トークンの原本はDBにもログにも渡さない(hashだけ)。
 */
import type { Prisma, PrismaClient } from "@prisma/client";

export type SessionState = {
  company_id: string;
  store_id: string;
  store_name: string;
  /** 表示セッションの終了時刻(epoch ミリ秒) */
  expires_at_ms: number;
  valid: boolean;
  /** revoked | expired | not_started | issuer_unauthorized | null(有効) */
  reason: string | null;
};
export type DisplayAuth = SessionState & { session_id: string };

export type RawDb = Pick<PrismaClient, "$queryRaw"> | Prisma.TransactionClient;

/** 表示セッションの状態を、時刻 at の時点でDBが判定する。存在しなければ null */
export async function sessionStateAt(db: RawDb, sessionId: string, at: Date): Promise<SessionState | null> {
  const rows = await db.$queryRaw<SessionState[]>`SELECT * FROM app_punch.session_state(${sessionId}, ${at.toISOString()}::timestamptz)`;
  return rows[0] ?? null;
}

/** 表示端末のトークンのhashから、表示セッションと現在の有効性を返す。存在しなければ null */
export async function authenticateDisplay(db: RawDb, tokenHash: string, at: Date): Promise<DisplayAuth | null> {
  const rows = await db.$queryRaw<DisplayAuth[]>`SELECT * FROM app_punch.authenticate_display(${tokenHash}, ${at.toISOString()}::timestamptz)`;
  return rows[0] ?? null;
}
