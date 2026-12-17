/**
 * 状態を変える要求(POST)の同一オリジン確認。Cookieは SameSite=Lax だが、その上でOrigin/Hostも見る(多層防御)。
 * - Origin があれば、その host が要求先の host と一致すること。
 * - Origin が無く Sec-Fetch-Site があれば same-origin / none だけ許可する(ブラウザのフォーム・fetchは必ずどちらかを付ける)。
 * - どちらも無い(ブラウザ以外のクライアント)は許可する。Cookieを持つブラウザの攻撃は上の2つで止まる。
 */
export function isSameOriginRequest(headers: { get(name: string): string | null }): boolean {
  const host = (headers.get("x-forwarded-host") ?? headers.get("host") ?? "").split(",")[0].trim().toLowerCase();
  const origin = headers.get("origin");
  if (origin !== null) {
    if (origin === "null") return false;
    try {
      return host !== "" && new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  const site = headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";
  return true;
}
