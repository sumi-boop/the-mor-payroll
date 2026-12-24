import { ArrowDown, ArrowUp } from "lucide-react";

/** 並べ替え中の ↑↓。キーボードとタッチはこれで動かす(ドラッグは表の行見出しだけ) */
export function StaffMoveButtons({ name, index, count, disabled, onMove }: {
  name: string;
  index: number;
  count: number;
  disabled: boolean;
  onMove: (from: number, to: number) => void;
}) {
  function move(button: HTMLButtonElement, to: number) {
    onMove(index, to);
    // 行の並べ替えでフォーカスが外れるので戻す。端まで来て押せなくなったら、反対向きのボタンへ
    requestAnimationFrame(() => (button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>("button:not(:disabled)") : button)?.focus());
  }
  const style = "flex size-9 items-center justify-center rounded-md border border-talmo-divider bg-white hover:bg-talmo-leaf focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none disabled:opacity-30 max-md:size-11";
  return (
    <span className="flex shrink-0 gap-1">
      <button type="button" className={style} data-testid="staff-move-up" aria-label={`${name}を上へ`} disabled={disabled || index === 0} onClick={(e) => move(e.currentTarget, index - 1)}><ArrowUp className="size-4" aria-hidden="true" /></button>
      <button type="button" className={style} data-testid="staff-move-down" aria-label={`${name}を下へ`} disabled={disabled || index === count - 1} onClick={(e) => move(e.currentTarget, index + 1)}><ArrowDown className="size-4" aria-hidden="true" /></button>
    </span>
  );
}
