"use client";

import { useEffect, useRef, useState } from "react";

/**
 * URLのフラグメント(#t=<トークン>)からトークンを取り出し、すぐにアドレスバーから消す。
 * フラグメントはブラウザからサーバーへ送られず(アクセスログ・Refererに出ない)、履歴にも残らないよう置き換える。
 * 取り出したトークンは画面のメモリ内にだけ持ち、APIへは本文(POST)で渡す。
 * undefined = 読み込み前 / null = トークンなし
 */
export function useFragmentToken(): string | null | undefined {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  // 開発時のStrictModeはeffectを2回実行する。2回目はURLが空なので、1回目に取り出した値をrefに保持して使う
  const taken = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (taken.current === undefined) {
      const m = /(?:^#|&)t=([A-Za-z0-9_-]{20,100})/.exec(window.location.hash);
      taken.current = m ? m[1] : null;
      if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
    }
    setToken(taken.current);
  }, []);
  return token;
}

export const fieldCls = "h-12 text-base"; // スマホで拡大されない16px・押しやすい高さ
