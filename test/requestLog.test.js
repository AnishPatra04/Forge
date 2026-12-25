import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { estimateCostUsd } from '../server/pricing.js';
import { createRequestLog } from '../server/requestLog.js';

let dir;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'forge-log-'));
});
afterEach(() => rm(dir, { recursive: true }));
const read = async (name = 'requests.jsonl') =>
  (await readFile(path.join(dir, name), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));

const usage = { promptTokens: 1_000_000, outputTokens: 60_000, thoughtsTokens: 40_000 };

test('cost counts thinking tokens as output, and is unknown for unpriced models', () => {
  assert.equal(estimateCostUsd('gemini-3.5-flash-lite', usage).toFixed(4), '0.5500');
  assert.equal(estimateCostUsd('some-new-model', usage), null);
  assert.equal(estimateCostUsd('gemini-3.5-flash-lite', null), 0);
});

test('entries are complete, ordered JSON lines with time and cost', async () => {
  const log = createRequestLog({ dir });
  await Promise.all(
    Array.from({ length: 50 }, (_, i) => log({ route: 'assistant.ask', i, model: 'gemini-3.5-flash-lite', usage }))
  );
  const entries = await read();
  assert.deepEqual(entries.map((e) => e.i), Array.from({ length: 50 }, (_, i) => i));
  assert.ok(entries.every((e) => !Number.isNaN(Date.parse(e.time)) && e.estimatedCostUsd > 0.5));
});

test('a request that never reached a model has no cost field', async () => {
  await createRequestLog({ dir })({ route: 'assistant.ask', abstained: true, model: null });
  assert.equal('estimatedCostUsd' in (await read())[0], false);
});

test('the log rotates instead of growing forever', async () => {
  const log = createRequestLog({ dir, maxBytes: 500 });
  for (let i = 0; i < 40; i++) await log({ i, pad: 'x'.repeat(50) });
  assert.deepEqual((await readdir(dir)).sort(), ['requests.1.jsonl', 'requests.jsonl']);
  assert.equal((await read()).at(-1).i, 39);
});

test('a write failure is reported but never thrown', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const blocked = path.join(dir, 'file');
  await writeFile(blocked, '');
  await createRequestLog({ dir: blocked })({ route: 'x' });
  assert.equal(error.mock.callCount(), 1);
});
