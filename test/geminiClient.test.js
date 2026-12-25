import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { backoffDelayMs, DEFAULT_GEMINI_MODEL, generateGeminiAnswer } from '../server/geminiClient.js';

const saved = { ...process.env };
before(() => {
  process.env.GEMINI_API_KEY = 'test-key';
  delete process.env.GEMINI_MODEL;
});
after(() => {
  process.env = saved;
});

const ok = (extra = {}) =>
  Response.json({ candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }], ...extra });
const fail = (status, message = 'x', init = {}) =>
  Response.json({ error: { message, ...init.error } }, { status, headers: init.headers });

/** Answers each call with the next scripted response. */
function script(...steps) {
  const fetchImpl = async () => {
    const step = steps[Math.min(fetchImpl.calls++, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step();
  };
  fetchImpl.calls = 0;
  return fetchImpl;
}
const call = (fetchImpl, deps = {}, params = {}) =>
  generateGeminiAnswer({ systemInstruction: {}, contents: [], ...params }, { fetchImpl, random: () => 0, ...deps });

describe('retries', () => {
  test('429, 5xx and network errors are retried until one succeeds', async () => {
    const fetchImpl = script(() => fail(429), new TypeError('socket hang up'), () => ok());
    assert.equal((await call(fetchImpl)).attempts, 3);
  });

  test('gives up after three attempts with the last error', async () => {
    const fetchImpl = script(() => fail(503));
    await assert.rejects(call(fetchImpl), { code: 'UPSTREAM_ERROR', retryable: true });
    assert.equal(fetchImpl.calls, 3);
  });

  test('bad requests and bad keys are not retried', async () => {
    for (const [response, code] of [
      [() => fail(400, 'bad field'), 'UPSTREAM_ERROR'],
      [() => fail(400, 'API key not valid'), 'INVALID_API_KEY'],
      [() => fail(403), 'INVALID_API_KEY'],
      [() => fail(404), 'MODEL_UNAVAILABLE'],
    ]) {
      const fetchImpl = script(response);
      await assert.rejects(call(fetchImpl), { code });
      assert.equal(fetchImpl.calls, 1);
    }
  });

  test('does not wait for a Retry-After that would pass the deadline', async () => {
    for (const init of [
      { headers: { 'retry-after': '60' } },
      { error: { details: [{ retryDelay: '60s' }] } },
    ]) {
      const fetchImpl = script(() => fail(429, 'quota', init));
      const startedAt = Date.now();
      await assert.rejects(call(fetchImpl, { timeoutMs: 5000 }), { code: 'RATE_LIMITED' });
      assert.equal(fetchImpl.calls, 1);
      assert.ok(Date.now() - startedAt < 1000);
    }
  });

  test('an exhausted daily quota is reported at once, not retried', async () => {
    const violations = [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }];
    const fetchImpl = script(() => fail(429, 'quota', { error: { details: [{ violations }] } }));
    await assert.rejects(call(fetchImpl), { code: 'DAILY_QUOTA_EXHAUSTED', retryable: false });
    assert.equal(fetchImpl.calls, 1);
  });

  test('waits at least as long as Retry-After asks', async () => {
    const startedAt = Date.now();
    await call(script(() => fail(429, 'q', { headers: { 'retry-after': '0.2' } }), () => ok()));
    assert.ok(Date.now() - startedAt >= 190);
  });
});

test('backoff grows exponentially, is capped, and is spread by full jitter', () => {
  assert.deepEqual([0, 1, 2, 10].map((n) => backoffDelayMs(n, () => 1)), [500, 1000, 2000, 8000]);
  assert.equal(backoffDelayMs(3, () => 0), 0);
  const delays = new Set(Array.from({ length: 50 }, () => backoffDelayMs(4)));
  assert.ok(delays.size > 25, 'delays should differ between callers');
});

describe('deadline', () => {
  test('covers a real response whose body stalls after the headers', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"candidates":');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const startedAt = Date.now();
    try {
      await assert.rejects(call((_u, init) => fetch(url, init), { timeoutMs: 300 }), { code: 'TIMEOUT', status: 504 });
      assert.ok(Date.now() - startedAt < 1500);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test('a cancelled caller stops the upstream call', async () => {
    const controller = new AbortController();
    const hang = (_u, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const pending = call(hang, {}, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { code: 'CANCELLED' });
  });
});

describe('response reporting', () => {
  test('the pinned default model is requested', async () => {
    let url;
    await call(async (u) => ((url = u), ok()));
    assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
    assert.match(url, /models\/gemini-3\.5-flash-lite:generateContent$/);
  });

  test('the model that actually answered is reported, with thinking tokens', async () => {
    const result = await call(script(() => ok({
      modelVersion: 'some-other-model',
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 90, totalTokenCount: 105 },
    })));
    assert.equal(result.model, 'some-other-model');
    assert.equal(result.requestedModel, DEFAULT_GEMINI_MODEL);
    assert.deepEqual(result.usage, { promptTokens: 10, outputTokens: 5, thoughtsTokens: 90, totalTokens: 105 });
  });

  test('tool calls are returned with the unmodified model turn', async () => {
    const content = { role: 'model', parts: [{ functionCall: { name: 'f', args: { a: 1 } }, thoughtSignature: 'sig' }] };
    let sent;
    const result = await call(
      async (_u, init) => ((sent = JSON.parse(init.body)), Response.json({ candidates: [{ content, finishReason: 'STOP' }] })),
      {},
      { tools: [{ functionDeclarations: [] }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }
    );
    assert.deepEqual(result.functionCalls, [{ name: 'f', args: { a: 1 } }]);
    assert.deepEqual(result.content, content);
    assert.equal(sent.toolConfig.functionCallingConfig.mode, 'AUTO');
  });

  test('cut-off answers are flagged, and empty ones are errors', async () => {
    const cut = (parts) => () => Response.json({ candidates: [{ content: { parts }, finishReason: 'MAX_TOKENS' }] });
    assert.equal((await call(script(cut([{ text: 'half' }])))).truncated, true);
    await assert.rejects(call(script(cut([]))), { code: 'OUTPUT_TRUNCATED' });
  });
});
