/** Ranking metrics over graded judgments. */
export function dcg(grades: number[], k: number): number {
  let s = 0;
  for (let i = 0; i < Math.min(k, grades.length); i++) s += (2 ** grades[i]! - 1) / Math.log2(i + 2);
  return s;
}
export function ndcg(ranked: string[], rel: Record<string, number>, k = 10): number {
  const ideal = dcg(
    Object.values(rel).sort((a, b) => b - a),
    k,
  );
  return ideal
    ? dcg(
        ranked.map((id) => rel[id] ?? 0),
        k,
      ) / ideal
    : 0;
}
/** Precision@k with "relevant" = grade ≥ 2; denominator min(k, number of relevant docs). */
export function precision(ranked: string[], rel: Record<string, number>, k = 5): number {
  const relevant = Object.values(rel).filter((g) => g >= 2).length;
  if (!relevant) return 0;
  return ranked.slice(0, k).filter((id) => (rel[id] ?? 0) >= 2).length / Math.min(k, relevant);
}
/** Reciprocal rank of the first grade-3 result. */
export function mrr(ranked: string[], rel: Record<string, number>): number {
  const i = ranked.findIndex((id) => (rel[id] ?? 0) >= 3);
  return i < 0 ? 0 : 1 / (i + 1);
}
