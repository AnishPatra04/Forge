import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { chunkWorkspaceFiles } from '../src/utils/codeChunker.js';
import { computeContentHash, createVectorIndex, getEmbeddingKey } from '../src/utils/vectorIndex.js';
import { createWorkspaceStorage } from '../src/utils/workspaceStorage.js';
import { fakeEmbed, makeFile } from './helpers.js';

const SOURCE = Array.from(
  { length: 6 },
  (_, i) => `export function fn${i}(x) {\n  return x + ${i};\n}\n`
).join('\n');

/** Stands in for the Web Worker and counts what it is asked to embed. */
function createWorker(stats) {
  let onMessage;
  return {
    addEventListener: (type, fn) => type === 'message' && (onMessage = fn),
    terminate() {},
    postMessage({ type, requestId, chunks }) {
      if (type !== 'INDEX_CHUNKS') return;
      stats.embedded += chunks.length;
      const embeddings = chunks.map((c) => ({ ...c, vector: fakeEmbed(c.text) }));
      queueMicrotask(() => onMessage({ data: { type: 'INDEX_COMPLETE', requestId, embeddings } }));
    },
  };
}

function createMemoryStorage() {
  const records = new Map();
  const storage = createWorkspaceStorage({
    isAvailable: () => true,
    loadEmbeddings: async () => Array.from(records.values()),
    saveEmbeddings: async (list) => list.forEach((r) => records.set(r.contentHash, r)),
    retainEmbeddings: async (keys) => {
      const keep = new Set(keys);
      for (const key of records.keys()) if (!keep.has(key)) records.delete(key);
    },
  });
  return { storage, records };
}

function setup() {
  const stats = { embedded: 0 };
  const { storage, records } = createMemoryStorage();
  const create = () => createVectorIndex({ storage, workerFactory: () => createWorker(stats) });
  return { stats, records, create };
}

describe('content-hash cache keys', () => {
  test('adding a line above does not re-embed unchanged functions', async () => {
    const { stats, create } = setup();
    const index = create();
    await index.indexFiles([makeFile('a.js', SOURCE)]);
    assert.equal(stats.embedded, 6);

    const edited = [makeFile('a.js', `const added = true;\n\n${SOURCE}`)];
    const result = await index.indexFiles(edited);
    assert.equal(stats.embedded, 7, 'only the new line is embedded');
    assert.equal(result.cachedCount, 6);
    for (const chunk of chunkWorkspaceFiles(edited)) {
      assert.ok(index.getVectorMap().has(chunk.chunkId), `${chunk.chunkId} has no vector`);
    }
  });

  test('editing one function re-embeds one chunk and drops the stale vector', async () => {
    const { stats, records, create } = setup();
    const index = create();
    await index.indexFiles([makeFile('a.js', SOURCE)]);
    await index.indexFiles([makeFile('a.js', SOURCE.replace('x + 3', 'x * 3'))]);
    assert.equal(stats.embedded, 7);
    assert.equal(records.size, 6);
  });

  test('re-importing the same repository with new file ids reuses every vector', async () => {
    const { stats, create } = setup();
    const index = create();
    await index.indexFiles([makeFile('a.js', SOURCE, { id: 'gh-1' })]);
    index.clear();
    await index.indexFiles([makeFile('a.js', SOURCE, { id: 'gh-2' })]);
    assert.equal(stats.embedded, 6);
    assert.equal(index.getVectorMap().size, 6);
  });

  test('vectors survive a page reload', async () => {
    const { stats, create } = setup();
    await create().indexFiles([makeFile('a.js', SOURCE)]);
    const reloaded = create();
    await reloaded.indexFiles([makeFile('a.js', SOURCE)]);
    assert.equal(stats.embedded, 6);
    assert.equal(reloaded.getStatus().status, 'ready');
  });

  test('the key ignores position but not text, path or model', () => {
    const [a] = chunkWorkspaceFiles([makeFile('a.js', 'function f() {}')]);
    const [moved] = chunkWorkspaceFiles([makeFile('a.js', '\n\nfunction f() {}')]);
    const [edited] = chunkWorkspaceFiles([makeFile('a.js', 'function f() { return }')]);
    const [otherFile] = chunkWorkspaceFiles([makeFile('b.js', 'function f() {}')]);
    assert.notEqual(a.chunkId, moved.chunkId);
    assert.equal(getEmbeddingKey(a), getEmbeddingKey(moved));
    const others = [getEmbeddingKey(edited), getEmbeddingKey(otherFile), getEmbeddingKey(a, 'x')];
    assert.ok(!others.includes(getEmbeddingKey(a)));
  });

  test('100,000 similar strings do not collide', () => {
    const seen = new Set();
    for (let i = 0; i < 100_000; i++) seen.add(computeContentHash(`return x + ${i};`));
    assert.equal(seen.size, 100_000);
  });
});

test('removing a file removes its vectors', async () => {
  const { create } = setup();
  const index = create();
  await index.indexFiles([makeFile('a.js', SOURCE), makeFile('b.js', 'function b() {}')]);
  index.removeFile('a.js');
  assert.equal(index.getVectorMap().size, 1);
});
