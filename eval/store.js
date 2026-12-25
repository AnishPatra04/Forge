import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './corpus.js';

/** Files that decide what a setup answers: the setups and local models, plus all they import. */
const ENTRY_POINTS = ['eval/setups.js', 'server/retrieval/models.js'];

/** Every local module reachable from the entry points, as sorted repo-relative paths. */
export function pipelineFiles(entryPoints = ENTRY_POINTS) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    for (const [, specifier] of source.matchAll(/\bfrom\s+'(\.{1,2}\/[^']+)'/g)) {
      visit(path.posix.join(path.posix.dirname(file), specifier));
    }
  };
  entryPoints.forEach(visit);
  return [...seen].sort();
}

/** Hash of file contents. Line endings are ignored, so Windows and Linux agree. */
export function hashFiles(files) {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${file}\n${readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')}`);
  }
  return hash.digest('hex').slice(0, 12);
}

/**
 * Finished work in one JSON file, saved after every item. Each save writes a new file and
 * renames it into place, so stopping a run at any moment cannot corrupt earlier results.
 * `fresh` sets the old file aside instead of deleting it: graded answers cost daily quota.
 *
 * @returns {(key: string, compute: () => Promise<object>) => Promise<object>}
 */
export function openStore(dir, name, { fresh = false } = {}) {
  const file = path.join(dir, `${name}.json`);
  mkdirSync(dir, { recursive: true });
  if (fresh && existsSync(file)) renameSync(file, path.join(dir, `${name}.${Date.now()}.bak`));
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return async (key, compute) => {
    if (!(key in data)) {
      data[key] = await compute();
      writeFileSync(`${file}.tmp`, JSON.stringify(data));
      renameSync(`${file}.tmp`, file);
    }
    return data[key];
  };
}
