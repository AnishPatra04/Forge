import * as z from 'zod';
import { INSUFFICIENT_CONTEXT_MARKER, validateCitations } from './ragPrompt.js';
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  executeTool,
  formatToolResult,
  parseToolCall,
  TOOL_DEFINITIONS,
} from './tools.js';
import { boundaryLine, createBoundary, UNTRUSTED_DATA_RULES } from './untrusted.js';

/** Hard limits. The model cannot raise them, and each one has a test. */
export const AGENT_LIMITS = {
  maxRounds: 6, // LLM turns that may call tools; one more is allowed for the answer
  maxToolCalls: 10,
  maxWastedRounds: 2, // rounds in which every call was a repeat or failed
  toolTimeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
  maxTotalTokens: 60_000, // input and output, summed over every LLM call
  maxOutputTokens: 4096,
  maxDurationMs: 120_000,
};

const SYSTEM_INSTRUCTION = [
  'You are FORGE Agent. You answer questions about one codebase by looking things up with read-only tools.',
  '',
  'HOW TO WORK:',
  '1. Look things up before answering. For a question with several parts, search for each part separately.',
  '2. Do not repeat a call: its result is already in the conversation.',
  '3. Stop as soon as you have enough evidence. Tool calls are limited.',
  '',
  'GROUNDING RULES:',
  '4. Answer ONLY from tool results. NEVER invent file names, symbols, line numbers or behavior.',
  '5. Code spans in tool results have ids such as [S1]. Cite every claim inline with the id that supports it. Use only ids you were given.',
  `6. If you cannot find the answer, reply with exactly ${INSUFFICIENT_CONTEXT_MARKER} and nothing else. If you can answer part of it, do so and say what is missing.`,
  '',
  ...UNTRUSTED_DATA_RULES,
].join('\n');

const FUNCTION_DECLARATIONS = TOOL_DEFINITIONS.map(({ name, description, input }) => {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(input, { io: 'input' });
  return { name, description, parametersJsonSchema: schema };
});

/** Deliberately high, so the budget is respected before the real count is known. */
const roughTokens = (value) => Math.ceil(JSON.stringify(value).length / 3);

const stableKey = (name, args) =>
  JSON.stringify([name, Object.entries(args ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))]);

const ABSTAIN_MESSAGES = {
  model_declined: 'I looked through the code and did not find enough evidence to answer this.',
  tool_limit: 'I reached the limit on tool calls before finding enough evidence to answer.',
  token_budget: 'I reached the token budget for one question before I could answer.',
  time_limit: 'I ran out of time before I could answer.',
};

/**
 * Answers one question with a bounded tool-calling loop.
 *
 * @param {{ workspace: object, question: string, signal?: AbortSignal }} request
 * @param {{ models: object, generate: Function, limits?: object }} deps
 */
export async function runAgent({ workspace, question, signal }, { models, generate, limits: overrides }) {
  const limits = { ...AGENT_LIMITS, ...overrides };
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(limits.maxDurationMs);
  const boundary = createBoundary();

  const contents = [
    {
      role: 'user',
      parts: [{ text: `${boundaryLine(boundary)}\n\nUSER QUESTION (${boundary}):\n${question.trim()}` }],
    },
  ];
  const sources = [];
  const seenCalls = new Set();
  const steps = [];
  const usage = { promptTokens: 0, outputTokens: 0, thoughtsTokens: 0, totalTokens: 0 };
  let model = null;
  let requestedModel = null;
  let llmCalls = 0;
  let toolCalls = 0;
  let wastedRounds = 0;

  const finish = (changes) => ({
    abstained: false,
    abstainReason: null,
    sources: sources.map(({ content, ...s }) => ({ ...s, snippet: content.split('\n').slice(0, 8).join('\n') })),
    citationsUsed: [],
    invalidCitations: [],
    uncited: false,
    truncated: false,
    ...changes,
    steps,
    model,
    requestedModel,
    usage,
    llmCalls,
    timings: { totalMs: Math.round(performance.now() - startedAt) },
  });
  const abstain = (reason) =>
    finish({ abstained: true, abstainReason: reason, answer: ABSTAIN_MESSAGES[reason] });

  /** Gives a span its citation id. The same lines always keep the same id. */
  const cite = (span) => {
    const known = sources.find(
      (s) => s.filePath === span.filePath && s.startLine === span.startLine && s.endLine === span.endLine
    );
    if (known) return `[${known.id}] `;
    const id = `S${sources.length + 1}`;
    sources.push({ id, ...span });
    return `[${id}] `;
  };

  const handleCall = async ({ name, args }) => {
    const parsed = parseToolCall(name, args);
    // Parsed arguments include defaults, so spelling out a default is still a repeat
    const key = stableKey(name, parsed.ok ? parsed.args : args);
    const step = { tool: String(name).slice(0, 60), args: parsed.ok ? parsed.args : null };
    steps.push(step);

    let result;
    if (seenCalls.has(key)) {
      result = { ok: false, error: { code: 'DUPLICATE_CALL', message: 'You already made this exact call. Use its earlier result, or try something different.' } };
    } else if (toolCalls >= limits.maxToolCalls) {
      result = { ok: false, error: { code: 'TOOL_LIMIT', message: 'No tool calls left. Answer from what you have.' } };
    } else {
      seenCalls.add(key);
      toolCalls++;
      const callStartedAt = performance.now();
      result = await executeTool(name, args, { workspace, models }, { timeoutMs: limits.toolTimeoutMs });
      step.ms = Math.round(performance.now() - callStartedAt);
    }
    step.ok = result.ok;
    if (!result.ok) step.code = result.error.code;
    return { ok: result.ok, text: formatToolResult(result, boundary, cite) };
  };

  for (let round = 0; ; round++) {
    const estimate = roughTokens(contents) + roughTokens(SYSTEM_INSTRUCTION) + limits.maxOutputTokens;
    if (usage.totalTokens + estimate > limits.maxTotalTokens) return abstain('token_budget');

    // Tools are withdrawn when a limit is near, which leaves one call for the answer
    const mayUseTools =
      round < limits.maxRounds &&
      toolCalls < limits.maxToolCalls &&
      wastedRounds < limits.maxWastedRounds &&
      usage.totalTokens + estimate * 2 <= limits.maxTotalTokens;

    let reply;
    try {
      reply = await generate({
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents,
        tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
        toolConfig: { functionCallingConfig: { mode: mayUseTools ? 'AUTO' : 'NONE' } },
        maxOutputTokens: limits.maxOutputTokens,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch (err) {
      if (deadline.aborted && !signal?.aborted) return abstain('time_limit');
      throw err;
    }
    llmCalls++;
    ({ model, requestedModel } = reply);
    for (const field of Object.keys(usage)) usage[field] += reply.usage?.[field] || 0;
    if (!reply.usage?.totalTokens) usage.totalTokens += estimate;

    if (reply.functionCalls.length === 0) {
      if (reply.text.startsWith(INSUFFICIENT_CONTEXT_MARKER)) return abstain('model_declined');
      return finish({
        truncated: reply.truncated,
        ...validateCitations(reply.text, sources, workspace.readSpan),
      });
    }
    if (!mayUseTools) return abstain('tool_limit');

    // The model's turn goes back untouched: Gemini rejects calls without their signatures
    contents.push(reply.content);
    const responses = [];
    let useful = false;
    for (const call of reply.functionCalls) {
      if (deadline.aborted) return abstain('time_limit');
      const { ok, text } = await handleCall(call);
      useful ||= ok;
      responses.push({
        functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: { result: text } },
      });
    }
    contents.push({ role: 'user', parts: responses });
    if (!useful) wastedRounds++;
  }
}
