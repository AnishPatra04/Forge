import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { answerQuestion, retrieveForAnswer } from '../server/answer.js';
import { createWorkspaceStore } from '../server/retrieval/workspaceIndex.js';
import { getEmbeddingKey } from '../src/utils/vectorIndex.js';
import { exportBaselineCode } from './corpus.js';

/**
 * Each setup answers one question and returns the same shape:
 * ranking (chunks in retrieval order), context (what the model saw), answer, abstained,
 * model, usage and latency. All three share one Gemini client, model and corpus.
 */

async function embedAll(chunks, { models, cache }) {
  const vectorMap = new Map();
  for (const chunk of chunks) {
    const key = getEmbeddingKey(chunk, models.embeddingModelId);
    let vector = await cache.get(key);
    if (!vector) {
      [vector] = await models.embed([chunk.searchText]);
      await cache.addMany([[key, vector]]);
    }
    vectorMap.set(chunk.chunkId, Float32Array.from(vector));
  }
  return vectorMap;
}

/** The pre-upgrade pipeline, imported from the pinned commit. */
async function createBaselines(corpus, deps) {
  const dir = exportBaselineCode();
  const load = (file) => import(pathToFileURL(path.join(dir, file)).href);
  const [{ extractAstMetadata }, { chunkWorkspaceFiles }, search, rag, prompt] = await Promise.all([
    load('src/utils/astParser.js'),
    load('src/utils/codeChunker.js'),
    load('src/utils/hybridSearch.js'),
    load('src/utils/ragPipeline.js'),
    load('server/ragPrompt.js'),
  ]);

  const files = corpus.map((f) => ({
    ...f,
    id: f.path,
    name: f.path.split('/').pop(),
    extension: path.posix.extname(f.path),
    astMetadata: extractAstMetadata(f.content, f.path),
  }));
  const chunks = chunkWorkspaceFiles(files);
  const bm25Index = search.createBm25Index(chunks);
  const vectorMap = await embedAll(chunks, deps);
  const vectorIndex = {
    getStatus: () => ({ status: 'ready' }),
    getVectorMap: () => vectorMap,
    embedQuery: async (q) => (await deps.models.embed([q]))[0],
  };

  const rank = async (question, mode) =>
    search.retrieveRelevantChunks(files, question, {
      mode, chunks, bm25Index, vectorMap, queryVector: await vectorIndex.embedQuery(question), limit: 24,
    });

  const createSetup = (mode, retrieve) => ({
    rank: async (question) => (await rank(question, mode)).map((h) => h.chunk),
    async answer(question) {
      const startedAt = performance.now();
      const contextChunks = await retrieve(question);
      const retrievedAt = performance.now();
      const { systemInstruction, contents, sanitizedChunks } = prompt.buildRagPromptPayload({
        question, projectName: 'Forge', contextChunks,
      });
      const result = await deps.generate({ systemInstruction, contents, maxOutputTokens: 2048 });
      return {
        answer: result.text,
        abstained: false, // it has no structured abstention; the judge reads the wording
        context: sanitizedChunks,
        model: result.model,
        usage: result.usage,
        retrievalMs: retrievedAt - startedAt,
        totalMs: performance.now() - startedAt,
      };
    },
  });

  return {
    'vector-only': createSetup('semantic', async (question) =>
      rag.selectContextChunks(await rank(question, 'semantic')).contextChunks
    ),
    'current-hybrid': createSetup('hybrid', async (question) =>
      (await rag.retrieveRagContext({ question, files, chunks, bm25Index, vectorIndex })).contextChunks
    ),
  };
}

async function createUpgraded(corpus, deps) {
  const store = createWorkspaceStore(deps);
  const { workspace } = store.upsert({ files: corpus, projectName: 'Forge' });
  await workspace.indexing;
  if (workspace.embedding.state !== 'ready') throw new Error(workspace.embedding.error);

  return {
    retrieve: (question) => retrieveForAnswer({ workspace, question }, deps),
    async rank(question) {
      return (await this.retrieve(question)).rankedHits.map((h) => h.chunk);
    },
    async answer(question) {
      const result = await answerQuestion({ workspace, question }, deps);
      if (!result.retrieval.reranked || !result.retrieval.semanticUsed) {
        throw new Error(`Retrieval was degraded: ${result.retrieval.rerankError || 'no vectors'}`);
      }
      return {
        answer: result.answer,
        abstained: result.abstained,
        abstainReason: result.abstainReason,
        invalidCitations: result.invalidCitations,
        topScore: result.retrieval.topScore,
        context: result.sources.map((s) => ({
          ...s,
          content: workspace.readSpan(s.filePath, s.startLine, s.endLine),
        })),
        model: result.model,
        usage: result.usage,
        retrievalMs: result.timings.totalMs - result.timings.generateMs,
        totalMs: result.timings.totalMs,
      };
    },
  };
}

export async function createSetups(corpus, deps) {
  return {
    ...(await createBaselines(corpus, deps)),
    upgraded: await createUpgraded(corpus, deps),
  };
}
