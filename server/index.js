import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { generateGeminiAnswer, getGeminiConfig, GeminiApiError } from './geminiClient.js';
import { runAgent } from './agent.js';
import { answerQuestion, DEFAULT_MIN_RERANK_SCORE } from './answer.js';
import { isDirectRun } from './isDirectRun.js';
import { createRateLimiter } from './rateLimit.js';
import { createRequestLog } from './requestLog.js';
import { createEmbeddingCache } from './retrieval/embeddingCache.js';
import { createLocalModels } from './retrieval/models.js';
import { createWorkspaceStore, WorkspaceError } from './retrieval/workspaceIndex.js';
import {
  buildFileReviewPrompt,
  buildBatchReviewPrompt,
  parseAndValidateReviewResponse,
  MAX_BATCH_FILES,
} from './reviewPrompt.js';
import {
  buildImpactPromptPayload,
  parseAndValidateImpactResponse,
} from './impactPrompt.js';

const MAX_QUESTION_CHARS = 2000;

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.forge');
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function createDefaultDeps() {
  const models = createLocalModels({ cacheDir: DATA_DIR });
  const cache = createEmbeddingCache({
    dir: DATA_DIR,
    modelId: models.embeddingModelId,
    dimensions: models.dimensions,
  });
  const minScore = Number.parseFloat(process.env.FORGE_MIN_RERANK_SCORE || '');
  return {
    models,
    store: createWorkspaceStore({ models, cache }),
    generate: generateGeminiAnswer,
    logRequest: createRequestLog({ dir: DATA_DIR }),
    rateLimit: createRateLimiter(),
    minRerankScore: Number.isFinite(minScore) ? minScore : DEFAULT_MIN_RERANK_SCORE,
  };
}

/** Aborts upstream work when the browser cancels or disconnects. */
function abortOnDisconnect(res) {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

/**
 * @param {object} [overrides] - Replace any default dependency, e.g. in tests
 */
export function createApp(overrides = {}) {
  const { models, store, generate, logRequest, rateLimit, minRerankScore } = {
    ...createDefaultDeps(),
    ...overrides,
  };
  const app = express();

  // The server holds source code, so refuse names other than this machine's own. Without
  // this, a website could point its domain at 127.0.0.1 and read responses (DNS rebinding).
  app.use((req, res, next) => {
    const hostname = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    if (LOCAL_HOSTNAMES.has(hostname) || process.env.HOST) return next();
    return res.status(403).json({
      ok: false,
      code: 'FORBIDDEN_HOST',
      error: 'The FORGE API only accepts requests from this computer.',
    });
  });

  // Allow local frontend access if called directly without Vite proxy
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    return next();
  });

  // Only the workspace upload may be large
  app.use('/api/workspace', express.json({ limit: '40mb' }));
  app.use(express.json({ limit: '512kb' }));

  app.get('/api/health', (_req, res) => {
    const { isConfigured, model } = getGeminiConfig();
    res.json({
      ok: true,
      status: 'running',
      provider: 'google-gemini',
      model,
      geminiConfigured: isConfigured,
      localModels: models.status(),
      endpoints: [
        '/api/health',
        '/api/workspace',
        '/api/assistant/ask',
        '/api/agent/ask',
        '/api/review/file',
        '/api/review/project-batch',
        '/api/impact/analyze',
      ],
    });
  });

  app.put('/api/workspace', (req, res) => {
    const { files, projectName } = req.body || {};
    try {
      const { workspace, reused } = store.upsert({
        files,
        projectName: typeof projectName === 'string' ? projectName.slice(0, 120) : 'Active Workspace',
      });
      models.preload();
      return res.json({
        ok: true,
        workspaceId: workspace.id,
        reused,
        fileCount: workspace.files.length,
        chunkCount: workspace.chunks.length,
        embedding: workspace.embedding,
      });
    } catch (err) {
      if (err instanceof WorkspaceError) {
        return res.status(err.status).json({ ok: false, code: err.code, error: err.message });
      }
      console.error('[FORGE Workspace] Unexpected error:', err);
      return res.status(500).json({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Unexpected server error while indexing the workspace.',
      });
    }
  });

  /** Code review and change impact validate their own output; this records the model call. */
  const logModelCall = (route, result) =>
    logRequest({
      requestId: randomUUID(),
      route,
      ok: true,
      requestedModel: result.requestedModel,
      model: result.model,
      usage: result.usage,
      truncated: result.truncated,
      timings: { totalMs: result.latencyMs },
    });

  /** Checks a question about an indexed workspace. Sends the error itself and returns null. */
  const readQuestion = (req, res) => {
    const { question, workspaceId } = req.body || {};
    const invalid = (code, error) => {
      res.status(400).json({ ok: false, code, error });
      return null;
    };
    if (typeof question !== 'string' || !question.trim()) {
      return invalid('INVALID_REQUEST', 'A non-empty "question" string is required.');
    }
    if (question.trim().length > MAX_QUESTION_CHARS) {
      return invalid(
        'QUESTION_TOO_LONG',
        `Question exceeds maximum length of ${MAX_QUESTION_CHARS} characters.`
      );
    }
    if (req.body.contextChunks !== undefined) {
      return invalid(
        'CONTEXT_NOT_ACCEPTED',
        '"contextChunks" is no longer accepted. Send the files to PUT /api/workspace and pass "workspaceId".'
      );
    }
    const workspace = typeof workspaceId === 'string' ? store.get(workspaceId) : null;
    if (!workspace) {
      res.status(409).json({
        ok: false,
        code: 'WORKSPACE_NOT_INDEXED',
        error: 'This workspace is not indexed on the server. Send it to PUT /api/workspace first.',
      });
      return null;
    }
    return { workspace, question: question.trim() };
  };

  /** Runs an LLM request, logs how it went, and turns failures into a structured response. */
  const respond = async (res, route, details, run) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    const elapsed = () => ({ totalMs: Math.round(performance.now() - startedAt) });
    try {
      const { body, log } = await run();
      logRequest({ requestId, route, ok: true, timings: elapsed(), ...details, ...log });
      return res.json({ ok: true, requestId, ...body });
    } catch (err) {
      const known = err instanceof GeminiApiError;
      if (!known) console.error(`[FORGE ${route}] Unexpected error:`, err);
      const code = known ? err.code : 'INTERNAL_ERROR';
      logRequest({ requestId, route, ok: false, code, timings: elapsed(), ...details });
      return res.status(known ? err.status : 500).json({
        ok: false,
        code,
        error: known ? err.message : 'Unexpected server error. See the server log.',
        ...(known ? { retryable: err.retryable } : {}),
      });
    }
  };

  const describeResult = (result) => ({
    abstained: result.abstained,
    abstainReason: result.abstainReason,
    requestedModel: result.requestedModel,
    model: result.model,
    usage: result.usage,
    timings: result.timings,
    chunks: result.sources.map((s) => ({
      chunkId: s.chunkId ?? `${s.filePath}:${s.startLine}-${s.endLine}`,
      score: s.score,
      rerankScore: s.rerankScore,
    })),
    citationsUsed: result.citationsUsed,
    invalidCitations: result.invalidCitations,
    truncated: result.truncated,
  });

  app.post('/api/assistant/ask', rateLimit, async (req, res) => {
    const { conversationHistory = [], filters = null } = req.body || {};
    if (!Array.isArray(conversationHistory)) {
      return res.status(400).json({
        ok: false, code: 'INVALID_REQUEST', error: '"conversationHistory" must be an array.',
      });
    }
    if (filters !== null && (typeof filters !== 'object' || Array.isArray(filters))) {
      return res.status(400).json({
        ok: false, code: 'INVALID_REQUEST', error: '"filters" must be an object.',
      });
    }
    const asked = readQuestion(req, res);
    if (!asked) return undefined;

    const { workspace, question } = asked;
    return respond(res, 'assistant.ask', { workspaceId: workspace.id, question }, async () => {
      const result = await answerQuestion(
        { workspace, question, conversationHistory, filters, signal: abortOnDisconnect(res) },
        { models, generate, minRerankScore }
      );
      return { body: result, log: { ...describeResult(result), retrieval: result.retrieval } };
    });
  });

  app.post('/api/agent/ask', rateLimit, async (req, res) => {
    const asked = readQuestion(req, res);
    if (!asked) return undefined;

    const { workspace, question } = asked;
    return respond(res, 'agent.ask', { workspaceId: workspace.id, question }, async () => {
      const result = await runAgent(
        { workspace, question, signal: abortOnDisconnect(res) },
        { models, generate }
      );
      return { body: result, log: { ...describeResult(result), steps: result.steps, llmCalls: result.llmCalls } };
    });
  });

  app.post('/api/review/file', rateLimit, async (req, res) => {
    const {
      file,
      scope = null,
      supportingChunks = [],
      projectName = 'Active Workspace',
    } = req.body || {};

    if (!file || typeof file !== 'object') {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'A valid "file" object with path/name and content is required.',
      });
    }

    const filePath = typeof file.path === 'string' && file.path.trim()
      ? file.path.trim()
      : typeof file.name === 'string' && file.name.trim()
        ? file.name.trim()
        : '';

    if (!filePath) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'File must include a non-empty "path" or "name".',
      });
    }

    if (typeof file.content !== 'string' || !file.content.trim()) {
      return res.status(400).json({
        ok: false,
        code: 'EMPTY_FILE',
        error: `Cannot review "${filePath}" because the file is empty.`,
      });
    }

    if (!Array.isArray(supportingChunks)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: '"supportingChunks" must be an array.',
      });
    }

    try {
      const { systemInstruction, contents, allowedFiles, truncated, reviewedRange } =
        buildFileReviewPrompt({
          file,
          scope,
          supportingChunks,
          projectName: typeof projectName === 'string' ? projectName.slice(0, 120) : 'Active Workspace',
        });

      const result = await generate({
        systemInstruction,
        contents,
        temperature: 0.15,
        maxOutputTokens: 4096,
        responseMimeType: 'application/json',
      });

      logModelCall('review.file', result);
      const validated = parseAndValidateReviewResponse(result.text, allowedFiles);
      if (!validated.ok) {
        return res.status(502).json({
          ok: false,
          code: 'INVALID_MODEL_RESPONSE',
          error: validated.error,
        });
      }

      return res.json({
        ok: true,
        mode: 'file',
        targetFile: filePath,
        scope: scope?.symbolName ? scope : null,
        reviewedRange,
        truncated,
        summary: validated.summary,
        findings: validated.findings,
        totalFindings: validated.totalFindings,
        severityBreakdown: validated.severityBreakdown,
        rejectedFindingsCount: validated.rejectedCount,
        model: result.model,
        usage: result.usage,
      });
    } catch (err) {
      if (err instanceof GeminiApiError) {
        return res.status(err.status).json({
          ok: false,
          code: err.code,
          error: err.message,
          retryable: err.retryable,
        });
      }

      console.error('[FORGE Code Review] Unexpected error:', err);
      return res.status(500).json({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Unexpected server error while reviewing file.',
      });
    }
  });

  app.post('/api/review/project-batch', rateLimit, async (req, res) => {
    const { files = [], projectName = 'Active Workspace' } = req.body || {};

    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'A non-empty "files" array is required for batch review.',
      });
    }

    if (files.length > MAX_BATCH_FILES) {
      return res.status(400).json({
        ok: false,
        code: 'BATCH_TOO_LARGE',
        error: `A single review batch can contain at most ${MAX_BATCH_FILES} files.`,
      });
    }

    const nonEmptyFiles = files.filter(
      (f) => f && typeof f === 'object' && typeof f.content === 'string' && f.content.trim()
    );
    if (nonEmptyFiles.length === 0) {
      return res.status(400).json({
        ok: false,
        code: 'EMPTY_BATCH',
        error: 'None of the files in this batch contain reviewable source code.',
      });
    }

    try {
      const { systemInstruction, contents, allowedFiles } = buildBatchReviewPrompt({
        files: nonEmptyFiles,
        projectName: typeof projectName === 'string' ? projectName.slice(0, 120) : 'Active Workspace',
      });

      const result = await generate({
        systemInstruction,
        contents,
        temperature: 0.15,
        maxOutputTokens: 4096,
        responseMimeType: 'application/json',
      });

      logModelCall('review.batch', result);
      const validated = parseAndValidateReviewResponse(result.text, allowedFiles);
      if (!validated.ok) {
        return res.status(502).json({
          ok: false,
          code: 'INVALID_MODEL_RESPONSE',
          error: validated.error,
        });
      }

      return res.json({
        ok: true,
        mode: 'project-batch',
        reviewedFiles: allowedFiles.map((f) => f.filePath),
        summary: validated.summary,
        findings: validated.findings,
        totalFindings: validated.totalFindings,
        severityBreakdown: validated.severityBreakdown,
        rejectedFindingsCount: validated.rejectedCount,
        model: result.model,
        usage: result.usage,
      });
    } catch (err) {
      if (err instanceof GeminiApiError) {
        return res.status(err.status).json({
          ok: false,
          code: err.code,
          error: err.message,
          retryable: err.retryable,
        });
      }

      console.error('[FORGE Batch Review] Unexpected error:', err);
      return res.status(500).json({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Unexpected server error while reviewing project batch.',
      });
    }
  });

  app.post('/api/impact/analyze', rateLimit, async (req, res) => {
    const {
      proposedChange,
      projectName = 'Active Workspace',
      parsedChange = null,
      resolvedTargets = [],
      impactedComponents = [],
      dependencyPaths = [],
      snippets = [],
      existingTests = [],
    } = req.body || {};

    if (typeof proposedChange !== 'string' || !proposedChange.trim()) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: 'A non-empty "proposedChange" description is required.',
      });
    }

    if (proposedChange.trim().length > MAX_QUESTION_CHARS) {
      return res.status(400).json({
        ok: false,
        code: 'CHANGE_TOO_LONG',
        error: `Proposed change description exceeds maximum length of ${MAX_QUESTION_CHARS} characters.`,
      });
    }

    if (!Array.isArray(snippets)) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_REQUEST',
        error: '"snippets" must be an array.',
      });
    }

    try {
      const { systemInstruction, contents, sanitizedSnippets } = buildImpactPromptPayload({
        proposedChange,
        projectName: typeof projectName === 'string' ? projectName.slice(0, 120) : 'Active Workspace',
        parsedChange,
        resolvedTargets: Array.isArray(resolvedTargets) ? resolvedTargets : [],
        impactedComponents: Array.isArray(impactedComponents) ? impactedComponents : [],
        dependencyPaths: Array.isArray(dependencyPaths) ? dependencyPaths : [],
        snippets,
        existingTests: Array.isArray(existingTests) ? existingTests : [],
      });

      const result = await generate({
        systemInstruction,
        contents,
        temperature: 0.15,
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
      });

      logModelCall('impact.analyze', result);
      const validated = parseAndValidateImpactResponse(
        result.text,
        sanitizedSnippets,
        Array.isArray(impactedComponents) ? impactedComponents : []
      );

      if (!validated.ok) {
        const isTruncated = result.finishReason === 'MAX_TOKENS';
        return res.status(502).json({
          ok: false,
          code: isTruncated ? 'MODEL_OUTPUT_TRUNCATED' : 'INVALID_MODEL_RESPONSE',
          error: isTruncated
            ? 'Gemini output exceeded the response token limit before completing the JSON payload.'
            : validated.error,
        });
      }

      return res.json({
        ok: true,
        overallAssessment: validated.overallAssessment,
        executiveSummary: validated.executiveSummary,
        findings: validated.findings,
        totalFindings: validated.totalFindings,
        severityBreakdown: validated.severityBreakdown,
        changeSequence: validated.changeSequence,
        additionalTestRecommendations: validated.additionalTestRecommendations,
        additionalUncertainties: validated.additionalUncertainties,
        rejectedFindingsCount: validated.rejectedCount,
        model: result.model,
        usage: result.usage,
      });
    } catch (err) {
      if (err instanceof GeminiApiError) {
        return res.status(err.status).json({
          ok: false,
          code: err.code,
          error: err.message,
          retryable: err.retryable,
        });
      }

      console.error('[FORGE Change Impact] Unexpected error:', err);
      return res.status(500).json({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Unexpected server error while analyzing change impact.',
      });
    }
  });

  // Handle malformed JSON bodies cleanly
  app.use((err, _req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_JSON',
        error: 'Request body contains invalid JSON.',
      });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: 'Request context is too large.',
      });
    }
    return next(err);
  });

  // Always return structured JSON 404 for unknown /api routes
  app.use('/api', (req, res) => {
    res.status(404).json({
      ok: false,
      code: 'ROUTE_NOT_FOUND',
      error: `API route not found: ${req.method} ${req.originalUrl}`,
    });
  });

  return app;
}

if (isDirectRun(import.meta.url)) {
  const port = Number.parseInt(process.env.PORT || '3001', 10) || 3001;
  // This machine only, unless HOST says otherwise: there is no login
  const host = process.env.HOST || '127.0.0.1';
  const app = createApp();
  const { isConfigured, model } = getGeminiConfig();

  app.listen(port, host, (err) => {
    if (err) {
      console.error(`[FORGE API] Could not listen on ${host}:${port}: ${err.message}`);
      process.exit(1);
    }
    console.log(`[FORGE API] Listening on http://${host}:${port}`);
    console.log(
      `[FORGE API] Gemini model: ${model} | API key configured: ${isConfigured ? 'yes' : 'NO (set GEMINI_API_KEY in .env)'}`
    );
  });
}
