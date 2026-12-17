"use client";

import { useMemo } from "react";
import qrcode from "qrcode-generator";

/**
 * otpauth URI から、ブラウザの中でQRを描画する(外部のQR生成サービスへは何も送らない。画像URLも作らない)。
 * 外部ライブラリ qrcode-generator(MIT・依存なし)で行列を作り、SVGの path として描く(innerHTMLは使わない)。
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const { size, d } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 4;
    let path = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
      }
    }
    return { size: n + quiet * 2, d: path };
  }, [value]);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} className="h-auto w-full max-w-[16rem] rounded border border-border bg-white" shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
