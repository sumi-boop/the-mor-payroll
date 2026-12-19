/**
 * ログイン後に戻る先(next)の検証。同一オリジンの相対パス(+クエリ)だけを通す。
 * フラグメント(#...)は受けない(QR等のトークンはフラグメントで運ぶため、サーバー側の値には一切含めない)。
 * /login と /api/ は戻り先にしない(ログインの切替ループ・APIへの誘導を避ける)。
 */
export function safeRelativeNext(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.includes("#")) return null;
  // 制御文字(改行を含む)・空白は拒否
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return null;
  let u: URL;
  try {
    u = new URL(value, "http://relative.invalid");
  } catch {
    return null;
  }
  if (u.origin !== "http://relative.invalid") return null;
  const p = u.pathname;
  if (p === "/login" || p.startsWith("/login/") || p === "/api" || p.startsWith("/api/")) return null;
  const out = p + u.search;
  // 正規化(/./ や /../ の解決)の結果が「//host」(スキーム相対URL)になる入力(例: /.//evil.example)は通さない
  if (!out.startsWith("/") || out.startsWith("//") || out.includes("\\")) return null;
  return out;
}
