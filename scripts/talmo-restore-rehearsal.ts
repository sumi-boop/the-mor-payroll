/**
 * 復元リハーサル(破壊を伴わない)。暗号化バックアップを、本番とは別のサーバーの新規の一時DBへ復元して検証する。
 *
 *   npx tsx scripts/talmo-restore-rehearsal.ts --backup <.tbk> [--verify-only] [--cleanup] [--report <出力先>]
 *
 *   --verify-only : 復元せず、マニフェストHMAC・暗号化ファイルsha256・復号(全チャンクの認証タグ)と平文hashだけを確認する
 *   --cleanup     : 検証後に、この実行で作った一時DBを削除する(付けなければ削除しない。削除コマンドを表示する)
 *   --report      : 結果(JSON。個人情報・鍵・接続情報なし)の保存先(新規ファイル・0600)
 *
 * 環境変数: TALMO_REHEARSAL_ADMIN_URL(復元先サーバーの管理ロール。本番とは別のサーバー。TLS必須) / TALMO_BACKUP_ENCRYPTION_KEY /
 *           復号サンプル用に TALMO_PII_ENCRYPTION_KEY_V<n>・TALMO_TOTP_ENCRYPTION_KEY_V<n>(無い項目は skipped=確認不能として未完了扱い)
 * 終了コード: 0=全項目OK / 1=失敗あり / 2=使い方・事前確認の誤り / 3=未完了(確認できなかった項目あり)
 */
import fs from "node:fs";
import { cleanupTempDb, runRehearsal } from "./lib/restore-rehearsal";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const val = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const KNOWN = new Set(["--backup", "--verify-only", "--cleanup", "--report"]);

async function main() {
  const bad = args.filter((a) => a.startsWith("--") && !KNOWN.has(a));
  if (bad.length) { console.error(`未知の引数: ${bad.join(" ")}`); process.exit(2); }
  const backup = val("backup");
  if (!backup || !fs.existsSync(backup)) { console.error("--backup に暗号化バックアップ(.tbk)のパスを指定してください"); process.exit(2); }
  const r = await runRehearsal({ backupFile: backup, env: process.env, verifyOnly: flag("verify-only") });
  if (flag("cleanup") && r.tempDatabase && process.env.TALMO_REHEARSAL_ADMIN_URL) await cleanupTempDb(process.env.TALMO_REHEARSAL_ADMIN_URL, process.env, r);
  for (const c of r.checks) console.log(`[${c.status === "pass" ? "OK" : c.status === "fail" ? "NG" : "未確認"}] ${c.name}: ${c.detail}`);
  if (r.tempDatabase) console.log(r.cleanedUp ? `一時DB ${r.tempDatabase} を削除しました` : `一時DB ${r.tempDatabase} は残しています(確認後、--cleanup 付きの再実行か、復元先サーバーで DROP DATABASE してください)`);
  console.log(`結果: ${r.outcome === "pass" ? "全項目OK" : r.outcome === "fail" ? "失敗あり" : "未完了(確認できなかった項目あり)"}`);
  const rep = val("report");
  if (rep) fs.writeFileSync(rep, JSON.stringify(r, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  process.exit(r.outcome === "pass" ? 0 : r.outcome === "fail" ? 1 : 3);
}
main().catch((e) => {
  console.error(`[restore-rehearsal] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(2);
});
