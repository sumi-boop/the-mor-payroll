/**
 * 契約前の顧客(法人・最初の店舗・最初の給与担当)を発行する運用CLI。手順書: docs/TALMO_CUSTOMER_PROVISIONING.md
 * 既定は事前確認(何も書かない)。適用には --apply と確認値の環境変数 TALMO_CUSTOMER_PROVISION_ACK が必要。メールは送らない。
 *
 *   npm run --silent ops:customer-provision -- --input <chmod 600 のJSON> --url-env <管理接続URLの環境変数名> --expect-host <host> --expect-database <db> [--apply]
 */
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { PROVISION_ACK_ENV, ProvisionError, parseProvisionInput, provisionCustomer } from "./lib/customer-provision";

const FLAGS = ["--input", "--url-env", "--expect-host", "--expect-database"] as const;

function parseArgs(argv: string[]) {
  const values: Partial<Record<(typeof FLAGS)[number], string>> = {};
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if ((FLAGS as readonly string[]).includes(a)) values[a as (typeof FLAGS)[number]] = argv[++i];
    else throw new ProvisionError("未知の引数があります(値は引数に書かず、入力ファイルと環境変数で渡してください)");
  }
  for (const f of FLAGS) if (!values[f]) throw new ProvisionError(`${f} が必要です`);
  return { apply, values: values as Record<(typeof FLAGS)[number], string> };
}

/** 本人の情報が入るため、自分だけが読めるファイルに限る */
function readInput(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    throw new ProvisionError("入力ファイルを開けません");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 8192) throw new ProvisionError("入力ファイルが不正です(8KB以内の通常ファイル)");
    if ((st.mode & 0o077) !== 0) throw new ProvisionError("入力ファイルの権限が緩すぎます(chmod 600 にしてください)");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function main() {
  const { apply, values } = parseArgs(process.argv.slice(2));
  const result = await provisionCustomer({
    url: process.env[values["--url-env"]],
    expectHost: values["--expect-host"],
    expectDatabase: values["--expect-database"],
    apply,
    ack: process.env[PROVISION_ACK_ENV],
    input: parseProvisionInput(readInput(values["--input"])),
  });
  console.log(JSON.stringify(result));
}

main().catch((e) => {
  // ドライバ等の例外文には接続先や値が含まれうるため、固定文とエラーコードだけを出す
  if (e instanceof ProvisionError) console.error(e.message);
  else {
    const code = (e as { code?: unknown })?.code;
    console.error(`失敗しました。何も確定していない可能性があります。事前確認を再実行してください${typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? `(code=${code})` : ""}`);
  }
  process.exit(1);
});
