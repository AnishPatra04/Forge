import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { retrieveRagContext, selectContextChunks } from '../src/utils/ragPipeline.js';
import { retrieveRelevantChunks } from '../src/utils/hybridSearch.js';
import { fakeEmbed, makeCorpus } from './helpers.js';

const corpus = makeCorpus({
  'src/retry.js': 'export function retryRequest(fn) {\n  return backoff(fn);\n}\n',
  'src/cache.js': 'export function readCache(key) {\n  return cache.get(key);\n}\n',
  'server/limits.js': 'export function rateLimitRequest(req) {\n  return req.count < 5;\n}\n',
  'docs/retry.md': '# Retry request policy\nEvery request is retried three times.\n',
});
const vectorIndex = {
  getStatus: () => ({ status: 'ready' }),
  getVectorMap: () => new Map(corpus.chunks.map((c) => [c.chunkId, fakeEmbed(c.searchText)])),
  embedQuery: async (q) => fakeEmbed(q),
};
const paths = (result) => result.sources.map((s) => s.filePath);

describe('single search pass', () => {
  test('the lexical index is scanned exactly once per question', async () => {
    let scans = 0;
    const counted = {
      ...corpus.bm25Index,
      get docs() {
        scans++;
        return corpus.bm25Index.docs;
      },
    };
    await retrieveRagContext({ ...corpus, bm25Index: counted, question: 'retry request' });
    assert.equal(scans, 1);
  });

  test('results are exactly the fused hits, in order', async () => {
    const question = 'retry request';
    const fused = retrieveRelevantChunks(corpus.files, question, { ...corpus, limit: 24 });
    const result = await retrieveRagContext({ ...corpus, question, prefixFallback: false });
    assert.deepEqual(result.sources.map((s) => s.chunkId), fused.map((h) => h.chunk.chunkId));
  });
});

describe('reranking', () => {
  const preferCache = async (_q, texts) => texts.map((t) => (t.includes('retried three') ? 8 : -2));

  test('reorders candidates and keeps the requested number', async () => {
    const result = await retrieveRagContext({
      ...corpus, question: 'retry request', reranker: preferCache, maxChunks: 2,
    });
    assert.equal(result.reranked, true);
    assert.equal(paths(result)[0], 'docs/retry.md');
    assert.equal(result.topScore, 8);
    assert.equal(result.sources.length, 2);
  });

  test('a broken reranker falls back to fused order and says so', async () => {
    for (const reranker of [async () => { throw new Error('no model'); }, async () => [NaN]]) {
      const result = await retrieveRagContext({
        ...corpus, question: 'retry request', reranker, minRerankScore: 0,
      });
      assert.equal(result.reranked, false);
      assert.ok(result.rerankError);
      assert.ok(result.sources.length > 0);
      assert.equal(result.insufficientContext, null);
    }
  });
});

describe('abstention', () => {
  test('low reranker scores give a structured reason', async () => {
    const result = await retrieveRagContext({
      ...corpus, question: 'retry request', reranker: async (_q, t) => t.map(() => -9), minRerankScore: -6,
    });
    assert.deepEqual(result.insufficientContext, { reason: 'low_relevance', topScore: -9, threshold: -6 });
  });

  test('no matches at all gives a structured reason', async () => {
    const result = await retrieveRagContext({ ...corpus, question: 'zzxcv qwoeiu', prefixFallback: false });
    assert.deepEqual(result.insufficientContext, { reason: 'no_matches' });
  });
});

describe('ablation switches and filters', () => {
  test('mode selects vector-only, lexical-only or hybrid', async () => {
    const run = (mode) => retrieveRagContext({ ...corpus, vectorIndex, mode, question: 'retry request' });
    const sourcesOf = async (mode) => new Set((await run(mode)).sources.flatMap((s) => s.matchSources));
    assert.deepEqual(await sourcesOf('semantic'), new Set(['semantic']));
    assert.ok(!(await sourcesOf('keyword')).has('semantic'));
    assert.deepEqual(await sourcesOf('hybrid'), new Set(['bm25', 'semantic']));
  });

  test('metadata filters restrict both search arms', async () => {
    const run = async (filters) =>
      paths(await retrieveRagContext({
        ...corpus, vectorIndex, filters, question: 'retry request cache', prefixFallback: false,
      }));
    assert.deepEqual(await run({ pathPrefix: 'server/' }), ['server/limits.js']);
    assert.deepEqual(await run({ docType: 'docs' }), ['docs/retry.md']);
    assert.ok((await run({ extensions: ['js'] })).every((p) => p.endsWith('.js')));
    assert.deepEqual(await run({ modifiedAfter: Date.now() }), []);
  });
});

test('a chunk shortened to fit the prompt cites only the lines it kept', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}`);
  const chunk = { fileId: 'f', filePath: 'f.js', startLine: 101, endLine: 120, content: lines.join('\n') };
  const { contextChunks: [kept], sources: [source] } = selectContextChunks([{ chunk }], { maxChunkChars: 300 });
  const count = kept.content.split('\n').length;
  assert.ok(count < 20 && kept.truncated);
  assert.equal(kept.content, lines.slice(0, count).join('\n'));
  assert.equal(kept.endLine, 100 + count);
  assert.equal(source.endLine, kept.endLine);
});
