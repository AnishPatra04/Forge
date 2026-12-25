import { retrieveRelevantChunks } from './hybridSearch.js';
import { rerankHits } from './reranker.js';
import { getFilePath } from '../constants/fileTypes.js';

export const DEFAULT_MAX_RAG_CHUNKS = 8;
export const DEFAULT_MAX_CHUNK_CHARS = 2400;
export const DEFAULT_MAX_TOTAL_CHARS = 14000;

/** How many fused candidates the reranker reads, and how many it keeps. */
export const DEFAULT_RERANK_CANDIDATES = 30;
export const DEFAULT_RERANK_TOP_K = 5;

const FOLLOW_UP_HINT_REGEX =
  /\b(it|its|this|that|these|those|them|they|there|above|previous|same|more|else|also|what about|how about|why does|explain further|elaborate)\b/i;

/**
 * Builds an effective retrieval query for conversational follow-ups without sending
 * the whole codebase. Appends the previous user turn when the current question looks
 * like a short or pronoun-heavy follow-up.
 *
 * @param {string} question
 * @param {Array<{ role: string, content: string }>} [conversationHistory]
 * @returns {string}
 */
export function buildRetrievalQuery(question = '', conversationHistory = []) {
  const trimmed = typeof question === 'string' ? question.trim() : '';
  if (!trimmed || !Array.isArray(conversationHistory) || conversationHistory.length === 0) {
    return trimmed;
  }

  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  const looksLikeFollowUp = wordCount <= 8 || FOLLOW_UP_HINT_REGEX.test(trimmed);
  if (!looksLikeFollowUp) {
    return trimmed;
  }

  const lastUserTurn = [...conversationHistory]
    .reverse()
    .find((m) => m?.role === 'user' && typeof m.content === 'string' && m.content.trim());

  if (!lastUserTurn) {
    return trimmed;
  }

  const priorTopic = lastUserTurn.content.trim().slice(0, 180);
  return `${trimmed} ${priorTopic}`;
}

/**
 * Shortens a chunk to a character budget by dropping whole lines from its end, and
 * reports the line it now ends on, so the citation still matches the text exactly.
 */
function fitChunkToBudget(chunk, maxChars) {
  const startLine = chunk.startLine || 1;
  const endLine = chunk.endLine || startLine;
  if (chunk.content.length <= maxChars) {
    return { content: chunk.content, startLine, endLine, truncated: false };
  }
  const lines = chunk.content.split('\n');
  let kept = 0;
  let used = 0;
  while (kept < lines.length && used + lines[kept].length + (kept > 0 ? 1 : 0) <= maxChars) {
    used += lines[kept].length + (kept > 0 ? 1 : 0);
    kept++;
  }
  if (kept === 0) {
    return { content: lines[0].slice(0, maxChars), startLine, endLine: startLine, truncated: true };
  }
  return {
    content: lines.slice(0, kept).join('\n'),
    startLine,
    endLine: startLine + kept - 1,
    truncated: true,
  };
}

/**
 * Selects, deduplicates, and bounds retrieved chunks into grounded source references
 * and prompt-ready context chunks.
 *
 * @param {Array<{ chunk: object, score: number, sources: string[], matchedTerms: string[] }>} hits
 * @param {object} [options]
 * @returns {{ sources: Array<object>, contextChunks: Array<object> }}
 */
export function selectContextChunks(
  hits = [],
  {
    maxChunks = DEFAULT_MAX_RAG_CHUNKS,
    maxChunkChars = DEFAULT_MAX_CHUNK_CHARS,
    maxTotalChars = DEFAULT_MAX_TOTAL_CHARS,
  } = {}
) {
  const sources = [];
  const contextChunks = [];
  const seenKeys = new Set();
  let totalChars = 0;

  for (const hit of hits) {
    if (sources.length >= maxChunks) break;
    const chunk = hit?.chunk;
    if (!chunk || typeof chunk.content !== 'string' || !chunk.content.trim()) continue;

    const dedupeKey = `${chunk.fileId}:${chunk.startLine}-${chunk.endLine}`;
    if (seenKeys.has(dedupeKey)) continue;

    const remaining = maxTotalChars - totalChars;
    if (remaining < 120) break;

    seenKeys.add(dedupeKey);
    const fitted = fitChunkToBudget(chunk, Math.min(maxChunkChars, remaining));

    const sourceId = `S${sources.length + 1}`;
    const snippetLines = fitted.content.split('\n').slice(0, 8).join('\n');
    const filePath = chunk.filePath || chunk.fileName || 'unknown';
    const fileName = chunk.fileName || filePath.split('/').pop() || filePath;

    const sourceEntry = {
      id: sourceId,
      chunkId: chunk.chunkId,
      fileId: chunk.fileId,
      fileName,
      filePath,
      extension: chunk.extension || '',
      startLine: fitted.startLine,
      endLine: fitted.endLine,
      symbolName: chunk.symbolName || null,
      symbolType: chunk.symbolType || 'block',
      snippet: snippetLines,
      score: hit.score || 0,
      rerankScore: hit.rerankScore ?? null,
      matchSources: Array.isArray(hit.sources) ? hit.sources : [],
      matchedTerms: Array.isArray(hit.matchedTerms) ? hit.matchedTerms : [],
    };

    sources.push(sourceEntry);
    contextChunks.push({
      id: sourceId,
      fileId: chunk.fileId,
      fileName,
      filePath,
      startLine: sourceEntry.startLine,
      endLine: sourceEntry.endLine,
      symbolName: sourceEntry.symbolName,
      symbolType: sourceEntry.symbolType,
      content: fitted.content,
      truncated: fitted.truncated,
    });

    totalChars += fitted.content.length;
  }

  return { sources, contextChunks };
}

/**
 * Retrieval stage shared by the browser (code review, change impact) and the server
 * (assistant): BM25 + vectors fused with RRF, then an optional cross-encoder rerank.
 *
 * `insufficientContext` is null, or explains why the evidence is too weak to answer from.
 * Only reranker scores are compared with a threshold: RRF scores depend on rank alone, so
 * the best hit scores the same for a good match and a hopeless one.
 *
 * @param {object} params
 * @param {string} params.question
 * @param {Array<object>} params.files
 * @param {Array<object>} params.chunks
 * @param {object} params.bm25Index
 * @param {object|null} params.vectorIndex
 * @param {Array<{ role: string, content: string }>} [params.conversationHistory]
 * @param {'hybrid'|'semantic'|'keyword'} [params.mode] - Ablation switch for evals
 * @param {object|null} [params.filters] - See buildChunkFilter
 * @param {((query: string, texts: string[]) => Promise<number[]>)|null} [params.reranker]
 * @param {number|null} [params.minRerankScore]
 * @param {boolean} [params.prefixFallback] - Pad thin lexical results with path/symbol prefix matches
 */
export async function retrieveRagContext({
  question,
  files = [],
  chunks = [],
  bm25Index = null,
  vectorIndex = null,
  conversationHistory = [],
  maxChunks = DEFAULT_MAX_RAG_CHUNKS,
  maxTotalChars = DEFAULT_MAX_TOTAL_CHARS,
  mode = 'hybrid',
  filters = null,
  reranker = null,
  rerankCandidates = DEFAULT_RERANK_CANDIDATES,
  minRerankScore = null,
  prefixFallback = true,
}) {
  const retrievalQuery = buildRetrievalQuery(question, conversationHistory);
  if (!retrievalQuery || !Array.isArray(files) || files.length === 0) {
    return {
      sources: [],
      contextChunks: [],
      rankedHits: [],
      retrievalMode: 'empty',
      semanticUsed: false,
      reranked: false,
      rerankError: null,
      topScore: null,
      insufficientContext: { reason: 'no_matches' },
      retrievalQuery,
      timings: { embedMs: 0, searchMs: 0, rerankMs: 0 },
    };
  }

  const startedAt = performance.now();
  let queryVector = null;
  let vectorMap = null;

  if (vectorIndex && mode !== 'keyword') {
    const viStatus = vectorIndex.getStatus?.();
    const map = vectorIndex.getVectorMap?.();
    if (map && map.size > 0 && viStatus?.status !== 'unavailable') {
      try {
        queryVector = await vectorIndex.embedQuery(retrievalQuery);
        if (queryVector) vectorMap = map;
      } catch {
        queryVector = null;
      }
    }
  }
  const embeddedAt = performance.now();

  const semanticUsed = Boolean(queryVector && vectorMap);
  let hits = retrieveRelevantChunks(files, retrievalQuery, {
    mode,
    chunks,
    bm25Index,
    queryVector,
    vectorMap,
    filters,
    limit: Math.max(maxChunks * 3, reranker ? rerankCandidates : 0),
  });

  // In lexical fallback (when semantic vectors aren't ready), if a query term shares a
  // strong prefix (>= 4 chars, e.g. "authentication" -> "auth") with a file path or symbol
  // not yet retrieved, include its top chunks so natural-language questions stay grounded.
  if (prefixFallback && !semanticUsed && hits.length < maxChunks) {
    const seenChunkIds = new Set(hits.map((h) => h.chunk.chunkId));
    const queryWords = retrievalQuery.toLowerCase().match(/[a-z0-9]{4,}/g) || [];
    const prefixes = Array.from(new Set(queryWords.map((w) => w.slice(0, 4))));
    for (const chunk of chunks) {
      if (seenChunkIds.has(chunk.chunkId)) continue;
      const haystack = `${chunk.filePath || ''} ${chunk.symbolName || ''}`.toLowerCase();
      const matchedTerms = prefixes.filter((p) => haystack.includes(p));
      if (matchedTerms.length > 0) {
        hits.push({ chunk, score: 0.01, sources: ['prefix'], matchedTerms });
      }
    }
  }
  const searchedAt = performance.now();

  let reranked = false;
  let rerankError = null;
  if (reranker && hits.length > 0) {
    try {
      hits = await rerankHits(retrievalQuery, hits.slice(0, rerankCandidates), reranker);
      reranked = true;
    } catch (err) {
      // Fused order is still usable; callers can see that reranking did not happen
      rerankError = err?.message || 'Reranking failed.';
    }
  }

  const topScore = reranked ? hits[0].rerankScore : null;
  let insufficientContext = null;
  if (hits.length === 0) {
    insufficientContext = { reason: 'no_matches' };
  } else if (reranked && minRerankScore !== null && topScore < minRerankScore) {
    insufficientContext = { reason: 'low_relevance', topScore, threshold: minRerankScore };
  }

  const { sources, contextChunks } = selectContextChunks(hits, { maxChunks, maxTotalChars });

  return {
    sources,
    contextChunks,
    rankedHits: hits, // every candidate in final order, for evals
    retrievalMode: semanticUsed ? mode : 'lexical_fallback',
    semanticUsed,
    reranked,
    rerankError,
    topScore,
    insufficientContext,
    retrievalQuery,
    timings: {
      embedMs: Math.round(embeddedAt - startedAt),
      searchMs: Math.round(searchedAt - embeddedAt),
      rerankMs: Math.round(performance.now() - searchedAt),
    },
  };
}

/**
 * Checks whether the Express AI Assistant backend is reachable and configured.
 *
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ reachable: boolean, geminiConfigured: boolean, model: string|null, error: string|null }>}
 */
export async function checkAssistantHealth({ signal } = {}) {
  try {
    const res = await fetch('/api/health', { method: 'GET', signal });
    if (!res.ok) {
      return {
        reachable: false,
        geminiConfigured: false,
        model: null,
        error: `Backend health check returned HTTP ${res.status}.`,
      };
    }
    const data = await res.json();
    return {
      reachable: Boolean(data?.ok),
      geminiConfigured: Boolean(data?.geminiConfigured),
      model: data?.model || null,
      error: null,
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { reachable: false, geminiConfigured: false, model: null, error: null };
    }
    return {
      reachable: false,
      geminiConfigured: false,
      model: null,
      error: 'AI backend server is not running. Start it with `npm run server`.',
    };
  }
}

async function requestJson(url, { method = 'POST', body, signal }) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const netErr = new Error(
      'Unable to connect to the FORGE AI backend server. Make sure it is running with `npm run server`.'
    );
    netErr.code = 'BACKEND_UNREACHABLE';
    throw netErr;
  }

  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const apiErr = new Error(data?.error || `AI Assistant request failed (HTTP ${response.status}).`);
    apiErr.code = data?.code || 'REQUEST_FAILED';
    apiErr.status = response.status;
    throw apiErr;
  }
  return data;
}

/**
 * Sends the workspace to the local Express server, which indexes it for the assistant.
 * The returned id is derived from the content, so re-sending the same files is cheap.
 *
 * @returns {Promise<{ workspaceId: string }>}
 */
export function syncWorkspace({ files, projectName, signal }) {
  return requestJson('/api/workspace', {
    method: 'PUT',
    body: {
      projectName,
      files: files.map((f) => ({
        path: getFilePath(f),
        content: f.content,
        lastModified: f.lastModified || null,
      })),
    },
    signal,
  });
}

/**
 * Asks a question about a synced workspace. Retrieval, reranking and citation checks all
 * happen on the server, against its own copy of the source.
 *
 * @param {object} params
 * @returns {Promise<object>} See POST /api/assistant/ask
 */
export function requestAssistantAnswer({
  question,
  workspaceId,
  conversationHistory,
  filters = null,
  signal,
}) {
  return requestJson('/api/assistant/ask', {
    body: { question, workspaceId, conversationHistory, filters },
    signal,
  });
}

/**
 * Generates contextual suggested questions based on the currently loaded workspace files.
 *
 * @param {Array<object>} files
 * @returns {string[]}
 */
export function generateSuggestedQuestions(files = []) {
  if (!Array.isArray(files) || files.length === 0) {
    return [];
  }

  const paths = files.map((f) => (getFilePath(f) || f.name || '').toLowerCase());
  const suggestions = [];

  if (paths.some((p) => p.includes('auth') || p.includes('login') || p.includes('token'))) {
    suggestions.push('How does user authentication and session validation work in this project?');
  }
  if (paths.some((p) => p.includes('api') || p.includes('client') || p.includes('fetch'))) {
    suggestions.push('How are HTTP requests, retries, and errors handled in the API client?');
  }
  if (paths.some((p) => p.includes('db') || p.includes('database') || p.includes('storage'))) {
    suggestions.push('How does this codebase manage database or storage connections?');
  }
  if (paths.some((p) => p.includes('config') || p.includes('readme'))) {
    suggestions.push('What are the main configuration options and architecture of this project?');
  }

  const defaults = [
    'Give me a high-level architectural overview of the loaded files.',
    'What are the key exported functions and classes in this workspace?',
    'Where is error handling implemented across these files?',
    'How do the main modules in this codebase interact with each other?',
  ];

  for (const q of defaults) {
    if (suggestions.length >= 4) break;
    if (!suggestions.includes(q)) suggestions.push(q);
  }

  return suggestions.slice(0, 4);
}
