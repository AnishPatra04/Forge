import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { createRateLimiter } from '../server/rateLimit.js';
import { createEmbeddingCache } from '../server/retrieval/embeddingCache.js';
import { createWorkspaceStore } from '../server/retrieval/workspaceIndex.js';
import { createFakeModels, createMemoryCache, fakeEmbed } from './helpers.js';

const FILES = [
  { path: 'src/retry.js', content: 'export function retryRequest(fn) {\n  return backoff(fn, 3);\n}\n' },
  { path: 'README.md', content: '# Retry\nRequests are retried three times.\n' },
];

let server;
let baseUrl;
let logs;
let prompts;

async function start(overrides = {}) {
  const models = overrides.models || createFakeModels();
  logs = [];
  prompts = [];
  const app = createApp({
    models,
    store: createWorkspaceStore({ models, cache: createMemoryCache() }),
    generate: async (request) => {
      prompts.push(request);
      return {
        text: overrides.text || 'It retries [S1].',
        model: 'model-that-answered',
        requestedModel: 'gemini-3.5-flash-lite',
        usage: { promptTokens: 1, outputTokens: 2, thoughtsTokens: 3, totalTokens: 6 },
        truncated: false,
      };
    },
    logRequest: (entry) => logs.push(entry),
    rateLimit: createRateLimiter({ perMinute: 100 }),
    ...overrides.deps,
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

const send = async (method, url, body) => {
  const res = await fetch(baseUrl + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const upload = async (files = FILES) => (await send('PUT', '/api/workspace', { files })).body.workspaceId;
const ask = (body) => send('POST', '/api/assistant/ask', { question: 'How does retryRequest work?', ...body });

beforeEach(() => start());
afterEach(() => server.close());

describe('assistant', () => {
  test('answers from the indexed files with verified, exact spans', async () => {
    const { status, body } = await ask({ workspaceId: await upload() });
    assert.equal(status, 200);
    assert.equal(body.abstained, false);
    assert.deepEqual(body.citationsUsed, ['S1']);
    for (const s of body.sources) {
      const file = FILES.find((f) => f.path === s.filePath);
      assert.ok(file.content.split('\n').slice(s.startLine - 1, s.endLine).join('\n').startsWith(s.snippet));
    }
  });

  test('refuses context supplied by the client', async () => {
    const contextChunks = [{ id: 'S1', filePath: 'made/up.js', startLine: 900, endLine: 999, content: 'x' }];
    const { status, body } = await ask({ workspaceId: await upload(), contextChunks });
    assert.equal(status, 400);
    assert.equal(body.code, 'CONTEXT_NOT_ACCEPTED');
    assert.equal(prompts.length, 0);
  });

  test('strips and reports citations that do not exist', async () => {
    server.close();
    await start({ text: 'True [S1]. False [S9].' });
    const { body } = await ask({ workspaceId: await upload() });
    assert.equal(body.answer, 'True [S1]. False.');
    assert.deepEqual(body.invalidCitations, ['S9']);
  });

  test('abstains without calling the LLM when nothing matches or relevance is low', async () => {
    server.close();
    await start({ models: createFakeModels({ rerank: (_q, texts) => texts.map(() => -10) }) });
    const workspaceId = await upload();
    const low = await ask({ workspaceId });
    assert.equal(low.status, 200);
    assert.equal(low.body.abstained, true);
    assert.equal(low.body.abstainReason, 'low_relevance');
    assert.equal(low.body.retrieval.topScore, -10);

    const none = await ask({ workspaceId, question: 'zzxcv', filters: { pathPrefix: 'nowhere/' } });
    assert.equal(none.body.abstainReason, 'no_matches');
    assert.equal(prompts.length, 0);
  });

  test('turns the model declining into the same structured response', async () => {
    server.close();
    await start({ text: 'INSUFFICIENT_CONTEXT' });
    const { body } = await ask({ workspaceId: await upload() });
    assert.equal(body.abstainReason, 'model_declined');
    assert.doesNotMatch(body.answer, /INSUFFICIENT_CONTEXT/);
  });

  test('asks for a sync when the workspace is unknown', async () => {
    const { status, body } = await ask({ workspaceId: 'gone' });
    assert.equal(status, 409);
    assert.equal(body.code, 'WORKSPACE_NOT_INDEXED');
  });

  test('logs the returned model name, tokens, scores and timings', async () => {
    await ask({ workspaceId: await upload() });
    const [entry] = logs;
    assert.equal(entry.model, 'model-that-answered');
    assert.equal(entry.requestedModel, 'gemini-3.5-flash-lite');
    assert.equal(entry.usage.thoughtsTokens, 3);
    assert.equal(entry.abstained, false);
    assert.ok(entry.chunks[0].chunkId && Number.isFinite(entry.chunks[0].rerankScore));
    assert.ok(Number.isFinite(entry.timings.totalMs));
  });
});

describe('agent route', () => {
  test('runs tools, answers with citations and logs each step', async () => {
    server.close();
    let turn = 0;
    const call = { name: 'read_span', args: { path: 'src/retry.js', startLine: 1, endLine: 3 } };
    await start({
      deps: {
        generate: async () => {
          const base = { model: 'm', requestedModel: 'm', usage: { totalTokens: 10 }, truncated: false };
          return turn++ === 0
            ? { ...base, text: '', functionCalls: [call], content: { role: 'model', parts: [{ functionCall: call }] } }
            : { ...base, text: 'It retries [S1].', functionCalls: [], content: {} };
        },
      },
    });
    const { status, body } = await send('POST', '/api/agent/ask', { question: 'How?', workspaceId: await upload() });
    assert.equal(status, 200);
    assert.deepEqual(body.citationsUsed, ['S1']);
    assert.equal(logs[0].route, 'agent.ask');
    assert.equal(logs[0].llmCalls, 2);
    assert.deepEqual(logs[0].steps.map((s) => [s.tool, s.ok]), [['read_span', true]]);
    assert.equal(logs[0].chunks[0].chunkId, 'src/retry.js:1-3');
    assert.doesNotMatch(JSON.stringify(logs), /backoff/, 'source code is not logged');
  });

  test('validates like the assistant', async () => {
    assert.equal((await send('POST', '/api/agent/ask', { question: '' })).status, 400);
    assert.equal((await send('POST', '/api/agent/ask', { question: 'q', workspaceId: 'gone' })).status, 409);
  });
});

describe('request protection', () => {
  test('excess requests get 429 with Retry-After and never reach the LLM', async () => {
    server.close();
    await start({ deps: { rateLimit: createRateLimiter({ perMinute: 5 }) } });
    const workspaceId = await upload();
    const results = await Promise.all(Array.from({ length: 20 }, () => ask({ workspaceId })));
    assert.equal(results.filter((r) => r.status === 200).length, 5);
    assert.equal(prompts.length, 5);
    const blocked = results.find((r) => r.status === 429);
    assert.equal(blocked.body.code, 'LOCAL_RATE_LIMITED');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  });

  test('requests for another host name are refused (DNS rebinding)', async () => {
    const status = await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/api/health`, { headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(status, 403);
  });

  test('unsafe or malformed workspaces are rejected', async () => {
    for (const files of [
      [], 'x', [{ path: '../secret.js', content: '' }], [{ path: 'a.exe', content: '' }],
      [{ path: 'a.js' }], [{ path: 'a.js', content: '' }, { path: './a.js', content: '' }],
    ]) {
      assert.equal((await send('PUT', '/api/workspace', { files })).status, 400);
    }
  });
});

describe('server-side index', () => {
  test('unchanged code is not embedded again after an edit elsewhere', async () => {
    const models = createFakeModels();
    const store = createWorkspaceStore({ models, cache: createMemoryCache() });
    const first = store.upsert({ files: FILES }).workspace;
    await first.indexing;
    const before = models.calls.embeddedTexts;

    const edited = [{ ...FILES[0], content: `const added = 1;\n\n${FILES[0].content}` }, FILES[1]];
    const second = store.upsert({ files: edited }).workspace;
    await second.indexing;
    assert.equal(models.calls.embeddedTexts - before, 1);
    assert.equal(second.vectorMap.size, second.chunks.length);
    assert.equal(store.upsert({ files: edited }).reused, true);
  });

  test('embedding failure leaves lexical search working, then recovers', async () => {
    const models = createFakeModels();
    const { embed } = models;
    models.embed = async () => { throw new Error('download failed'); };
    let time = 0;
    const store = createWorkspaceStore({ models, cache: createMemoryCache(), now: () => time });
    const { workspace } = store.upsert({ files: FILES });
    await workspace.indexing;
    assert.equal(workspace.embedding.state, 'failed');
    assert.ok(workspace.bm25Index.docCount > 0);

    models.embed = embed;
    time = 120_000;
    await store.get(workspace.id).indexing;
    assert.equal(workspace.embedding.state, 'ready');
  });

  test('the disk cache survives a restart and a torn last line', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'forge-cache-'));
    try {
      const options = { dir, modelId: 'org/model', dimensions: 384 };
      const cache = createEmbeddingCache(options);
      await cache.addMany([['k1', fakeEmbed('hello')]]);
      await appendFile(cache.filePath, '{"k":"torn","v":"AAA');
      await createEmbeddingCache(options).addMany([['k2', fakeEmbed('bye')]]);

      const reopened = createEmbeddingCache(options);
      assert.deepEqual(await reopened.get('k1'), Float32Array.from(fakeEmbed('hello')));
      assert.ok(await reopened.get('k2'));
      assert.equal(await reopened.get('torn'), null);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
