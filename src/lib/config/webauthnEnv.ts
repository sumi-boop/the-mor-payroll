/**
 * パスキー(WebAuthn)の信頼する RP ID と origin。サーバーの環境変数だけから決める(純粋関数。server-only なし)。
 * リクエストの Host / Origin / Referer ヘッダーからは決して導かない(攻撃者が選べるため)。
 *
 *  - TALMO_WEBAUTHN_RP_ID   : 登録可能なドメイン名(例: talmo.example.jp)。スキーム・ポート・パス・ワイルドカード・IPアドレスは不可。本番は小文字のFQDN
 *  - TALMO_WEBAUTHN_ORIGINS : 許可する origin のカンマ区切り(最大5。例: https://app.talmo.example.jp)。完全一致で照合する。
 *                             各 origin のホストは RP ID と同じか、そのサブドメインであること。本番は https のみ(ローカル開発は http://localhost も可)
 *  - TALMO_WEBAUTHN_RP_NAME : 任意。認証器の画面に出る名称(既定 TALMO。64文字まで)
 * RP_ID と ORIGINS の両方が未設定のときだけ、TALMO_PUBLIC_BASE_URL の https origin から RP ID(ホスト名)と許可 origin(完全一致・その1件)を導く。
 * 片方だけの設定は不正のまま。明示した組が常に優先される。
 * 未設定なら「パスキーは使えない」(fail closed。TOTP と既存アカウントは従来どおり動く)。設定が不正なら使えない扱いにして理由の分類だけを返す(値は返さない)。
 */
export type WebAuthnConfig = { rpId: string; rpName: string; origins: string[] };
export type WebAuthnConfigResult =
  | { ok: true; config: WebAuthnConfig }
  | { ok: false; reason: "unset" | "invalid"; problems: string[] };

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function isProduction(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "production" || env.TALMO_ENV === "production";
}

export function loadWebAuthnConfig(env: NodeJS.ProcessEnv = process.env): WebAuthnConfigResult {
  let rpIdRaw = env.TALMO_WEBAUTHN_RP_ID?.trim();
  let originsRaw = env.TALMO_WEBAUTHN_ORIGINS?.trim();
  if (!rpIdRaw && !originsRaw) {
    // 明示設定が両方とも無いときだけ、信頼済みの TALMO_PUBLIC_BASE_URL(サーバー環境変数)から導く。リクエストヘッダーは使わない
    const base = env.TALMO_PUBLIC_BASE_URL?.trim();
    if (!base) return { ok: false, reason: "unset", problems: [] };
    let u: URL | null = null;
    try {
      u = base.includes(",") || base.includes("*") ? null : new URL(base);
    } catch {
      u = null;
    }
    // 正規の origin と完全一致しないもの(パス・末尾スラッシュ・認証情報・大文字など)は導かずパスキーを無効のままにする。以降は明示設定と同じ厳格な検証を通る
    if (!u || u.origin !== base || u.username || u.password) return { ok: false, reason: "invalid", problems: ["public_base_url_invalid"] };
    rpIdRaw = u.hostname;
    originsRaw = base;
  }
  const production = isProduction(env);
  const problems: string[] = [];

  const rpId = rpIdRaw ?? "";
  if (!rpId) problems.push("rp_id_missing");
  else {
    if (rpId !== rpId.toLowerCase() || !HOST.test(rpId) || IPV4.test(rpId)) problems.push("rp_id_invalid");
    else if (!rpId.includes(".") && !(rpId === "localhost" && !production)) problems.push("rp_id_not_a_domain");
    else if (production && rpId === "localhost") problems.push("rp_id_localhost_in_production");
  }

  const origins: string[] = [];
  if (!originsRaw) problems.push("origins_missing");
  else {
    const parts = originsRaw.split(",").map((s) => s.trim());
    if (parts.length > 5 || parts.some((p) => p === "")) problems.push("origins_invalid");
    else {
      for (const p of parts) {
        let u: URL;
        try {
          u = new URL(p);
        } catch {
          problems.push("origin_invalid");
          continue;
        }
        const local = u.hostname === "localhost";
        const schemeOk = u.protocol === "https:" || (!production && local && u.protocol === "http:");
        // origin は「スキーム://ホスト[:ポート]」の正規形と完全に一致すること(パス・クエリ・認証情報・末尾スラッシュ・ワイルドカードは不可)
        if (!schemeOk || u.origin !== p || p.includes("*") || u.username || u.password) {
          problems.push("origin_not_allowed");
          continue;
        }
        if (rpId && HOST.test(rpId) && !(u.hostname === rpId || u.hostname.endsWith(`.${rpId}`))) {
          problems.push("origin_outside_rp_id");
          continue;
        }
        if (!origins.includes(p)) origins.push(p);
      }
    }
  }

  const rpName = (env.TALMO_WEBAUTHN_RP_NAME ?? "TALMO").trim();
  if (rpName.length < 1 || rpName.length > 64 || /[\u0000-\u001f\u007f]/.test(rpName)) problems.push("rp_name_invalid");

  if (problems.length > 0) return { ok: false, reason: "invalid", problems };
  return { ok: true, config: { rpId, rpName, origins } };
}
