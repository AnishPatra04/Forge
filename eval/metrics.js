/** Pure metric functions. Each returns null when there is nothing to measure. */

export const mean = (values) =>
  values.length > 0 ? values.reduce((sum, v) => sum + v, 0) / values.length : null;

/** Nearest-rank percentile. */
export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

const holds = (chunk, evidence) =>
  chunk.filePath === evidence.path && chunk.content.includes(evidence.contains);

/** Share of the evidence found in the first k chunks. */
export function recallAt(ranking, evidence, k) {
  if (evidence.length === 0) return null;
  const top = ranking.slice(0, k);
  return evidence.filter((e) => top.some((c) => holds(c, e))).length / evidence.length;
}

/** 1 / rank of the first chunk that holds any evidence, or 0. */
export function reciprocalRank(ranking, evidence) {
  const index = ranking.findIndex((c) => evidence.some((e) => holds(c, e)));
  return index === -1 ? 0 : 1 / (index + 1);
}

/**
 * Follows each citation in an answer to the file and lines it names, and checks that they
 * hold the text the model was shown.
 *
 * @returns {{ total: number, exact: number }}
 */
export function checkCitations(answer, context, fileLines) {
  const cited = new Set();
  for (const [group] of answer.matchAll(/\[\s*S\d+(?:\s*[,;]\s*S\d+)*\s*\]/g)) {
    for (const id of group.match(/S\d+/g)) cited.add(id);
  }
  let exact = 0;
  for (const id of cited) {
    const source = context.find((c) => c.id === id);
    const lines = source && fileLines.get(source.filePath);
    if (lines && lines.slice(source.startLine - 1, source.endLine).join('\n') === source.content) {
      exact++;
    }
  }
  return { total: cited.size, exact };
}

/**
 * Two candidate thresholds from labelled reranker scores:
 * - balanced: best balanced accuracy; ties go to the middle of the widest gap
 * - noFalseRefusals: the highest that still lets every answerable question through
 *
 * @param {Array<{ score: number, answerable: boolean }>} samples
 */
export function calibrateThreshold(samples) {
  const scores = [...new Set(samples.map((s) => s.score))].sort((a, b) => a - b);
  const answerable = samples.filter((s) => s.answerable);
  const unanswerable = samples.filter((s) => !s.answerable);
  let best = { threshold: null, balancedAccuracy: -1, gap: 0 };
  for (let i = 0; i + 1 < scores.length; i++) {
    const threshold = (scores[i] + scores[i + 1]) / 2;
    const gap = scores[i + 1] - scores[i];
    const balancedAccuracy =
      (mean(answerable.map((s) => Number(s.score >= threshold))) +
        mean(unanswerable.map((s) => Number(s.score < threshold)))) / 2;
    const better =
      balancedAccuracy > best.balancedAccuracy ||
      (balancedAccuracy === best.balancedAccuracy && gap > best.gap);
    if (better) best = { threshold, balancedAccuracy, gap };
  }

  const lowestAnswerable = Math.min(...answerable.map((s) => s.score));
  const below = scores.filter((s) => s < lowestAnswerable);
  return {
    balanced: best.threshold,
    balancedAccuracy: best.balancedAccuracy,
    noFalseRefusals: below.length > 0 ? (below.at(-1) + lowestAnswerable) / 2 : lowestAnswerable,
  };
}
