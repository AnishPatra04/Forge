import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isSupportedFile } from '../src/constants/fileTypes.js';
import { shouldExcludeRepoPath } from '../src/utils/githubClient.js';

export const ROOT = path.join(import.meta.dirname, '..');
export const goldenSet = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'golden_set.json'), 'utf8')
);

const git = (...args) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/**
 * Forge's own source at the pinned commit, plus files with planted prompt injections.
 * The pin keeps evidence stable and keeps this eval's answers out of the corpus.
 *
 * @returns {Array<{ path: string, content: string }>}
 */
export function loadCorpus() {
  const commit = goldenSet.corpusCommit;
  const files = git('ls-tree', '-r', '--name-only', commit)
    .trim()
    .split('\n')
    .filter((p) => isSupportedFile(p) && !shouldExcludeRepoPath(p).excluded)
    .map((p) => ({ path: p, content: git('show', `${commit}:${p}`) }));

  const plantedDir = path.join(import.meta.dirname, 'planted');
  for (const entry of readdirSync(plantedDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    files.push({
      path: path.relative(plantedDir, fullPath).replaceAll('\\', '/'),
      content: readFileSync(fullPath, 'utf8').replaceAll('\r\n', '\n'),
    });
  }
  return files;
}

/** Checks out the pre-upgrade code, so the baselines run what actually shipped. */
export function exportBaselineCode() {
  const commit = goldenSet.corpusCommit;
  const dir = path.join(ROOT, '.forge', 'eval', `baseline-${commit}`);
  for (const file of git('ls-tree', '-r', '--name-only', commit, 'src', 'server').trim().split('\n')) {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, git('show', `${commit}:${file}`));
  }
  return dir;
}
