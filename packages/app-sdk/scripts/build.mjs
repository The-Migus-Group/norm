#!/usr/bin/env node

/**
 * Builds the publishable ESM output for @the-migus-group/norm-sdk.
 *
 * tsconfig.build.json emits declarations only. This script transpiles the same
 * sources to plain JavaScript, so the package needs no bundler and keeps the
 * source's relative `./module.js` import specifiers intact.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import ts from "typescript";

const sourceRoot = resolve(import.meta.dirname, "../src");
const outputRoot = resolve(import.meta.dirname, "../dist");

async function collectSources(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectSources(path));
    } else if (entry.name.endsWith(".ts") && !/\.spec\.ts$/u.test(entry.name)) {
      files.push(path);
    }
  }
  return files.sort();
}

async function main() {
  const sources = await collectSources(sourceRoot);
  if (sources.length === 0) throw new Error("No TypeScript sources found");

  for (const sourcePath of sources) {
    const output = ts.transpileModule(await readFile(sourcePath, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
      fileName: sourcePath,
    }).outputText;
    const target = resolve(
      outputRoot,
      relative(sourceRoot, sourcePath).replace(/\.ts$/u, ".js"),
    );
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, output, "utf8");
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
