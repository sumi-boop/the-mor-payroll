"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, dayLabel, useAction } from "../kit";

type Data = {
  payrollApplies: boolean;
  members: { employeeId: string; canEdit: boolean }[];
  dates: { employeeId: string; date: string }[];
};

/**
 * 法定休日の一覧(GET)と指定・取り消し(POST)を、シフト表の行と下の「法定休日の指定」で共有する。
 * 取得は店舗・範囲が変わったときだけ。日付の移動では読み直さない。範囲が null の間は何も読まない。
 */
export function useLegalHolidays(scope: { storeId: string; min: string; max: string } | null, onConflict?: () => void) {
  const conflict = useRef(onConflict);
  useEffect(() => { conflict.current = onConflict; });
  const storeId = scope?.storeId, min = scope?.min, max = scope?.max;
  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState("");
  const act = useAction();
  const { run } = act;
  const writing = useRef(false);
  const [source, setSource] = useState<"row" | "panel">("row");

  const fetchData = useCallback(async () => {
    const r = await api<Data>(`manager/legal-holidays?storeId=${storeId}&from=${min}&to=${max}`);
    if (r.ok) setData(r.data);
    setLoadError(r.ok ? "" : r.error);
  }, [storeId, min, max]);
  useEffect(() => {
    if (!storeId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchData();
  }, [storeId, fetchData]);

  const marked = useMemo(() => new Set((data?.dates ?? []).map((d) => `${d.employeeId}|${d.date}`)), [data]);
  const editable = useMemo(() => new Set((data?.members ?? []).filter((m) => m.canEdit).map((m) => m.employeeId)), [data]);
  const known = useMemo(() => new Set((data?.members ?? []).map((m) => m.employeeId)), [data]);

  /** from: "row" は空きの行からの指定(その日に勤務がないことをサーバーでも確認する) */
  const set = useCallback(async (input: { employeeId: string; name: string; date: string; legal: boolean; from: "row" | "panel" }) => {
    if (!storeId || writing.current) return null;
    writing.current = true;
    setSource(input.from);
    try {
      const { employeeId, name, date, legal } = input;
      const result = await run(async () => {
        const r = await api("manager/legal-holidays", {
          method: "POST",
          body: { storeId, employeeId, date, legal, ...(legal && input.from === "row" ? { requireEmptyDay: true } : {}) },
        });
        if (r.ok) await fetchData();
        return r;
      }, legal ? `${name}の${dayLabel(date)}を法定休日にしました` : `${name}の${dayLabel(date)}の法定休日を取り消しました`);
      // 画面にない勤務があった(別の操作で追加された): シフト表を読み直して最新にする
      if (!result.ok && result.status === 409) conflict.current?.();
      return result;
    } finally {
      writing.current = false;
    }
  }, [storeId, run, fetchData]);

  return {
    data, loadError, act, source, set,
    ready: data !== null,
    busy: act.phase === "saving",
    isMarked: (employeeId: string, date: string) => marked.has(`${employeeId}|${date}`),
    canEdit: (employeeId: string) => editable.has(employeeId),
    isMember: (employeeId: string) => known.has(employeeId),
  };
}

export type LegalHolidays = ReturnType<typeof useLegalHolidays>;
