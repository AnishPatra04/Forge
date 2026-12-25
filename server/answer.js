import { retrieveRagContext } from '../src/utils/ragPipeline.js';
import {
  buildRagPromptPayload,
  INSUFFICIENT_CONTEXT_MARKER,
  validateCitations,
} from './ragPrompt.js';

/**
 * Lowest cross-encoder logit (roughly -11 to +11) the best source may have before Forge
 * declines without calling the LLM. Set with `npm run eval -- --calibrate` as the highest
 * value that blocked no answerable tuning question. It is deliberately lenient: the model
 * is a second gate and can still decline.
 */
export const DEFAULT_MIN_RERANK_SCORE = -4.1;
const RERANKER_WAIT_MS = 10_000;
const MAX_ANSWER_TOKENS = 4096;

const ABSTAIN_MESSAGES = {
  no_matches: 'Nothing in the indexed code matches this question, so I have not guessed an answer.',
  low_relevance:
    'The closest code I found is not relevant enough to support an answer, so I have not guessed one.',
  model_declined: 'The retrieved code does not contain enough information to answer this question.',
};

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The assistant's retrieval settings, in one place so evals measure what users get. */
export function retrieveForAnswer(
  { workspace, question, conversationHistory = [], filters = null },
  { models, minRerankScore = DEFAULT_MIN_RERANK_SCORE }
) {
  return retrieveRagContext({
    question,
    files: workspace.files,
    chunks: workspace.chunks,
    bm25Index: workspace.bm25Index,
    vectorIndex: workspace.vectorIndex,
    conversationHistory,
    filters,
    maxChunks: 5,
    prefixFallback: false,
    minRerankScore,
    // While the model is still downloading, answer without it rather than hang
    reranker: (query, texts) =>
      withTimeout(models.rerank(query, texts), RERANKER_WAIT_MS, 'The reranker is not ready yet.'),
  });
}

/**
 * Answers one question about an indexed workspace: retrieve, rerank, abstain or generate,
 * then validate citations. No HTTP here, so the eval harness can call it directly.
 *
 * @param {object} params
 * @param {object} params.workspace - From the workspace store
 * @param {string} params.question
 * @param {object} deps
 * @param {object} deps.models
 * @param {Function} deps.generate - generateGeminiAnswer or a stand-in
 */
export async function answerQuestion(
  { workspace, question, conversationHistory = [], filters = null, signal },
  { models, generate, minRerankScore = DEFAULT_MIN_RERANK_SCORE }
) {
  const startedAt = performance.now();
  const rag = await retrieveForAnswer(
    { workspace, question, conversationHistory, filters },
    { models, minRerankScore }
  );

  const result = {
    abstained: false,
    abstainReason: null,
    answer: null,
    sources: rag.sources,
    citationsUsed: [],
    invalidCitations: [],
    uncited: false,
    truncated: false,
    model: null,
    requestedModel: null,
    usage: null,
    retrieval: {
      mode: rag.retrievalMode,
      semanticUsed: rag.semanticUsed,
      reranked: rag.reranked,
      rerankError: rag.rerankError,
      topScore: rag.topScore,
      threshold: rag.reranked ? minRerankScore : null,
    },
    timings: { ...rag.timings, generateMs: 0, totalMs: 0 },
  };
  const finish = (changes) => {
    Object.assign(result, changes);
    result.timings.totalMs = Math.round(performance.now() - startedAt);
    return result;
  };
  const abstain = (reason, extra = {}) =>
    finish({ ...extra, abstained: true, abstainReason: reason, answer: ABSTAIN_MESSAGES[reason] });

  if (rag.insufficientContext) return abstain(rag.insufficientContext.reason);

  const generateStart = performance.now();
  const generated = await generate({
    ...buildRagPromptPayload({
      question,
      projectName: workspace.projectName,
      contextChunks: rag.contextChunks,
      conversationHistory,
    }),
    maxOutputTokens: MAX_ANSWER_TOKENS,
    signal,
  });
  result.timings.generateMs = Math.round(performance.now() - generateStart);

  const generation = {
    model: generated.model,
    requestedModel: generated.requestedModel,
    usage: generated.usage,
    truncated: Boolean(generated.truncated),
  };
  if (generated.text.trim().startsWith(INSUFFICIENT_CONTEXT_MARKER)) {
    return abstain('model_declined', generation);
  }
  return finish({
    ...generation,
    ...validateCitations(generated.text, rag.contextChunks, workspace.readSpan),
  });
}
