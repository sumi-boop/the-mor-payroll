#!/usr/bin/env bash
# TALMO 試験証跡の一括取得(ローカルのみ・外部通信なし)
# 実行: bash scripts/talmo-evidence.sh
# 出力: evidence/logs/ (各コマンドの原本ログ・commands.tsv・summary.json)
set -u
cd "$(dirname "$0")/.."
LOG=evidence/logs
rm -rf "$LOG" evidence/browser
mkdir -p "$LOG"
export PRISMA_HIDE_UPDATE_MESSAGE=1 NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1
# ローカル使い捨てPostgreSQL(管理ロール)。環境で指定する。ループバック以外なら各スクリプトが停止する
: "${DATABASE_URL:?DATABASE_URL(ローカルPostgreSQLの管理ロール)を指定してください}"
export DATABASE_URL

SHA_BEFORE=$(git rev-parse HEAD)
DIRTY=$(git status --porcelain | wc -l | tr -d ' ')
echo -e "name\tcommand\tstart_utc\tend_utc\texit_code\tsha" > "$LOG/commands.tsv"
echo "$SHA_BEFORE" > "$LOG/sha_before.txt"
echo "$DIRTY" > "$LOG/worktree_dirty_files_before.txt"

run() { # name, command...
  local name="$1"; shift
  local s e code
  s=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  "$@" > "$LOG/$name.log" 2>&1
  code=$?
  e=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  echo -e "$name\t$*\t$s\t$e\t$code\t$(git rev-parse HEAD)" >> "$LOG/commands.tsv"
  echo "[$code] $name ($s → $e)"
}

run lint npm run lint
run typecheck npm run typecheck
run vitest_all npx vitest run --reporter=default --reporter=json --outputFile.json="$LOG/vitest.json"
run build npm run build
for vp in "390 844" "768 1024" "1440 900"; do
  set -- $vp
  extra=""; [ "$1" = "1440" ] && extra="keyboard"
  run "browser_$1x$2" npx tsx scripts/talmo-browser-e2e.ts "$1" "$2" "evidence/browser/$1x$2" $extra
done

# 旧給与アプリの計算・PDF・CSV取込・確定処理に変更が無いこと
git diff --stat "4b407680a7f056cd4f0a0d32f6a7f2fb3a4d189e" -- src/lib/payroll src/lib/pdf src/lib/csv tests/pdf.test.ts tests/integration src/app/api/payroll/confirm > "$LOG/legacy_core_diff.txt" 2>&1
git diff --stat "4b407680a7f056cd4f0a0d32f6a7f2fb3a4d189e" -- src/app/api > "$LOG/legacy_api_diff_stat.txt" 2>&1

SHA_AFTER=$(git rev-parse HEAD)
echo "$SHA_AFTER" > "$LOG/sha_after.txt"
git status --porcelain | wc -l | tr -d ' ' > "$LOG/worktree_dirty_files_after.txt"
node scripts/talmo-summarize.mjs "$LOG" "$SHA_BEFORE" "$SHA_AFTER"
