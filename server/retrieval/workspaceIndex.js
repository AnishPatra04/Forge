import { createHash } from 'node:crypto';
import { extractAstMetadata } from '../../src/utils/astParser.js';
import { chunkWorkspaceFiles } from '../../src/utils/codeChunker.js';
import { createBm25Index } from '../../src/utils/hybridSearch.js';
import { getEmbeddingKey } from '../../src/utils/vectorIndex.js';
import {
  getFileExtension,
  getFileNameFromPath,
  isSupportedFile,
  normalizeFilePath,
} from '../../src/constants/fileTypes.js';

export const MAX_WORKSPACE_FILES = 2000;
export const MAX_WORKSPACE_CHARS = 15 * 1024 * 1024;
const MAX_WORKSPACES = 3;
const EMBED_BATCH_SIZE = 16;
const EMBED_RETRY_AFTER_MS = 60_000;

export class WorkspaceError extends Error {
  constructor(message, { status = 400, code = 'INVALID_WORKSPACE' } = {}) {
    super(message);
    this.name = 'WorkspaceError';
    this.status = status;
    this.code = code;
  }
}

function validateFiles(rawFiles) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new WorkspaceError('A non-empty "files" array is required.');
  }
  const tooLarge = (message) =>
    new WorkspaceError(message, { status: 413, code: 'WORKSPACE_TOO_LARGE' });
  if (rawFiles.length > MAX_WORKSPACE_FILES) {
    throw tooLarge(`A workspace can hold at most ${MAX_WORKSPACE_FILES} files.`);
  }

  const byPath = new Map();
  let totalChars = 0;
  for (const raw of rawFiles) {
    const filePath = normalizeFilePath(raw?.path);
    if (!filePath || filePath.split('/').includes('..') || !isSupportedFile(filePath)) {
      throw new WorkspaceError(`Unsupported or unsafe file path: "${String(raw?.path).slice(0, 200)}".`);
    }
    if (typeof raw.content !== 'string') {
      throw new WorkspaceError(`File "${filePath}" has no text content.`);
    }
    if (byPath.has(filePath)) throw new WorkspaceError(`Duplicate file path: "${filePath}".`);
    totalChars += raw.content.length;
    if (totalChars > MAX_WORKSPACE_CHARS) throw tooLarge('The workspace is too large to index.');
    byPath.set(filePath, {
      content: raw.content,
      lastModified: Number.isFinite(raw.lastModified) ? raw.lastModified : null,
    });
  }
  return byPath;
}

function computeWorkspaceId(byPath) {
  const hash = createHash('sha256');
  for (const filePath of Array.from(byPath.keys()).sort()) {
    const { content, lastModified } = byPath.get(filePath);
    hash.update(JSON.stringify([filePath, lastModified, content]));
  }
  return hash.digest('hex').slice(0, 32);
}

/**
 * Holds the indexed workspaces in memory. Source code is never written to disk; only
 * vectors are, through the embedding cache.
 *
 * @param {{ models: object, cache: object }} deps
 */
export function createWorkspaceStore({ models, cache, now = Date.now }) {
  const workspaces = new Map(); // id -> workspace, least recently used first

  async function embedWorkspace(workspace) {
    const { embedding } = workspace;
    const vectors = new Map();
    const missing = new Map();
    for (const chunk of workspace.chunks) {
      const key = getEmbeddingKey(chunk, models.embeddingModelId);
      const cached = await cache.get(key);
      if (cached) {
        vectors.set(chunk.chunkId, cached);
        embedding.reused++;
      } else {
        if (!missing.has(key)) missing.set(key, []);
        missing.get(key).push(chunk);
      }
    }

    const pending = Array.from(missing.entries());
    for (let i = 0; i < pending.length; i += EMBED_BATCH_SIZE) {
      if (!workspaces.has(workspace.id)) return; // evicted while indexing
      const batch = pending.slice(i, i + EMBED_BATCH_SIZE);
      const embedded = await models.embed(batch.map(([, [chunk]]) => chunk.searchText));
      const entries = batch.map(([key], j) => [key, embedded[j]]);
      if (entries.some(([, v]) => v?.length !== models.dimensions || !v.every(Number.isFinite))) {
        throw new Error('The embedding model returned an invalid vector.');
      }
      await cache.addMany(entries);
      batch.forEach(([, chunks], j) => {
        for (const chunk of chunks) vectors.set(chunk.chunkId, Float32Array.from(embedded[j]));
      });
      embedding.embedded += batch.length;
    }

    // Published only once complete: partial vectors would skew ranking toward early files
    workspace.vectorMap = vectors;
    embedding.state = 'ready';
  }

  function startEmbedding(workspace) {
    workspace.embedding = {
      state: 'indexing',
      reused: 0,
      embedded: 0,
      total: workspace.chunks.length,
      error: null,
    };
    workspace.indexing = embedWorkspace(workspace).catch((err) => {
      workspace.embedding.state = 'failed';
      workspace.embedding.error = err?.message || 'Embedding failed.';
      workspace.embeddingFailedAt = now();
    });
  }

  function build(id, byPath, projectName) {
    const files = Array.from(byPath, ([filePath, { content, lastModified }]) => ({
      id: filePath,
      path: filePath,
      name: getFileNameFromPath(filePath),
      extension: getFileExtension(filePath),
      content,
      lastModified,
      astMetadata: extractAstMetadata(content, filePath),
    }));
    const linesByPath = new Map(files.map((f) => [f.path, f.content.split('\n')]));
    const chunks = chunkWorkspaceFiles(files);

    const workspace = {
      id,
      projectName,
      files,
      chunks,
      bm25Index: createBm25Index(chunks),
      vectorMap: new Map(),
      embedding: null, // set by startEmbedding

      /** The exact text of an indexed line range, or null if it does not exist. */
      readSpan(filePath, startLine, endLine) {
        const lines = linesByPath.get(filePath);
        if (!lines || startLine < 1 || endLine < startLine || endLine > lines.length) return null;
        return lines.slice(startLine - 1, endLine).join('\n');
      },
    };

    // Same interface as the browser's vector index, so retrieveRagContext serves both
    workspace.vectorIndex = {
      getStatus: () => ({ status: workspace.embedding.state }),
      getVectorMap: () => workspace.vectorMap,
      embedQuery: async (query) => (await models.embed([query]))[0] || null,
    };
    return workspace;
  }

  return {
    /** Indexes a workspace. Lexical search works on return; vectors follow in the background. */
    upsert({ files, projectName }) {
      const byPath = validateFiles(files);
      const id = computeWorkspaceId(byPath);
      const existing = this.get(id);
      if (existing) {
        existing.projectName = projectName;
        return { workspace: existing, reused: true };
      }

      const workspace = build(id, byPath, projectName);
      workspaces.set(id, workspace);
      while (workspaces.size > MAX_WORKSPACES) workspaces.delete(workspaces.keys().next().value);

      startEmbedding(workspace);
      return { workspace, reused: false };
    },

    get(id) {
      const workspace = workspaces.get(id);
      if (!workspace) return null;
      workspaces.delete(id);
      workspaces.set(id, workspace);
      // A failed model download should not leave this workspace lexical-only for good
      const failed = workspace.embedding.state === 'failed';
      if (failed && now() - workspace.embeddingFailedAt > EMBED_RETRY_AFTER_MS) {
        startEmbedding(workspace);
      }
      return workspace;
    },
  };
}
