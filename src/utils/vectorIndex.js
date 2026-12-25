import { chunkWorkspaceFiles } from './codeChunker.js';
import { workspaceStorage } from './workspaceStorage.js';

export const EMBEDDING_MODEL_ID = 'onnx-community/all-MiniLM-L6-v2-ONNX';
export const EMBEDDING_DIMENSIONS = 384;

/**
 * Deterministic 64-bit content hash (cyrb53-style mixing), as 16 hex characters.
 * It is the embedding cache key, so 32 bits would risk two chunks sharing a vector.
 *
 * @param {string} text
 * @returns {string}
 */
export function computeContentHash(text = '') {
  const str = typeof text === 'string' ? text : '';
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
  return hex(h2) + hex(h1);
}

/**
 * Cache key for a chunk's embedding: exactly the text that is embedded, plus the model.
 * Line numbers and file ids are left out on purpose, so moving a function or re-importing
 * a repository does not re-embed code that has not changed.
 *
 * @param {object} chunk
 * @param {string} [modelId]
 * @returns {string}
 */
export function getEmbeddingKey(chunk, modelId = EMBEDDING_MODEL_ID) {
  return computeContentHash(`${modelId}\n${chunk.searchText || chunk.content || ''}`);
}

/**
 * Validates a cached or worker-returned embedding record.
 *
 * @param {object} record
 * @param {object} [options]
 * @returns {boolean}
 */
export function isValidEmbeddingRecord(
  record,
  { modelId = EMBEDDING_MODEL_ID, dimensions = EMBEDDING_DIMENSIONS } = {}
) {
  if (!record?.contentHash || record.modelId !== modelId) return false;
  const vec = record.vector;
  if (!vec || vec.length !== dimensions) return false;
  return Array.from(vec).every((v) => typeof v === 'number' && Number.isFinite(v));
}

function defaultWorkerFactory() {
  if (typeof Worker === 'undefined') return null;
  return new Worker(new URL('../workers/embeddingWorker.js', import.meta.url), {
    type: 'module',
  });
}

/**
 * Creates a client-side vector index backed by a Web Worker and persistent cache.
 * Handles cancellation, stale request rejection, and graceful degradation when unavailable.
 */
export function createVectorIndex({
  storage = workspaceStorage,
  workerFactory = defaultWorkerFactory,
  modelId = EMBEDDING_MODEL_ID,
  dimensions = EMBEDDING_DIMENSIONS,
} = {}) {
  const vectorMap = new Map(); // chunkId -> Float32Array
  const chunkFileMap = new Map(); // chunkId -> fileId
  const cache = new Map(); // embedding key (content hash) -> Float32Array

  let worker = null;
  let status = 'idle'; // 'idle' | 'loading_model' | 'indexing' | 'ready' | 'unavailable' | 'error'
  let lastError = null;
  let cacheLoaded = false;
  let cacheEpoch = 0;
  let nextRequestId = 0;
  let latestIndexSessionId = 0;
  let activeIndexRequestId = null;
  let activeQueryRequestId = null;
  const fileRemoveSeq = new Map(); // fileId -> monotonic removal counter
  const pendingRequests = new Map();

  function settlePending(requestId, outcome) {
    const entry = pendingRequests.get(requestId);
    if (!entry) return;
    pendingRequests.delete(requestId);
    entry.resolve(outcome);
  }

  function failAllPending(reason) {
    for (const [reqId, entry] of pendingRequests.entries()) {
      pendingRequests.delete(reqId);
      entry.resolve({ ok: false, cancelled: false, error: reason });
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    let created = null;
    try {
      created = workerFactory();
    } catch (err) {
      status = 'unavailable';
      lastError = err?.message || 'Web Worker could not be started.';
      return null;
    }

    if (!created) {
      status = 'unavailable';
      lastError = 'Web Workers are unavailable in this environment.';
      return null;
    }

    worker = created;
    worker.addEventListener('message', (event) => {
      const msg = event.data || {};
      const { type, requestId } = msg;

      if (type === 'MODEL_PROGRESS') {
        const pending = pendingRequests.get(requestId);
        pending?.onProgress?.({
          phase: 'loading_model',
          completed: 0,
          total: 0,
          info: msg.info,
        });
        return;
      }

      if (type === 'INDEX_PROGRESS') {
        if (requestId !== activeIndexRequestId) return;
        const pending = pendingRequests.get(requestId);
        pending?.onProgress?.({
          phase: 'indexing',
          completed: msg.completed,
          total: msg.total,
        });
        return;
      }

      if (type === 'CANCELLED') {
        settlePending(requestId, { ok: false, cancelled: true });
        return;
      }

      if (type === 'ERROR') {
        settlePending(requestId, { ok: false, cancelled: false, error: msg.error || 'Worker error' });
        return;
      }

      if (type === 'INIT_COMPLETE') {
        settlePending(requestId, { ok: true });
        return;
      }

      if (type === 'INDEX_COMPLETE') {
        settlePending(requestId, { ok: true, embeddings: msg.embeddings || [] });
        return;
      }

      if (type === 'QUERY_EMBEDDING') {
        settlePending(requestId, { ok: true, vector: msg.vector || null });
      }
    });

    worker.addEventListener('error', (event) => {
      const errMsg = event?.message || 'Embedding worker failed to load or crashed.';
      status = 'error';
      lastError = errMsg;
      activeIndexRequestId = null;
      activeQueryRequestId = null;
      failAllPending(errMsg);
      try {
        worker?.terminate?.();
      } catch {
        // Ignore termination failures
      }
      worker = null;
    });

    return worker;
  }

  function postWorkerRequest(type, payload, { onProgress, onStart } = {}) {
    const activeWorker = ensureWorker();
    if (!activeWorker) {
      return {
        requestId: null,
        promise: Promise.resolve({ ok: false, cancelled: false, unavailable: true, error: lastError }),
      };
    }

    const requestId = ++nextRequestId;
    const promise = new Promise((resolve) => {
      pendingRequests.set(requestId, { resolve, onProgress });
    });
    onStart?.(requestId);

    try {
      activeWorker.postMessage({ type, requestId, modelId, ...payload });
    } catch (err) {
      const errorMsg = err?.message || 'Failed to post message to embedding worker.';
      lastError = errorMsg;
      settlePending(requestId, { ok: false, cancelled: false, error: errorMsg });
    }
    return { requestId, promise };
  }

  function cancelRequest(requestId) {
    if (requestId === null || requestId === undefined) return;
    if (worker) {
      try {
        worker.postMessage({ type: 'CANCEL', requestId });
      } catch {
        // Ignore if worker already terminated
      }
    }
    settlePending(requestId, { ok: false, cancelled: true });
  }

  return {
    getStatus() {
      return {
        status,
        error: lastError,
        indexedChunkCount: vectorMap.size,
        modelId,
        dimensions,
      };
    },

    getVectorMap() {
      return vectorMap;
    },

    cancelIndexing() {
      latestIndexSessionId++;
      if (activeIndexRequestId !== null) {
        const reqId = activeIndexRequestId;
        activeIndexRequestId = null;
        cancelRequest(reqId);
      }
      if (status === 'loading_model' || status === 'indexing') {
        status = vectorMap.size > 0 ? 'ready' : 'idle';
      }
    },

    /** Loads persisted embeddings into the in-memory, content-addressed cache. */
    async restoreFromCache() {
      const epoch = cacheEpoch;
      const res = await storage.loadEmbeddings();
      if (epoch !== cacheEpoch) {
        return { ok: false, cancelled: true, restoredCount: 0 };
      }

      cacheLoaded = true;
      if (!res?.ok || !Array.isArray(res.data)) {
        return { ok: false, restoredCount: 0, error: res?.error || null };
      }

      let restoredCount = 0;
      for (const rec of res.data) {
        if (!isValidEmbeddingRecord(rec, { modelId, dimensions })) continue;
        cache.set(rec.contentHash, new Float32Array(rec.vector));
        restoredCount++;
      }
      return { ok: true, restoredCount };
    },

    async indexFiles(filesList = [], { chunks: providedChunks = null, onProgress = null } = {}) {
      this.cancelIndexing();
      const sessionId = latestIndexSessionId;

      const chunks = providedChunks || chunkWorkspaceFiles(filesList);
      if (chunks.length === 0) {
        vectorMap.clear();
        chunkFileMap.clear();
        status = 'idle';
        return { ok: true, indexedCount: 0, cachedCount: 0 };
      }

      const startRemoveSeqByFile = new Map();
      for (const chunk of chunks) {
        startRemoveSeqByFile.set(chunk.fileId, fileRemoveSeq.get(chunk.fileId) || 0);
      }
      const isFileRemovedSinceStart = (fileId) =>
        (fileRemoveSeq.get(fileId) || 0) !== startRemoveSeqByFile.get(fileId);

      if (!cacheLoaded) {
        const restoreRes = await this.restoreFromCache();
        if (sessionId !== latestIndexSessionId || restoreRes?.cancelled) {
          return { ok: false, cancelled: true, indexedCount: 0, cachedCount: 0 };
        }
      }

      const keyed = chunks.map((chunk) => ({ chunk, key: getEmbeddingKey(chunk, modelId) }));
      const currentKeys = new Set(keyed.map((k) => k.key));

      const assignVectors = () => {
        vectorMap.clear();
        chunkFileMap.clear();
        for (const { chunk, key } of keyed) {
          const vector = cache.get(key);
          if (!vector || isFileRemovedSinceStart(chunk.fileId)) continue;
          vectorMap.set(chunk.chunkId, vector);
          chunkFileMap.set(chunk.chunkId, chunk.fileId);
        }
      };

      // Identical text is embedded once, however many chunks share it
      const toEmbed = new Map();
      let cachedCount = 0;
      for (const { chunk, key } of keyed) {
        if (cache.has(key)) cachedCount++;
        else if (!toEmbed.has(key)) {
          toEmbed.set(key, {
            chunkId: key,
            fileId: chunk.fileId,
            contentHash: key,
            text: chunk.searchText || chunk.content || '',
          });
        }
      }
      assignVectors();

      const dropStaleCache = async () => {
        let dropped = false;
        for (const key of Array.from(cache.keys())) {
          if (!currentKeys.has(key)) dropped = cache.delete(key) || dropped;
        }
        if (dropped) await storage.retainEmbeddings(Array.from(currentKeys));
      };

      if (toEmbed.size === 0) {
        status = vectorMap.size > 0 ? 'ready' : 'idle';
        lastError = null;
        await dropStaleCache();
        return { ok: true, indexedCount: 0, cachedCount };
      }

      status = 'loading_model';
      lastError = null;
      let pendingReqId = null;
      const { requestId, promise } = postWorkerRequest(
        'INDEX_CHUNKS',
        { chunks: Array.from(toEmbed.values()) },
        {
          onStart: (id) => {
            pendingReqId = id;
            activeIndexRequestId = id;
          },
          onProgress: (prog) => {
            if (pendingReqId !== activeIndexRequestId) return;
            status = prog.phase === 'indexing' ? 'indexing' : 'loading_model';
            onProgress?.(prog);
          },
        }
      );

      if (requestId === null) {
        return { ok: false, unavailable: true, error: lastError, indexedCount: 0, cachedCount };
      }

      const workerResult = await promise;
      if (activeIndexRequestId === requestId) activeIndexRequestId = null;

      if (workerResult.cancelled || sessionId !== latestIndexSessionId) {
        return { ok: false, cancelled: true, indexedCount: 0, cachedCount };
      }

      if (!workerResult.ok) {
        status = workerResult.unavailable ? 'unavailable' : 'error';
        lastError = workerResult.error || 'Failed to generate embeddings.';
        return {
          ok: false,
          unavailable: Boolean(workerResult.unavailable),
          error: lastError,
          indexedCount: 0,
          cachedCount,
        };
      }

      const newRecords = [];
      for (const item of workerResult.embeddings || []) {
        const record = {
          contentHash: item?.contentHash,
          modelId,
          dimensions,
          vector: Array.from(item?.vector || []),
        };
        if (!isValidEmbeddingRecord(record, { modelId, dimensions })) continue;
        cache.set(record.contentHash, new Float32Array(record.vector));
        newRecords.push(record);
      }
      assignVectors();

      if (newRecords.length > 0) await storage.saveEmbeddings(newRecords);
      if (sessionId !== latestIndexSessionId) {
        return { ok: false, cancelled: true, indexedCount: 0, cachedCount };
      }
      await dropStaleCache();

      status = vectorMap.size > 0 ? 'ready' : 'idle';
      lastError = null;
      return { ok: true, indexedCount: newRecords.length, cachedCount };
    },

    async embedQuery(query = '') {
      const trimmed = typeof query === 'string' ? query.trim() : '';
      if (!trimmed) return null;

      if (activeQueryRequestId !== null) {
        const prevId = activeQueryRequestId;
        activeQueryRequestId = null;
        cancelRequest(prevId);
      }

      const { requestId, promise } = postWorkerRequest('EMBED_QUERY', { query: trimmed });
      if (requestId === null) {
        return null;
      }

      activeQueryRequestId = requestId;
      const result = await promise;

      if (result.cancelled || activeQueryRequestId !== requestId) {
        return null;
      }

      activeQueryRequestId = null;
      if (!result.ok || !result.vector) {
        return null;
      }

      const vec = result.vector;
      if (typeof vec.length !== 'number' || vec.length !== dimensions) {
        return null;
      }

      for (let i = 0; i < vec.length; i++) {
        if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) {
          return null;
        }
      }

      return new Float32Array(vec);
    },

    removeFile(fileId) {
      if (!fileId) return;
      fileRemoveSeq.set(fileId, (fileRemoveSeq.get(fileId) || 0) + 1);
      for (const [chunkId, ownerId] of Array.from(chunkFileMap.entries())) {
        if (ownerId === fileId) {
          chunkFileMap.delete(chunkId);
          vectorMap.delete(chunkId);
        }
      }
      if (vectorMap.size === 0 && status === 'ready') {
        status = 'idle';
      }
    },

    clear() {
      this.cancelIndexing();
      if (activeQueryRequestId !== null) {
        const qId = activeQueryRequestId;
        activeQueryRequestId = null;
        cancelRequest(qId);
      }
      cacheEpoch++;
      fileRemoveSeq.clear();
      vectorMap.clear();
      chunkFileMap.clear();
      cache.clear();
      cacheLoaded = false; // the next index run reuses whatever storage still holds
      if (status !== 'unavailable') {
        status = 'idle';
        lastError = null;
      }
    },

    dispose() {
      this.clear();
      if (worker) {
        try {
          worker.terminate?.();
        } catch {
          // Ignore termination failures
        }
        worker = null;
      }
    },
  };
}
