import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Canonical form of a path for identity comparison.
 *
 * `realpath` resolves symlinks and junctions, which is how a package manager
 * links a dependency into `node_modules`, and expands Windows short names. The
 * result is lowercased on Windows because the file system does not
 * distinguish case.
 *
 * @param {string} path
 * @returns {Promise<string>}
 */
async function canonical(path) {
  const real = await realpath(resolve(path));
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * True when `moduleUrl` is the process entry point.
 *
 * A script calls this with its own `import.meta.url` to decide whether to run:
 *
 *   if (await isMainModule(import.meta.url)) run();
 *
 * The caller's URL is required. This helper is never the entry point itself,
 * so there is no useful default, and comparing the entry point against this
 * file would always report false.
 *
 * The two paths must be compared by real location. A dependency reached
 * through a junction is named by two different paths, one in
 * `process.argv[1]` and one in the caller's `import.meta.url`. Comparing them
 * as written reports "not the entry point", and a guarded script then exits
 * successfully without running.
 *
 * @param {string} moduleUrl the calling module's `import.meta.url`
 * @param {string} [entryPath] defaults to `process.argv[1]`
 * @returns {Promise<boolean>}
 */
export async function isMainModule(moduleUrl, entryPath = process.argv[1]) {
  if (!moduleUrl || !entryPath) return false;
  try {
    const [entry, self] = await Promise.all([
      canonical(entryPath),
      canonical(fileURLToPath(moduleUrl)),
    ]);
    return entry === self;
  } catch {
    return false;
  }
}
