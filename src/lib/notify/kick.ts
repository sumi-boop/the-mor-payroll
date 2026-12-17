import "server-only";
import { after } from "next/server";
import { dispatchOutbox } from "./dispatch";

let last = 0;

/** 応答を返した後に、outboxの送信を1回試みる(外部cronを待たずに早く届ける)。リクエストの外・連打では何もしない */
export function kickDispatch(): void {
  try {
    const now = Date.now();
    if (now - last < 3000) return;
    after(async () => {
      try {
        await dispatchOutbox({ limit: 20 });
      } catch {
        // 送信の失敗は配信の状態(DB)に残る。ここでは何も出さない
      }
    });
    last = now; // 予約できたときだけ連打抑制を進める
  } catch {
    // リクエストのスコープ外(試験・スクリプト)
  }
}
