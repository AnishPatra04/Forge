export const RERANKER_MODEL_ID = 'Xenova/ms-marco-MiniLM-L-6-v2';

/**
 * Reorders retrieval hits by cross-encoder relevance.
 * The scorer is injected so this stays testable without downloading a model.
 *
 * @param {string} query
 * @param {Array<{ chunk: object }>} hits
 * @param {(query: string, texts: string[]) => Promise<ArrayLike<number>>} scorer
 * @returns {Promise<Array<object>>} The same hits with `rerankScore`, best first
 */
export async function rerankHits(query, hits, scorer) {
  const scores = Array.from(
    await scorer(query, hits.map((h) => h.chunk.searchText || h.chunk.content))
  );
  if (scores.length !== hits.length || !scores.every(Number.isFinite)) {
    throw new Error('Reranker returned an invalid score list.');
  }
  return hits
    .map((hit, i) => ({ ...hit, rerankScore: scores[i] }))
    .sort((a, b) => b.rerankScore - a.rerankScore);
}
