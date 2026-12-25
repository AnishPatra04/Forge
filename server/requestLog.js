import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { estimateCostUsd } from './pricing.js';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Appends one JSON line per request to `requests.jsonl`. When the file reaches its size
 * limit it becomes `requests.1.jsonl`, replacing the previous one. Entries are written in
 * order, and a logging failure never fails a request.
 *
 * Entries hold questions, chunk ids and scores, but not source code or answers.
 *
 * @param {{ dir: string, maxBytes?: number }} options
 * @returns {(entry: object) => Promise<void>}
 */
export function createRequestLog({ dir, maxBytes = DEFAULT_MAX_BYTES }) {
  const filePath = path.join(dir, 'requests.jsonl');
  let queue = Promise.resolve();

  async function write(entry) {
    await mkdir(dir, { recursive: true });
    const size = await stat(filePath).then((s) => s.size, () => 0);
    if (size >= maxBytes) await rename(filePath, path.join(dir, 'requests.1.jsonl'));
    await appendFile(filePath, `${JSON.stringify(entry)}\n`);
  }

  return function logRequest(entry) {
    const record = { time: new Date().toISOString(), ...entry };
    // At list prices, even on the free tier: shows what this traffic would cost
    if (entry.model) record.estimatedCostUsd = estimateCostUsd(entry.model, entry.usage);
    queue = queue
      .then(() => write(record))
      .catch((err) => console.error('[FORGE Log] Could not write request log:', err?.message));
    return queue;
  };
}
