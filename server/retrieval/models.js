import path from 'node:path';
import { EMBEDDING_MODEL_ID, EMBEDDING_DIMENSIONS } from '../../src/utils/vectorIndex.js';
import { RERANKER_MODEL_ID } from '../../src/utils/reranker.js';

const RETRY_AFTER_FAILURE_MS = 60_000;

/** Loads a model once, on demand. A failed load can be retried after a cool-down. */
function lazyModel(load) {
  let promise = null;
  let state = 'idle';
  let error = null;
  let failedAt = 0;
  return {
    status: () => ({ state, error }),
    get() {
      if (state === 'failed' && Date.now() - failedAt > RETRY_AFTER_FAILURE_MS) promise = null;
      if (!promise) {
        state = 'loading';
        promise = load().then(
          (model) => {
            state = 'ready';
            error = null;
            return model;
          },
          (err) => {
            state = 'failed';
            error = err?.message || 'Model failed to load.';
            failedAt = Date.now();
            throw err;
          }
        );
        promise.catch(() => {}); // callers see the rejection; an unobserved preload must not crash
      }
      return promise;
    },
  };
}

/**
 * Local ONNX models, run in Node with the transformers package the browser already uses.
 * Weights download once from Hugging Face into `cacheDir`.
 *
 * @param {{ cacheDir: string }} options
 */
export function createLocalModels({ cacheDir }) {
  const importTransformers = async () => {
    const transformers = await import('@huggingface/transformers');
    transformers.env.cacheDir = path.join(cacheDir, 'models');
    return transformers;
  };

  const embedder = lazyModel(async () => {
    const { pipeline } = await importTransformers();
    return pipeline('feature-extraction', EMBEDDING_MODEL_ID, { dtype: 'q4' });
  });

  const reranker = lazyModel(async () => {
    const { AutoTokenizer, AutoModelForSequenceClassification } = await importTransformers();
    const [tokenizer, model] = await Promise.all([
      AutoTokenizer.from_pretrained(RERANKER_MODEL_ID),
      AutoModelForSequenceClassification.from_pretrained(RERANKER_MODEL_ID, { dtype: 'q8' }),
    ]);
    return { tokenizer, model };
  });

  return {
    embeddingModelId: EMBEDDING_MODEL_ID,
    dimensions: EMBEDDING_DIMENSIONS,
    rerankerModelId: RERANKER_MODEL_ID,

    status: () => ({ embedder: embedder.status(), reranker: reranker.status() }),
    preload() {
      embedder.get();
      reranker.get();
    },

    /** @returns {Promise<number[][]>} */
    async embed(texts) {
      const extractor = await embedder.get();
      const output = await extractor(texts, { pooling: 'mean', normalize: true });
      try {
        return output.tolist();
      } finally {
        output.dispose?.();
      }
    },

    /** Relevance logits, higher is better. @returns {Promise<number[]>} */
    async rerank(query, texts) {
      const { tokenizer, model } = await reranker.get();
      const scores = [];
      for (let i = 0; i < texts.length; i += 10) {
        const batch = texts.slice(i, i + 10);
        const inputs = tokenizer(new Array(batch.length).fill(query), {
          text_pair: batch,
          padding: true,
          truncation: true,
        });
        const { logits } = await model(inputs);
        scores.push(...Array.from(logits.data, Number));
      }
      return scores;
    },
  };
}
