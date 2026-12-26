import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Turn the paths given on the command line into the list of files to process.
 *
 * A directory is walked recursively and contributes its `.xml` files (any letter case), sorted by
 * path so the output order does not depend on the file system. Hidden entries (starting with `.`)
 * are skipped. Anything that is not a directory is returned as given, so a missing file still
 * shows up in the results with its own error instead of disappearing silently.
 */
export async function expandXmlPaths(paths: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const path of paths) {
    if (path === '-') {
      files.push(path);
      continue;
    }
    const info = await stat(path).catch(() => undefined);
    if (info?.isDirectory()) files.push(...(await walk(path)));
    else files.push(path);
  }
  return files;
}

async function walk(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(path)));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) found.push(path);
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
