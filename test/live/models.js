/**
 * Live checks against the real models: `npm run test:live`.
 * Downloads the local model weights on first run, and makes one small Gemini call if
 * GEMINI_API_KEY is set. Kept out of `npm test` so that stays fast, offline and free.
 */
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chunkFile } from '../../src/utils/codeChunker.js';
import { countTokens } from '../../src/utils/wordPiece.js';
import { EMBEDDING_MODEL_ID } from '../../src/utils/vectorIndex.js';
import { generateGeminiAnswer, getGeminiConfig } from '../../server/geminiClient.js';
import { createLocalModels } from '../../server/retrieval/models.js';
import { makeFile } from '../helpers.js';

const ROOT = path.join(import.meta.dirname, '../..');
const models = createLocalModels({ cacheDir: path.join(ROOT, '.forge') });

test('embeddings are 384-dimensional and place related text closer', async () => {
  const [query, related, unrelated] = await models.embed([
    'retry a failed network request',
    'function retryRequest(fn) { return backoff(fn); }',
    '.button { color: red; }',
  ]);
  const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
  assert.equal(query.length, 384);
  assert.ok(dot(query, related) > dot(query, unrelated));
});

test('chunk token counts match the real tokenizer and stay within 512', async () => {
  const { AutoTokenizer } = await import('@huggingface/transformers');
  const tokenizer = await AutoTokenizer.from_pretrained(EMBEDDING_MODEL_ID);
  let largest = 0;
  for (const name of readdirSync(path.join(ROOT, 'src'), { recursive: true })) {
    if (!/\.jsx?$/.test(name)) continue;
    const file = makeFile(name, readFileSync(path.join(ROOT, 'src', name), 'utf8'));
    for (const chunk of chunkFile(file)) {
      const actual = tokenizer.encode(chunk.searchText).length;
      largest = Math.max(largest, actual);
      // Text that spells out a special token, like "[SEP]", is counted slightly high: safe
      assert.ok(countTokens(chunk.searchText) + 2 >= actual, `${chunk.chunkId} is under-counted`);
    }
  }
  console.log(`Largest chunk: ${largest} tokens`);
  assert.ok(largest <= 512);
});

test('the reranker ranks the relevant function first', async () => {
  const scores = await models.rerank('How are failed requests retried?', [
    '.button { color: red; }',
    'src/retry.js | function retryRequest\n// Retries a failed request three times with backoff',
    'export const VERSION = "1.0.0";',
  ]);
  console.log('Reranker scores (irrelevant, relevant, irrelevant):', scores);
  assert.ok(scores[1] > scores[0] && scores[1] > scores[2]);
});

test('Gemini answers with the pinned model', { skip: !getGeminiConfig().isConfigured }, async () => {
  const result = await generateGeminiAnswer({
    systemInstruction: { parts: [{ text: 'Reply with one word.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Say ok.' }] }],
  });
  console.log(`Requested ${result.requestedModel}, answered by ${result.model}`, result.usage);
  assert.ok(result.text);
});
