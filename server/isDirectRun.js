import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether a module is the script Node was started with. Compared without case, because
 * Windows drive letters vary: c: and C:.
 */
export function isDirectRun(moduleUrl) {
  const realPath = (p) => realpathSync(p).toLowerCase();
  return Boolean(process.argv[1]) && realPath(process.argv[1]) === realPath(fileURLToPath(moduleUrl));
}
