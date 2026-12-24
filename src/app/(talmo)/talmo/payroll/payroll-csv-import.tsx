"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { decodePayrollCsv, MAX_PAYROLL_CSV_BYTES, MAX_PAYROLL_CSV_ROWS, PAYROLL_CSV_TEMPLATE_PATH } from "@/lib/talmo/payrollCsv";
import type { ImportPreview } from "@/lib/talmo/services/payrollImport";
import { Field, Section, StateBadge, StatusLine, api, useAction } from "../kit";

/** 条件・控除のCSV一括登録。ファイルを選ぶ → 内容を確認 → 一括登録 */
export function PayrollCsvImport({ month, onSaved }: { month: string; onSaved: () => Promise<void> }) {
  const [file, setFile] = useState<File | null>(null);
  const [csv, setCsv] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const act = useAction();
  const busy = act.phase === "saving";

  async function check() {
    if (!file) return;
    setPreview(null);
    const r = await act.run(async () => {
      if (file.size > MAX_PAYROLL_CSV_BYTES) return { ok: false as const, error: `ファイルが大きすぎます(${MAX_PAYROLL_CSV_BYTES / 1024}KBまで)`, status: 413 };
      // 保存し直したファイルを読めるよう、確認のたびに読み込む
      const bytes = await file.arrayBuffer().catch(() => null);
      const text = bytes && decodePayrollCsv(bytes);
      if (text === null) return { ok: false as const, error: "ファイルを読み込めません。もう一度選び直すか、CSV(UTF-8)で保存してください", status: 400 };
      setCsv(text);
      return api<ImportPreview>("payroll/import/preview", { method: "POST", body: { targetMonth: month, csv: text } });
    }, "内容を確認しました(まだ登録していません)");
    if (r.ok) setPreview(r.data);
  }

  async function commit() {
    if (!preview?.digest) return;
    const r = await act.run(() => api("payroll/import/commit", { method: "POST", body: { targetMonth: month, csv, digest: preview.digest } }), `${month}分を一括登録しました`);
    // 失敗した場合も、確認し直してから登録する
    setPreview(null);
    if (r.ok) {
      setFile(null);
      if (input.current) input.current.value = "";
      await onSaved();
    }
  }

  const overwrites = preview?.rows.reduce((n, r) => n + r.changes.filter((c) => c.overwrite).length, 0) ?? 0;
  return (
    <Section title={`CSVでまとめて登録(${month}分)`}>
      <p className="text-sm">
        <a className="font-medium text-primary underline" href={PAYROLL_CSV_TEMPLATE_PATH} download>入力用CSVテンプレートをダウンロード</a>
      </p>
      <details className="my-2 text-sm">
        <summary className="cursor-pointer font-medium">入力方法</summary>
        <ul className="mt-1 list-disc pl-5 text-muted-foreground">
          <li>1人1行・{MAX_PAYROLL_CSV_ROWS}行まで。見出し行は変えないでください。</li>
          <li>従業員番号は登録どおりに入力します。先頭の0が消えないよう、Excelでは列を「文字列」にしてください。</li>
          <li>対象年月は {month} の形式、適用日は {month}-01 の形式です(適用日が空欄なら {month}-01)。Excelが日付の表示に変えた場合も「文字列」に直してください。</li>
          <li>給与区分は「時給」か「月給」。給与を変えないときは、給与区分と給与額の両方を空欄にします。</li>
          <li>控除の空欄は変更しません。0は「確認済み0円」、対象がなければ「適用なし」、金額はカンマなしの整数で入力します。</li>
          <li>通勤手当などは今の設定を引き継ぎます(時給に変える場合、固定残業代と休日労働の時給基準は解除されます)。</li>
        </ul>
      </details>
      <div className="grid items-end gap-2 sm:grid-cols-[1fr_auto]">
        <Field label="CSVファイル" htmlFor="payroll-csv">
          <input ref={input} id="payroll-csv" type="file" accept=".csv,text/csv" disabled={busy} className="min-h-11 w-full min-w-0 text-sm"
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); act.markUnsaved(); }} />
        </Field>
        <Button className="h-11" variant="outline" disabled={!file || busy} onClick={check}>内容を確認</Button>
      </div>
      <StatusLine phase={act.phase} message={act.message} />
      {preview && (
        <div className="text-sm" data-testid="payroll-csv-preview">
          {preview.errors.length > 0 ? (
            <div role="alert" className="rounded-md border border-border p-2 text-error-text">
              <p className="font-semibold">エラーがあるため登録できません(1件も登録していません)</p>
              <ul className="list-disc pl-5">{preview.errors.map((e, i) => <li key={i}>{e.row === null ? "" : `${e.row}行目: `}{e.message}</li>)}</ul>
            </div>
          ) : (
            <p className="font-semibold">{preview.targetMonth}分: {preview.rows.filter((r) => r.changes.length > 0).length}人・{preview.changeCount}項目を登録します(うち上書き{overwrites}項目)</p>
          )}
          <ul className="mt-2 max-h-96 divide-y divide-border overflow-y-auto rounded-md border border-border empty:hidden">
            {preview.rows.map((r) => (
              <li key={r.row} className="px-3 py-2 break-words">
                <p className="font-medium">{r.row}行目 {r.name}({r.employeeNumber}){r.effectiveFrom && <span className="font-normal text-muted-foreground"> 適用日 {r.effectiveFrom}</span>}</p>
                <ul>
                  {r.changes.map((c) => (
                    <li key={c.label} className="flex flex-wrap items-center gap-1">
                      <StateBadge kind={c.overwrite ? "warn" : "info"}>{c.overwrite ? "上書き" : "追加"}</StateBadge>
                      <span>{c.label}: {c.before ?? "未設定"} → <b>{c.after}</b></span>
                    </li>
                  ))}
                </ul>
                {r.warnings.map((w) => <p key={w} className="text-warn-text">注意: {w}</p>)}
              </li>
            ))}
          </ul>
          {preview.digest && <Button className="mt-2 h-11 w-full sm:w-auto" disabled={busy} onClick={commit}>一括登録</Button>}
        </div>
      )}
    </Section>
  );
}
