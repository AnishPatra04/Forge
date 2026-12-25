/**
 * Secure server-side Google Gemini REST API client.
 * Reads credentials strictly from process.env on the backend.
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_TIMEOUT_MS = 30000;

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 8000;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

export class GeminiApiError extends Error {
  constructor(message, { status = 500, code = 'GEMINI_ERROR', retryable = false } = {}) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function getGeminiConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const model = (process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
  const parsedTimeout = Number.parseInt(process.env.GEMINI_TIMEOUT_MS || '', 10);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout >= 5000 && parsedTimeout <= 120000
      ? parsedTimeout
      : DEFAULT_TIMEOUT_MS;

  const isPlaceholder =
    !apiKey ||
    apiKey === 'your_gemini_api_key_here' ||
    apiKey.toLowerCase().startsWith('your_');

  return {
    apiKey: isPlaceholder ? '' : apiKey,
    isConfigured: !isPlaceholder,
    model,
    timeoutMs,
  };
}

/** Full-jitter backoff: a random wait up to an exponentially growing cap. */
export function backoffDelayMs(attempt, random = Math.random) {
  return Math.round(random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt));
}

/** How long the upstream asked us to wait, from the header or Google's RetryInfo detail. */
function requestedDelayMs(response, data) {
  const header = Number.parseFloat(response.headers.get('retry-after') || '');
  if (Number.isFinite(header)) return header * 1000;
  const info = data?.error?.details?.find?.((d) => typeof d?.retryDelay === 'string');
  const seconds = Number.parseFloat(info?.retryDelay || '');
  return Number.isFinite(seconds) ? seconds * 1000 : 0;
}

function isDailyQuota(data) {
  const violations = (data?.error?.details || []).flatMap((d) => d?.violations || []);
  return violations.some((v) => /PerDay/i.test(v?.quotaId || ''));
}

function toApiError(response, data, model) {
  const apiMessage = data?.error?.message || `Gemini API returned HTTP ${response.status}.`;
  const { status } = response;

  if (status === 401 || status === 403 || (status === 400 && /api key/i.test(apiMessage))) {
    return new GeminiApiError(`Gemini API authentication failed (${status}): ${apiMessage}`, {
      status: 502,
      code: 'INVALID_API_KEY',
    });
  }
  if (status === 429 && isDailyQuota(data)) {
    // Waiting seconds will not help, so do not retry or suggest retrying
    return new GeminiApiError(
      `Daily Gemini quota used up for "${model}". It resets once a day; enabling billing raises the limit.`,
      { status: 429, code: 'DAILY_QUOTA_EXHAUSTED' }
    );
  }
  if (status === 429) {
    return new GeminiApiError(`Gemini API rate limit or quota exceeded: ${apiMessage}`, {
      status: 429,
      code: 'RATE_LIMITED',
      retryable: true,
    });
  }
  if (status === 404) {
    return new GeminiApiError(
      `Configured Gemini model "${model}" was not found or is unavailable: ${apiMessage}`,
      { status: 502, code: 'MODEL_UNAVAILABLE' }
    );
  }
  return new GeminiApiError(apiMessage, {
    status: status >= 500 ? 502 : status,
    code: 'UPSTREAM_ERROR',
    retryable: status >= 500,
  });
}

function sleepUntil(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseGenerateResponse(data, requestedModel) {
  const candidate = data?.candidates?.[0];
  const finishReason = candidate?.finishReason || null;
  const parts = candidate?.content?.parts || [];
  const functionCalls = parts.filter((p) => p?.functionCall).map((p) => p.functionCall);
  const text = parts
    .map((p) => (typeof p?.text === 'string' && !p.thought ? p.text : ''))
    .join('')
    .trim();

  if (!text && functionCalls.length === 0) {
    if (finishReason === 'MAX_TOKENS') {
      throw new GeminiApiError(
        'Gemini used its whole output budget before writing an answer. Try a narrower question.',
        { status: 502, code: 'OUTPUT_TRUNCATED', retryable: true }
      );
    }
    const blockReason = data?.promptFeedback?.blockReason || finishReason;
    throw new GeminiApiError(
      blockReason
        ? `Gemini did not return an answer (reason: ${blockReason}).`
        : 'Gemini returned an empty response.',
      { status: 502, code: 'EMPTY_RESPONSE', retryable: true }
    );
  }

  const meta = data.usageMetadata;
  return {
    text,
    functionCalls,
    content: candidate.content, // unmodified, to send back in a tool-calling loop
    // Google can route a retired model name to a different model, so report what answered
    model: data.modelVersion || requestedModel,
    requestedModel,
    finishReason,
    truncated: finishReason === 'MAX_TOKENS',
    usage: meta
      ? {
          promptTokens: meta.promptTokenCount ?? null,
          outputTokens: meta.candidatesTokenCount ?? null,
          thoughtsTokens: meta.thoughtsTokenCount ?? 0,
          totalTokens: meta.totalTokenCount ?? null,
        }
      : null,
  };
}

/**
 * Calls Gemini's generateContent endpoint.
 *
 * The timeout is one deadline for the whole call: connecting, reading the full response
 * body, and any retries. Rate limits, 5xx responses and network failures are retried with
 * jittered backoff while the deadline allows it.
 *
 * @param {object} params
 * @param {object} params.systemInstruction
 * @param {Array<object>} params.contents
 * @param {number} [params.temperature]
 * @param {number} [params.maxOutputTokens]
 * @param {string} [params.responseMimeType]
 * @param {AbortSignal} [params.signal] - Aborts when the caller goes away
 * @param {Array<object>} [params.tools] - Function declarations the model may call
 * @param {object} [params.toolConfig]
 * @param {string} [params.model] - Overrides GEMINI_MODEL, e.g. for the eval judge
 * @param {object} [deps] - Test seams
 */
export async function generateGeminiAnswer(
  {
    systemInstruction,
    contents,
    temperature = 0.2,
    maxOutputTokens = 2048,
    responseMimeType = undefined,
    signal = undefined,
    model: modelOverride = undefined,
    tools = undefined,
    toolConfig = undefined,
  },
  { fetchImpl = globalThis.fetch, random = Math.random, timeoutMs: timeoutOverride } = {}
) {
  const { apiKey, isConfigured, model: configuredModel, timeoutMs: configuredTimeout } =
    getGeminiConfig();
  const model = modelOverride || configuredModel;
  const timeoutMs = timeoutOverride ?? configuredTimeout;

  if (!isConfigured) {
    throw new GeminiApiError(
      'GEMINI_API_KEY is not configured on the backend server. Add a valid key to your .env file and restart the backend server.',
      { status: 503, code: 'MISSING_API_KEY', retryable: false }
    );
  }

  const deadline = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const combined = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;

  const request = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction,
      contents,
      ...(tools ? { tools, toolConfig } : {}),
      generationConfig: {
        temperature,
        maxOutputTokens,
        ...(responseMimeType ? { responseMimeType } : {}),
      },
    }),
    signal: combined,
  };
  const endpoint = `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;

  try {
    for (let attempt = 0; ; attempt++) {
      let error;
      let minDelay = 0;
      try {
        const response = await fetchImpl(endpoint, request);
        const body = await response.text();
        let data = null;
        try {
          data = JSON.parse(body);
        } catch {
          // Handled below: an unreadable body has no candidates and no error message
        }
        if (response.ok) return {
            ...parseGenerateResponse(data, model),
            attempts: attempt + 1,
            latencyMs: Date.now() - startedAt,
          };

        error = toApiError(response, data, model);
        if (!error.retryable || !RETRYABLE_STATUSES.has(response.status)) throw error;
        minDelay = requestedDelayMs(response, data);
      } catch (err) {
        if (err instanceof GeminiApiError || combined.aborted) throw err;
        error = new GeminiApiError(`Failed to reach Gemini API: ${err?.message || 'Network error'}`, {
          status: 502,
          code: 'NETWORK_ERROR',
          retryable: true,
        });
      }

      const delay = minDelay + backoffDelayMs(attempt, random);
      const outOfTime = Date.now() - startedAt + delay >= timeoutMs;
      if (attempt + 1 >= MAX_ATTEMPTS || outOfTime) throw error;
      await sleepUntil(delay, combined);
    }
  } catch (err) {
    if (err instanceof GeminiApiError) throw err;
    if (signal?.aborted) {
      throw new GeminiApiError('The request was cancelled.', { status: 499, code: 'CANCELLED' });
    }
    if (deadline.signal.aborted) {
      throw new GeminiApiError(
        `Gemini API request timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`,
        { status: 504, code: 'TIMEOUT', retryable: true }
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
