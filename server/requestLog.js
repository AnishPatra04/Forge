import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * Appends one JSON line per assistant request. Logging must never fail a request.
 *
 * @param {{ dir: string }} options
 */
export function createRequestLog({ dir }) {
  const filePath = path.join(dir, 'requests.jsonl');
  return async function logRequest(entry) {
    try {
      await mkdir(dir, { recursive: true });
      await appendFile(filePath, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
    } catch (err) {
      console.error('[FORGE Log] Could not write request log:', err?.message);
    }
  };
}
