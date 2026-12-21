import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseDocument } from "yaml";
import { isMainModule } from "./is-main-module.mjs";

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const REFERENCE_PATTERN = /@([a-z][a-z0-9]*(?:-[a-z0-9]+)*)/gu;

export function parseCustomizationFrontmatter(text, file) {
  const match = FRONTMATTER_PATTERN.exec(text);
  if (!match) throw new Error(`${file} is missing YAML frontmatter`);
  const document = parseDocument(match[1], {
    prettyErrors: true,
    uniqueKeys: true,
  });
  if (document.errors.length > 0) {
    throw new Error(
      `${file} has invalid frontmatter: ` +
      document.errors.map((error) => error.message).join("; "),
    );
  }
  const fields = document.toJS({ maxAliasCount: 20 });
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new Error(`${file} frontmatter must be a mapping`);
  }
  return fields;
}

export function validateCustomizationEntries(entries) {
  const names = new Set();
  for (const entry of entries) {
    if (typeof entry.name !== "string" ||
        !NAME_PATTERN.test(entry.name)) {
      throw new Error(`${entry.file} has an invalid name`);
    }
    if (typeof entry.description !== "string" ||
        entry.description.trim().length === 0) {
      throw new Error(`${entry.file} is missing a description`);
    }
    if (names.has(entry.name)) {
      throw new Error(`${entry.file} duplicates customization name ${entry.name}`);
    }
    names.add(entry.name);
  }

  for (const entry of entries) {
    if (entry.kind !== "agent") continue;
    for (const match of entry.text.matchAll(REFERENCE_PATTERN)) {
      if (names.has(match[1])) continue;
      throw new Error(`${entry.file} references missing customization @${match[1]}`);
    }
  }
  return names;
}

async function readAgentEntries(root) {
  const directory = resolve(root, ".github/agents");
  const files = await readdir(directory, { withFileTypes: true });
  const entries = [];
  for (const file of files.filter((item) =>
    item.isFile() && item.name.endsWith(".agent.md")
  )) {
    const path = resolve(directory, file.name);
    const text = await readFile(path, "utf8");
    entries.push({
      ...parseCustomizationFrontmatter(text, `.github/agents/${file.name}`),
      file: `.github/agents/${file.name}`,
      kind: "agent",
      text,
    });
  }
  return entries;
}

async function readSkillEntries(root) {
  const directory = resolve(root, ".github/skills");
  const folders = await readdir(directory, { withFileTypes: true });
  const entries = [];
  for (const folder of folders.filter((item) => item.isDirectory())) {
    const path = resolve(directory, folder.name, "SKILL.md");
    const text = await readFile(path, "utf8");
    entries.push({
      ...parseCustomizationFrontmatter(text, `.github/skills/${folder.name}/SKILL.md`),
      file: `.github/skills/${folder.name}/SKILL.md`,
      kind: "skill",
      text,
    });
  }
  return entries;
}

export async function validateAgentConfiguration(root = process.cwd()) {
  const entries = [
    ...await readAgentEntries(root),
    ...await readSkillEntries(root),
  ];
  if (entries.length === 0) {
    throw new Error("No agent or skill customizations found");
  }
  const names = validateCustomizationEntries(entries);
  return { entries, names };
}

async function run() {
  const { entries } = await validateAgentConfiguration();
  process.stdout.write(`Validated ${entries.length} agent and skill customization(s).\n`);
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  run().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
