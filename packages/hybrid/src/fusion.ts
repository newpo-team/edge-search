/**
 * Weighted reciprocal rank fusion.
 *
 * @module
 */

export interface RankedList {
  name: string;
  ids: readonly string[];
  /** Weight of the list (default 1). */
  weight?: number;
}

export interface FusedItem {
  id: string;
  score: number;
  /** 1-based rank per list name that returned the id. */
  ranks: Record<string, number>;
}

/**
 * score(d) = Σ weight_i / (k + rank_i(d)), ranks 1-based; a list that misses d contributes nothing. Ties: the item
 * ranked best in any list first, then id. With equal weights this is `reciprocalRankFusion` from core.
 */
export function weightedRrf(lists: readonly RankedList[], k = 60): FusedItem[] {
  const out = new Map<string, FusedItem & { best: number }>();
  for (const list of lists) {
    const w = list.weight ?? 1;
    if (!(w > 0)) continue;
    list.ids.forEach((id, i) => {
      let it = out.get(id);
      if (!it) out.set(id, (it = { id, score: 0, ranks: {}, best: Infinity }));
      if (it.ranks[list.name] !== undefined) return; // a list names an id once
      it.ranks[list.name] = i + 1;
      it.score += w / (k + i + 1);
      it.best = Math.min(it.best, i + 1);
    });
  }
  return [...out.values()]
    .sort((a, b) => b.score - a.score || a.best - b.best || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id, score, ranks }) => ({ id, score, ranks }));
}
