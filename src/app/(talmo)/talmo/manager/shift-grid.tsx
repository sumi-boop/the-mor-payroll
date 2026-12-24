"use client";

/**
 * デスクトップ用のシフト表。縦にスタッフ、横に日付。勤務は開始・終了時刻の小さな札で示し、横にも縦にもスクロールできる。
 * 見出し(日付)とスタッフ名は固定。表の中だけでスクロールするので、画面全体は横に伸びない。
 * 勤務の編集は既存のシフト編集、日付の見出しは既存の日別表示を開く。
 * 並べ替え中(reorder)は行見出しのつまみのドラッグか ↑↓ でスタッフの順番だけを変え、勤務の操作は止める。
 */
import { useState } from "react";
import { GripVertical, Plus } from "lucide-react";
import { dayLabel, hhmm, jstDay } from "../kit";
import type { BoardDay, BoardView } from "./shift-views";
import type { LegalHolidays } from "./use-legal-holidays";
import type { ShiftTarget } from "./shift-editor";
import { StaffMoveButtons } from "./staff-move-buttons";

const WEEK_HEADS = ["日", "月", "火", "水", "木", "金", "土"];
const FORMER_STAFF = "担当店舗から外れたスタッフ";
type Shift = BoardView["assignments"][number];
export type StaffReorder = { disabled: boolean; onMove: (from: number, to: number) => void };

const LINE = "border-r border-b border-[#b9bcb3]";
/** 土曜(青)・日曜(赤)の見出しの文字色と、見出し・マスの薄い背景。曜日の文字と併せて区別する */
export const WEEKEND: Record<number, { text: string; head: string; cell: string } | undefined> = {
  0: { text: "text-[#a8261d]", head: "bg-[#fbe5e2]", cell: "bg-[#fdf2f1]" },
  6: { text: "text-[#1d4f9e]", head: "bg-[#e1ebfa]", cell: "bg-[#f0f5fd]" },
};

export function ShiftGrid({ board, dates, byDate, inPeriod, selected, holidays, drag, onEdit, onOpenDay, label, reorder }: {
  reorder?: StaffReorder;
  board: BoardView;
  dates: string[];
  byDate: Map<string, BoardDay>;
  inPeriod: (date: string) => boolean;
  selected: string;
  holidays?: LegalHolidays;
  drag: ShiftTarget | null;
  onEdit: (target: ShiftTarget) => void;
  onOpenDay: (date: string) => void;
  label: string;
}) {
  const published = board.period.status === "published";
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const endDrag = () => { setDragging(null); setOver(null); };
  const locked = drag !== null || !!reorder;
  const cells = new Map<string, Shift[]>();
  for (const shift of board.assignments) {
    const key = `${shift.employeeId}|${shift.date}`;
    const list = cells.get(key);
    if (list) list.push(shift);
    else cells.set(key, [shift]);
  }
  const wishes = new Map(board.preferences.map((p) => [`${p.employeeId}|${p.date}`, p]));
  // 担当から外れた人の勤務も消さずに残す
  const rows = [...board.members];
  const memberIds = new Set(rows.map((m) => m.employeeId));
  const rowIds = new Set(memberIds);
  for (const shift of board.assignments) {
    if (!rowIds.has(shift.employeeId)) {
      rowIds.add(shift.employeeId);
      rows.push({ employeeId: shift.employeeId, name: FORMER_STAFF, kind: "" });
    }
  }

  return (
    <div className="rounded-lg border border-talmo-divider bg-white">
      <ul className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-talmo-divider px-3 py-1.5 text-xs text-muted-foreground" aria-label="凡例">
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-3.5 w-7 rounded-sm bg-[#1b3f8f]" />公開</li>
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-3.5 w-7 rounded-sm border-2 border-dashed border-[#2f5fc4] bg-[#eaf0fc]" />{published ? "未公開の下書き" : "下書き"}</li>
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="inline-block rounded-sm bg-[#ece6f8] px-1 font-bold text-[#5b3aa0]">法休</span></li>
        <li className="flex items-center gap-1.5"><span aria-hidden="true" className="inline-block rounded-sm bg-[#c0392b] px-1 font-bold text-white">−2</span>不足</li>
      </ul>
      <div className="max-h-[70vh] overflow-auto overscroll-contain" tabIndex={0} role="region" aria-label={`${label}のシフト表(縦横にスクロールできます)`} data-testid="shift-grid">
        <table className="border-separate border-spacing-0 text-xs">
          <caption className="sr-only">{label}のスタッフ別シフト。縦がスタッフ、横が日付です。</caption>
          <thead>
            <tr>
              <th scope="col" className={`sticky top-0 left-0 z-30 h-12 min-w-36 ${LINE} bg-white px-3 text-left text-xs font-semibold`}>スタッフ</th>
              {dates.map((date) => {
                const day = byDate.get(date);
                const live = inPeriod(date) && day;
                const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
                const short = live && day.required > 0 && day.shortage > 0 ? day.shortage : 0;
                const weekend = WEEKEND[wd];
                return (
                  <th key={date} scope="col" className={`sticky top-0 z-20 h-12 min-w-14 ${LINE} p-0 ${weekend?.head ?? "bg-white"}`}>
                    {live ? (
                      <button type="button" data-grid-date={date} data-shortage={short ? "1" : "0"} aria-pressed={date === selected}
                        aria-label={`${dayLabel(date)}の日別表示を開く${short ? ` 不足${short}人` : ""}`}
                        onClick={() => onOpenDay(date)} disabled={!!reorder}
                        className={`flex h-12 w-full min-w-14 flex-col items-center justify-center gap-0.5 hover:bg-talmo-leaf focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none focus-visible:ring-inset ${date === selected ? "bg-talmo-leaf text-primary ring-2 ring-primary ring-inset" : weekend?.text ?? ""}`}>
                        <span className="text-sm leading-none font-bold tabular-nums">{Number(date.slice(8, 10))}<span className={`ml-0.5 text-[10px] ${weekend ? "font-bold" : "font-medium text-muted-foreground"}`}>{WEEK_HEADS[wd]}</span></span>
                        {short > 0 ? <span className="rounded-sm bg-[#c0392b] px-1 text-[10px] leading-4 font-bold text-white" aria-hidden="true">−{short}</span> : <span className="h-4" aria-hidden="true" />}
                      </button>
                    ) : (
                      <button type="button" data-grid-date={date} aria-label={`${dayLabel(date)}は別のシフト表です。開く`} onClick={() => onOpenDay(date)} disabled={!!reorder}
                        className={`flex h-12 w-full min-w-14 flex-col items-center justify-center opacity-60 hover:bg-talmo-leaf focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none focus-visible:ring-inset ${weekend?.text ?? "text-muted-foreground"}`}>
                        <span className="text-sm leading-none tabular-nums">{Number(date.slice(8, 10))}<span className="ml-0.5 text-[10px]">{WEEK_HEADS[wd]}</span></span>
                      </button>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td className="px-3 py-4 text-muted-foreground" colSpan={dates.length + 1}>この店舗にスタッフが登録されていません。</td></tr>}
            {rows.map((member, index) => {
              const listed = memberIds.has(member.employeeId);
              const movable = !!reorder && !reorder.disabled && listed;
              // 落とした行の位置へ入る。下へ動かすときは行の下、上へ動かすときは行の上に線を出す
              const dropLine = over === index && dragging !== null && dragging !== index
                ? dragging < index ? "[&>*]:shadow-[inset_0_-3px_0_var(--color-primary)]" : "[&>*]:shadow-[inset_0_3px_0_var(--color-primary)]"
                : "";
              return (
              <tr key={member.employeeId} data-testid="staff-row" data-employee-id={member.employeeId}
                className={`${dragging === index ? "opacity-50" : ""} ${dropLine}`}
                onDragOver={(e) => { if (dragging === null || !movable) return; e.preventDefault(); e.dataTransfer.dropEffect = "move"; setOver(index); }}
                onDrop={(e) => { if (dragging === null || !movable) return; e.preventDefault(); reorder.onMove(dragging, index); endDrag(); }}>
                <th scope="row" className={`sticky left-0 z-10 min-w-36 ${reorder ? "" : "max-w-48"} ${LINE} bg-white px-3 py-1 text-left text-sm font-semibold`}>
                  <div className="flex items-center gap-2">
                    {movable && (
                      <span draggable data-testid="staff-drag-handle" aria-hidden="true" title="ドラッグして並べ替え"
                        onDragStart={(e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", member.employeeId); setDragging(index); }}
                        onDragEnd={endDrag}
                        className="flex size-9 shrink-0 cursor-grab items-center justify-center rounded-md hover:bg-talmo-leaf active:cursor-grabbing">
                        <GripVertical className="size-4" />
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="break-words">{member.name}</span>
                      {member.kind === "support" && <span className="ml-1 rounded-sm bg-talmo-leaf px-1 text-[10px] font-medium text-primary">応援</span>}
                    </span>
                    {reorder && listed && <StaffMoveButtons name={member.name} index={index} count={memberIds.size} disabled={reorder.disabled} onMove={reorder.onMove} />}
                  </div>
                </th>
                {dates.map((date) => {
                  const live = inPeriod(date);
                  const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
                  const shifts = cells.get(`${member.employeeId}|${date}`) ?? [];
                  const marked = live && !!holidays?.ready && holidays.isMarked(member.employeeId, date);
                  const wish = wishes.get(`${member.employeeId}|${date}`);
                  const base = `${LINE} p-0.5 align-top ${!live ? "bg-talmo-paper/70" : WEEKEND[wd]?.cell ?? "bg-white"}`;
                  if (!live && shifts.length === 0) return <td key={date} className={base}><span className="sr-only">{dayLabel(date)} 別のシフト表</span></td>;
                  return (
                    <td key={date} className={`h-11 ${base}`} data-grid-cell={`${member.employeeId}|${date}`}>
                      <div className="flex flex-col items-center gap-0.5">
                        {marked && (
                          <span role="img" aria-label={`${member.name} ${dayLabel(date)} 法定休日`} className="rounded-sm bg-[#ece6f8] px-1.5 py-0.5 text-[11px] leading-4 font-bold text-[#5b3aa0]">法休</span>
                        )}
                        {shifts.map((shift) => {
                          const overnight = jstDay(shift.endAt) > shift.date;
                          const range = `${hhmm(shift.startAt)}〜${overnight ? "翌" : ""}${hhmm(shift.endAt)}`;
                          // 公開前の期間の勤務、または公開済みの期間の未公開の下書きは、点線で示す
                          const isPublic = published && !shift.isDraft;
                          return (
                            <button key={shift.id} type="button" data-testid="shift-chip" data-pending={isPublic ? undefined : "1"} disabled={locked}
                              aria-label={`${member.name} ${dayLabel(date)} ${range}${isPublic ? "" : published ? " 未公開の下書き" : " 下書き"}${shift.position ? ` ${shift.position}` : ""}の勤務を編集`}
                              onClick={() => onEdit({ employeeId: member.employeeId, date, slot: shift.slot })}
                              className={`flex min-h-9 w-full min-w-12 flex-col items-center justify-center rounded-md px-1 text-[12px] leading-[1.15] font-bold tabular-nums focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 focus-visible:outline-none disabled:opacity-60 ${isPublic ? "bg-[#1b3f8f] text-white hover:bg-[#15337a]" : "border-2 border-dashed border-[#2f5fc4] bg-[#eaf0fc] text-[#15337a] hover:bg-[#dbe6fb]"}`}>
                              <span>{hhmm(shift.startAt)}</span>
                              <span>{overnight ? "翌" : ""}{hhmm(shift.endAt)}</span>
                              {published && shift.isDraft && <span className="text-[9px] font-semibold text-warn-text">未公開</span>}
                            </button>
                          );
                        })}
                        {/* 勤務のある日でも、勤務と違う希望(休み・別の時間)は残して見せる。勤務は変更しない */}
                        {live && shifts.length > 0 && wish && (wish.kind === "off" || !shifts.some((s) => wish.startTime === hhmm(s.startAt) && wish.endTime === hhmm(s.endAt))) && (
                          <span role="img" data-testid="shift-wish-differs" className="text-[10px] leading-3 text-primary"
                            aria-label={`${member.name} ${dayLabel(date)} ${wish.kind === "off" ? "休み希望" : `${wish.kind === "standby" ? "応援可能" : "勤務希望"} ${wish.startTime}〜${wish.endTime}`}`}>
                            {wish.kind === "off" ? "休希望" : "希望"}
                          </span>
                        )}
                        {/* 追加は空きマスだけ。同じ日の2枠目は日別表示から。マスの高さは増やさない。担当から外れた人の行には追加を出さない */}
                        {live && shifts.length === 0 && !marked && memberIds.has(member.employeeId) && (
                          <button type="button" disabled={locked}
                            aria-label={`${member.name} ${dayLabel(date)}の勤務を追加${wish ? `(${wish.kind === "off" ? "休み希望あり" : "勤務希望あり"})` : ""}`}
                            onClick={() => onEdit({ employeeId: member.employeeId, date })}
                            className="flex h-9 w-full min-w-12 items-center justify-center rounded text-[10px] text-muted-foreground hover:bg-talmo-leaf hover:text-primary hover:ring-1 hover:ring-primary hover:ring-inset focus-visible:bg-talmo-leaf focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50">
                            {wish ? <span aria-hidden="true">{wish.kind === "off" ? "休希望" : "希望"}</span> : <Plus className="size-4 text-[#63685f]" aria-hidden="true" />}
                          </button>
                        )}
                      </div>
                    </td>
                  );
                })}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
