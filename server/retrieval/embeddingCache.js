import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Append-only vector cache on disk: one JSON line per embedding, keyed by content hash.
 * It holds vectors only, never source code. A torn last line (crash mid-write) is skipped.
 *
 * @param {{ dir: string, modelId: string, dimensions: number }} options
 */
export function createEmbeddingCache({ dir, modelId, dimensions }) {
  const filePath = path.join(dir, `embeddings-${modelId.replace(/[^\w.-]+/g, '_')}.jsonl`);
  const vectors = new Map();
  let loading = null;

  async function load() {
    const text = await readFile(filePath, 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const { k, v } = JSON.parse(line);
        const bytes = new Uint8Array(Buffer.from(v, 'base64'));
        if (bytes.byteLength === dimensions * 4) vectors.set(k, new Float32Array(bytes.buffer));
      } catch {
        // Skip a damaged line; that chunk is simply embedded again
      }
    }
  }

  return {
    filePath,
    async get(key) {
      loading ??= load();
      await loading;
      return vectors.get(key) || null;
    },
    async addMany(entries) {
      const lines = entries.map(([key, vector]) => {
        const typed = Float32Array.from(vector);
        vectors.set(key, typed);
        return `${JSON.stringify({ k: key, v: Buffer.from(typed.buffer).toString('base64') })}\n`;
      });
      await mkdir(dir, { recursive: true });
      // The leading newline isolates these entries from any torn line before them
      await appendFile(filePath, `\n${lines.join('')}`);
    },
  };
}
