/**
 * 論理バックアップ(暗号化・整合性hash・マニフェスト)。既定は dry-run。
 *
 *   npx tsx scripts/talmo-backup.ts --out-dir <絶対パス> [--label <名前>] [--retention-days 35] [--execute]
 *   npx tsx scripts/talmo-backup.ts --list-expired --out-dir <絶対パス>     # 保管期間を過ぎた一覧(削除はしない)
 *
 * 環境変数: TALMO_BACKUP_DATABASE_URL(バックアップ用の管理/所有者ロール。talmo_app は不可。TLS必須) / TALMO_BACKUP_ENCRYPTION_KEY(32 byteのbase64) / TALMO_BACKUP_KEY_ID
 * 出力は .tbk(暗号化)と .tbk.manifest.json(件数・スキーマ版・sha256・HMAC)。平文のダンプはディスクに書かない。接続情報・鍵は出力しない。
 */
import { listExpired, preflight, runBackup } from "./lib/backup";

function arg(name: string, def?: string): string | undefined {
  const a = process.argv.slice(2).find((x) => x.startsWith(`--${name}=`));
  if (a) return a.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : def;
}
const flag = (n: string) => process.argv.includes(`--${n}`);
const KNOWN = new Set(["--out-dir", "--label", "--retention-days", "--execute", "--list-expired"]);

async function main() {
  const bad = process.argv.slice(2).filter((a) => a.startsWith("--") && !KNOWN.has(a.split("=")[0]));
  if (bad.length) throw new Error(`未知の引数: ${bad.map((b) => b.split("=")[0]).join(" ")}`);
  const outDir = arg("out-dir") ?? "";
  if (flag("list-expired")) {
    for (const e of listExpired(outDir)) console.log(`${e.file}\t期限切れ(${e.expiresAt})`);
    return;
  }
  const retentionDays = Number(arg("retention-days", "35"));
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new Error("--retention-days は1〜3650の整数です");
  const label = (arg("label", "manual") ?? "manual").slice(0, 64);
  if (!/^[A-Za-z0-9._-]+$/.test(label)) throw new Error("--label は英数字と . _ - だけです");
  const problems = preflight({ url: process.env.TALMO_BACKUP_DATABASE_URL, outDir, cwd: process.cwd(), env: process.env });
  if (problems.length) {
    for (const p of problems) console.error(`[NG] ${p}`);
    process.exit(2);
  }
  if (!flag("execute")) {
    console.log("dry-run: 事前確認はすべて通りました。--execute を付けると、暗号化バックアップを作成します(何も書いていません)");
    return;
  }
  const r = await runBackup({ url: process.env.TALMO_BACKUP_DATABASE_URL!, outDir, label, retentionDays, env: process.env });
  console.log(`作成しました: ${r.file}`);
  console.log(`マニフェスト: ${r.manifestFile}`);
  console.log(`暗号化後 ${r.manifest.encrypted.bytes} byte / sha256=${r.manifest.encrypted.sha256} / 保管期限 ${r.manifest.expiresAt}`);
  console.log("次の作業: ①別の保管先へコピー(.tbk と マニフェストの2つ) ②保管先で sha256 を再確認 ③復元リハーサル(scripts/talmo-restore-rehearsal.ts)");
}

main().catch((e) => {
  console.error(`[backup] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
