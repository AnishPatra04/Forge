import * as z from 'zod';
import { retrieveRagContext } from '../src/utils/ragPipeline.js';
import { normalizeFilePath } from '../src/constants/fileTypes.js';
import { oneLine, wrapUntrusted } from './untrusted.js';

/**
 * The read-only tools that both the MCP server and the agent use.
 *
 * They only ever see an indexed workspace, which is a snapshot in memory. No tool touches
 * the disk, the network or a shell, so a path outside the workspace is simply not found.
 */

export const DEFAULT_TOOL_TIMEOUT_MS = 20_000;
export const MAX_SPAN_LINES = 200;
const MAX_SPAN_CHARS = 8000;
const RERANK_WAIT_MS = 8000;

const pathField = (description) => z.string().trim().min(1).max(500).describe(description);

const TOOLS = {
  search_code: {
    description:
      'Search the codebase by meaning and by keyword. Returns the most relevant code spans with exact file paths and line numbers. Start here for most questions.',
    input: z.strictObject({
      query: z.string().trim().min(1).max(500).describe('What to look for: a question, a phrase or an identifier'),
      limit: z.int().min(1).max(10).default(5).describe('How many spans to return'),
      pathPrefix: pathField('Only search paths that start with this, e.g. "server/"').optional(),
      docType: z.enum(['code', 'docs', 'config']).optional().describe('Only search this kind of file'),
    }),
    async run({ query, limit, pathPrefix, docType }, { workspace, models }) {
      const rag = await retrieveRagContext({
        question: query,
        files: workspace.files,
        chunks: workspace.chunks,
        bm25Index: workspace.bm25Index,
        vectorIndex: workspace.vectorIndex,
        maxChunks: limit,
        filters: { pathPrefix: pathPrefix && normalizeFilePath(pathPrefix), docType },
        prefixFallback: false,
        // Until the reranker has loaded, fused order is better than no answer
        reranker: (q, texts) =>
          withTimeout(models.rerank(q, texts), RERANK_WAIT_MS, 'The reranker is not ready yet.'),
      });
      return {
        data: { matches: rag.sources.length, mode: rag.retrievalMode, reranked: rag.reranked },
        spans: rag.contextChunks.map((c) => ({
          filePath: c.filePath,
          startLine: c.startLine,
          endLine: c.endLine,
          symbolName: c.symbolName,
          content: c.content,
        })),
      };
    },
  },

  read_span: {
    description: `Read exact lines from one file. At most ${MAX_SPAN_LINES} lines per call.`,
    input: z
      .strictObject({
        path: pathField('File path as returned by another tool'),
        startLine: z.int().min(1).describe('First line, counted from 1'),
        endLine: z.int().min(1).describe('Last line, included'),
      })
      .refine((a) => a.endLine >= a.startLine, 'endLine must not be before startLine')
      .refine(
        (a) => a.endLine - a.startLine < MAX_SPAN_LINES,
        `Ask for at most ${MAX_SPAN_LINES} lines`
      ),
    run({ path, startLine, endLine }, { workspace }) {
      const filePath = normalizeFilePath(path);
      const file = workspace.files.find((f) => f.path === filePath);
      if (!file) throw new ToolError('NOT_FOUND', `No indexed file "${oneLine(filePath)}". Use list_files.`);
      const totalLines = file.content.split('\n').length;
      if (startLine > totalLines) {
        throw new ToolError('NOT_FOUND', `"${oneLine(filePath)}" has only ${totalLines} lines.`);
      }

      // Too long a span is shortened by whole lines, so the line numbers stay exact
      let end = Math.min(endLine, totalLines);
      while (end > startLine && workspace.readSpan(filePath, startLine, end).length > MAX_SPAN_CHARS) end--;
      const content = workspace.readSpan(filePath, startLine, end);
      if (content.length > MAX_SPAN_CHARS) {
        throw new ToolError('TOO_LARGE', `Line ${startLine} is too long to return.`);
      }
      return {
        data: { totalLines, shortened: end < Math.min(endLine, totalLines) },
        spans: [{ filePath, startLine, endLine: end, content }],
      };
    },
  },

  find_symbol: {
    description:
      'Find where a function, class or variable is declared, by name. Exact names come first, then partial matches. Returns locations, not code: follow up with read_span.',
    input: z.strictObject({
      name: z.string().trim().min(2).max(100).describe('Identifier, or part of one'),
      limit: z.int().min(1).max(50).default(20).describe('How many locations to return'),
    }),
    run({ name, limit }, { workspace }) {
      const wanted = name.toLowerCase();
      const rank = (symbol) => {
        if (symbol === name) return 0;
        const lower = symbol.toLowerCase();
        return lower === wanted ? 1 : lower.startsWith(wanted) ? 2 : lower.includes(wanted) ? 3 : null;
      };
      const found = listSymbols(workspace)
        .map((s) => ({ ...s, rank: rank(s.name) }))
        .filter((s) => s.rank !== null)
        .sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path) || a.startLine - b.startLine);
      return {
        data: {
          total: found.length,
          symbols: found.slice(0, limit).map(({ rank: _rank, ...symbol }) => symbol),
        },
      };
    },
  },

  list_files: {
    description: 'List indexed files and their line counts, optionally under a path prefix.',
    input: z.strictObject({
      pathPrefix: pathField('Only list paths that start with this, e.g. "src/utils/"').optional(),
      offset: z.int().min(0).default(0).describe('Skip this many files, for paging'),
      limit: z.int().min(1).max(200).default(100).describe('How many files to return'),
    }),
    run({ pathPrefix, offset, limit }, { workspace }) {
      const prefix = pathPrefix ? normalizeFilePath(pathPrefix) : '';
      const files = workspace.files
        .filter((f) => f.path.startsWith(prefix))
        .sort((a, b) => a.path.localeCompare(b.path));
      return {
        data: {
          total: files.length,
          files: files
            .slice(offset, offset + limit)
            .map((f) => ({ path: f.path, lines: f.content.split('\n').length })),
        },
      };
    },
  },
};

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ToolError('TIMEOUT', message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Declared symbols: from the AST for JS/TS, and from chunk boundaries for Python and Java. */
function listSymbols(workspace) {
  const symbols = [];
  const parsed = new Set();
  for (const file of workspace.files) {
    if (!file.astMetadata || file.astMetadata.error) continue;
    parsed.add(file.path);
    const { functions, classes, variables } = file.astMetadata;
    const declared = new Set();
    for (const [kind, list] of [['class', classes], ['function', functions], ['variable', variables]]) {
      for (const item of list) {
        // `const f = () => {}` is listed as a function and as a variable: keep the function
        const key = `${item.name}:${item.line}`;
        if (declared.has(key)) continue;
        declared.add(key);
        symbols.push({ name: item.name, kind, path: file.path, startLine: item.line, endLine: item.endLine ?? item.line });
      }
    }
  }

  const merged = new Map(); // a long function spans several chunks
  for (const c of workspace.chunks) {
    if (parsed.has(c.filePath) || !['function', 'class'].includes(c.symbolType)) continue;
    const key = `${c.filePath}:${c.symbolType}:${c.symbolName}`;
    const known = merged.get(key);
    if (known && c.startLine <= known.endLine + 1) known.endLine = Math.max(known.endLine, c.endLine);
    else {
      const symbol = { name: c.symbolName, kind: c.symbolType, path: c.filePath, startLine: c.startLine, endLine: c.endLine };
      merged.set(key, symbol);
      symbols.push(symbol);
    }
  }
  return symbols;
}

/** Name, description and Zod schema of every tool, for registering with a client. */
export const TOOL_DEFINITIONS = Object.entries(TOOLS).map(([name, { description, input }]) => ({
  name,
  description,
  input,
}));

/**
 * Checks a call against the allowlist and its schema.
 *
 * @returns {{ ok: true, tool: object, args: object } | { ok: false, error: { code: string, message: string } }}
 */
export function parseToolCall(name, rawArgs) {
  if (typeof name !== 'string' || !Object.hasOwn(TOOLS, name)) {
    const allowed = Object.keys(TOOLS).join(', ');
    return { ok: false, error: { code: 'UNKNOWN_TOOL', message: `Unknown tool. Available: ${allowed}.` } };
  }
  const parsed = TOOLS[name].input.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
      .join('; ');
    return { ok: false, error: { code: 'INVALID_ARGUMENTS', message: oneLine(message) } };
  }
  return { ok: true, tool: TOOLS[name], args: parsed.data };
}

/**
 * Runs one tool call. Never throws: failures come back as `{ ok: false, error }`, so a
 * caller can hand them to the model.
 *
 * @param {string} name
 * @param {object} rawArgs
 * @param {{ workspace: object, models: object }} context
 * @returns {Promise<{ ok: boolean, data?: object, spans?: Array<object>, error?: object }>}
 */
export async function executeTool(name, rawArgs, context, { timeoutMs = DEFAULT_TOOL_TIMEOUT_MS } = {}) {
  const call = parseToolCall(name, rawArgs);
  if (!call.ok) return call;
  try {
    const result = await withTimeout(
      Promise.resolve().then(() => call.tool.run(call.args, context)),
      timeoutMs,
      `${name} took longer than ${timeoutMs} ms.`
    );
    return { ok: true, data: result.data, spans: result.spans || [] };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, error: { code: err.code, message: err.message } };
    console.error(`[FORGE Tools] ${name} failed:`, err);
    return { ok: false, error: { code: 'INTERNAL_ERROR', message: `${name} failed unexpectedly.` } };
  }
}

/**
 * Renders a result as text for a model. Everything taken from the codebase, file names
 * included, goes inside untrusted-data markers.
 *
 * @param {object} result - From executeTool
 * @param {string} boundary
 * @param {(span: object) => string} [labelFor] - Prefix for a span's label, e.g. a citation id
 */
export function formatToolResult(result, boundary, labelFor = () => '') {
  if (!result.ok) return `ERROR ${result.error.code}: ${result.error.message}`;
  const blocks = [wrapUntrusted(boundary, 'result', JSON.stringify(result.data))];
  for (const span of result.spans) {
    const symbol = span.symbolName && span.symbolName !== 'module' ? ` ${span.symbolName}` : '';
    const label = `${labelFor(span)}${oneLine(span.filePath)}:${span.startLine}-${span.endLine}${oneLine(symbol) && ` ${oneLine(symbol)}`}`;
    blocks.push(wrapUntrusted(boundary, label, span.content));
  }
  return blocks.join('\n\n');
}
