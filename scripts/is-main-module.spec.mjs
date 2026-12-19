import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { isMainModule } from "./is-main-module.mjs";

const run = promisify(execFile);

// The guard every operator script uses: run only when this file is the entry.
const GUARDED_SCRIPT = `import { isMainModule } from "./is-main-module.mjs";
if (await isMainModule(import.meta.url)) process.stdout.write("ran\\n");
`;

test("isMainModule is true when the caller is the process entry point", async () => {
  // The spec file is the entry point; the helper is a different module.
  assert.equal(await isMainModule(import.meta.url), true);
  assert.equal(await isMainModule(new URL("./is-main-module.mjs", import.meta.url).href), false);
});

test("isMainModule is false without a module URL", async () => {
  assert.equal(await isMainModule(undefined), false);
  assert.equal(await isMainModule(""), false);
});

test("a guarded script still runs when it is reached through a junction", async () => {
  // Package managers link dependencies into node_modules through junctions, so
  // a tenant reaches Norm's scripts this way once Norm is an installed
  // dependency. Comparing the paths as written would report "not the entry
  // point", and the script would exit successfully without running.
  const root = await mkdtemp(join(tmpdir(), "norm-is-main-"));
  try {
    const real = join(root, "real", "scripts");
    const link = join(root, "linked");
    await mkdir(real, { recursive: true });
    await writeFile(join(real, "guarded.mjs"), GUARDED_SCRIPT);
    await copyFile(fileURLToPath(import.meta.url).replace(/spec\.mjs$/u, "mjs"), join(real, "is-main-module.mjs"));
    await symlink(join(root, "real"), link, process.platform === "win32" ? "junction" : "dir");

    const direct = await run(process.execPath, [join(real, "guarded.mjs")]);
    assert.equal(direct.stdout, "ran\n");

    const throughJunction = await run(process.execPath, [join(link, "scripts", "guarded.mjs")]);
    assert.equal(throughJunction.stdout, "ran\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
