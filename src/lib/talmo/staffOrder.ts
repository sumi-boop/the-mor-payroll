/** 店舗ごとのスタッフの表示順(従業員IDの配列)。サーバーと画面で同じ規則を使う。 */

/**
 * 保存した順に並べる。順番に無い人(追加されたスタッフ)は渡された順のまま末尾へ。
 * 順番にあっても一覧に無いID(担当から外れた人)は読み飛ばす。saved はDBのJSONをそのまま渡してよい。
 */
export function orderByStaffIds<T>(items: readonly T[], saved: unknown, idOf: (item: T) => string): T[] {
  const rest = new Map(items.map((item) => [idOf(item), item]));
  const ordered: T[] = [];
  for (const id of Array.isArray(saved) ? saved : []) {
    const item = typeof id === "string" ? rest.get(id) : undefined;
    if (item === undefined) continue;
    ordered.push(item);
    rest.delete(id as string);
  }
  return [...ordered, ...rest.values()];
}

/**
 * この画面で保存に成功した順番を、それより古い版のシフト表に適用する(保存前に始まった読み込みが後から届いても戻らない)。
 * 同じ版以上のシフト表は、そのまま使う。
 */
export function withSavedStaffOrder<B extends { members: { employeeId: string }[]; staffOrderVersion?: number }>(
  board: B, saved: { ids: string[]; version: number } | null,
): B {
  if (!saved || (board.staffOrderVersion ?? 0) >= saved.version) return board;
  return { ...board, members: orderByStaffIds(board.members, saved.ids, (m) => m.employeeId), staffOrderVersion: saved.version };
}

/** from の要素を to の位置へ動かした新しい配列。範囲外なら元の並びのまま */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from < 0 || to < 0 || from >= next.length || to >= next.length) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
