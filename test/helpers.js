import { extractAstMetadata } from '../src/utils/astParser.js';
import { chunkWorkspaceFiles } from '../src/utils/codeChunker.js';
import { createBm25Index } from '../src/utils/hybridSearch.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID } from '../src/utils/vectorIndex.js';
import { getFileExtension, getFileNameFromPath } from '../src/constants/fileTypes.js';

export function makeFile(path, content, extra = {}) {
  return {
    id: path,
    path,
    name: getFileNameFromPath(path),
    extension: getFileExtension(path),
    content,
    astMetadata: extractAstMetadata(content, path),
    ...extra,
  };
}

export function makeCorpus(contentsByPath) {
  const files = Object.entries(contentsByPath).map(([path, content]) => makeFile(path, content));
  const chunks = chunkWorkspaceFiles(files);
  return { files, chunks, bm25Index: createBm25Index(chunks) };
}

/** Deterministic stand-in embedding: a bag of words hashed into the vector. */
export function fakeEmbed(text) {
  const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) || []) {
    let h = 7;
    for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vector[h % EMBEDDING_DIMENSIONS] += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

/** Models with the same interface as createLocalModels, and call counters. */
export function createFakeModels({ rerank = (_query, texts) => texts.map(() => 5) } = {}) {
  const calls = { embeddedTexts: 0, rerank: 0 };
  return {
    calls,
    embeddingModelId: EMBEDDING_MODEL_ID,
    dimensions: EMBEDDING_DIMENSIONS,
    status: () => ({}),
    preload() {},
    async embed(texts) {
      calls.embeddedTexts += texts.length;
      return texts.map(fakeEmbed);
    },
    async rerank(query, texts) {
      calls.rerank++;
      return rerank(query, texts);
    },
  };
}

export function createMemoryCache() {
  const map = new Map();
  return {
    get: async (key) => map.get(key) || null,
    addMany: async (entries) => entries.forEach(([k, v]) => map.set(k, Float32Array.from(v))),
  };
}
