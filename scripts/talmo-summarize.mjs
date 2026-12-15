// vitest JSON から 22ケース / T01〜T06 / 既存回帰 のケース数を分けて集計する
import fs from "node:fs";
import path from "node:path";
const [dir, before, after] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(path.join(dir, "vitest.json"), "utf8"));
const groups = { "22ケース(tests/talmo/cases22)": { pass: 0, fail: 0, skip: 0, files: 0, cases: new Set() }, "T01〜T06(calc-t01-t06 純粋関数 + t01-t06-db 給与期間DB)": { pass: 0, fail: 0, skip: 0, files: 0, cases: new Set() }, "既存回帰(上記以外)": { pass: 0, fail: 0, skip: 0, files: 0, cases: new Set() } };
for (const f of j.testResults) {
  const g = f.name.includes("tests/talmo/cases22") ? "22ケース(tests/talmo/cases22)" : (f.name.includes("tests/talmo/calc-t01-t06") || f.name.includes("tests/talmo/t01-t06-db")) ? "T01〜T06(calc-t01-t06 純粋関数 + t01-t06-db 給与期間DB)" : "既存回帰(上記以外)";
  groups[g].files++;
  for (const t of f.assertionResults) {
    if (t.status === "passed") groups[g].pass++;
    else if (t.status === "failed") groups[g].fail++;
    else groups[g].skip++;
    const m = /^(C\d\d|T0\d)\b/.exec(t.ancestorTitles?.[0] ?? "");
    if (m) groups[g].cases.add(m[1]);
  }
}
const commands = fs.readFileSync(path.join(dir, "commands.tsv"), "utf8").trim().split("\n").slice(1).map((l) => { const [name, command, start, end, code, sha] = l.split("\t"); return { name, command, start_utc: start, end_utc: end, exit_code: Number(code), sha }; });
const out = {
  sha_before: before, sha_after: after, sha_unchanged: before === after,
  worktree_dirty_before: fs.readFileSync(path.join(dir, "worktree_dirty_files_before.txt"), "utf8").trim(),
  worktree_dirty_after: fs.readFileSync(path.join(dir, "worktree_dirty_files_after.txt"), "utf8").trim(),
  vitest_total: { passed: j.numPassedTests, failed: j.numFailedTests, pending: j.numPendingTests, files: j.numTotalTestSuites !== undefined ? j.testResults.length : 0 },
  groups: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, { files: v.files, tests_passed: v.pass, tests_failed: v.fail, tests_skipped: v.skip, case_ids: [...v.cases].sort() }])),
  commands,
};
fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(commands.some((c) => c.exit_code !== 0) || before !== after ? 1 : 0);
