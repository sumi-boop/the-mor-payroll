/**
 * パスキー(WebAuthn)の信頼する RP ID と origin。サーバーの環境変数だけから決める(純粋関数。server-only なし)。
 * リクエストの Host / Origin / Referer ヘッダーからは決して導かない(攻撃者が選べるため)。
 *
 *  - TALMO_WEBAUTHN_RP_ID   : 登録可能なドメイン名(例: talmo.example.jp)。スキーム・ポート・パス・ワイルドカード・IPアドレスは不可。本番は小文字のFQDN
 *  - TALMO_WEBAUTHN_ORIGINS : 許可する origin のカンマ区切り(最大5。例: https://app.talmo.example.jp)。完全一致で照合する。
 *                             各 origin のホストは RP ID と同じか、そのサブドメインであること。本番は https のみ(ローカル開発は http://localhost も可)
 *  - TALMO_WEBAUTHN_RP_NAME : 任意。認証器の画面に出る名称(既定 TALMO。64文字まで)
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
  const rpIdRaw = env.TALMO_WEBAUTHN_RP_ID?.trim();
  const originsRaw = env.TALMO_WEBAUTHN_ORIGINS?.trim();
  if (!rpIdRaw && !originsRaw) return { ok: false, reason: "unset", problems: [] };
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
