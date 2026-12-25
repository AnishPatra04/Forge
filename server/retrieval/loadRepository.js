import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isSupportedFile } from '../../src/constants/fileTypes.js';
import { MAX_FILE_SIZE_BYTES, shouldExcludeRepoPath } from '../../src/utils/githubClient.js';
import { MAX_WORKSPACE_CHARS, MAX_WORKSPACE_FILES } from './workspaceIndex.js';

/** Data files whose names suggest they hold secrets are never indexed. */
const LIKELY_SECRET = /(secret|credential|service[-_.]?account|private[-_.]?key)[^/]*\.json$/i;

/** A line this long means minified or generated data, which only adds noise to search. */
const MAX_LINE_CHARS = 20_000;

function listCandidates(root) {
  try {
    // Tracked and new files, but nothing the project ignores
    return execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\0')
      .filter(Boolean);
  } catch {
    // Not a git repository: walk it, without entering excluded or linked directories
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const relative = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!shouldExcludeRepoPath(`${relative}/x`).excluded) walk(relative);
        } else if (entry.isFile()) found.push(relative);
      }
    };
    walk('');
    return found;
  }
}

/**
 * Reads a repository's supported source files from disk. Links are skipped, so nothing
 * outside the root can be pulled in.
 *
 * @param {string} root
 * @returns {{ files: Array<{ path: string, content: string, lastModified: number }>, skipped: number }}
 */
export function loadRepository(root) {
  const files = [];
  let skipped = 0;
  let totalChars = 0;
  for (const relative of [...new Set(listCandidates(root))].sort()) {
    if (!isSupportedFile(relative) || shouldExcludeRepoPath(relative).excluded) continue;
    if (LIKELY_SECRET.test(relative)) {
      skipped++;
      continue;
    }
    let content;
    let stats;
    try {
      stats = lstatSync(path.join(root, relative));
      if (!stats.isFile()) continue;
      if (stats.size > MAX_FILE_SIZE_BYTES) {
        skipped++;
        continue;
      }
      content = readFileSync(path.join(root, relative), 'utf8');
    } catch {
      continue; // deleted since it was listed, or unreadable
    }
    const full = files.length >= MAX_WORKSPACE_FILES || totalChars + content.length > MAX_WORKSPACE_CHARS;
    const unreadable = content.includes('\0') || content.split('\n').some((l) => l.length > MAX_LINE_CHARS);
    if (full || unreadable) {
      skipped++;
      continue;
    }
    totalChars += content.length;
    files.push({ path: relative, content, lastModified: Math.round(stats.mtimeMs) });
  }
  return { files, skipped };
}
