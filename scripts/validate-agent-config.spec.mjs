import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  parseCustomizationFrontmatter,
  validateAgentConfiguration,
  validateCustomizationEntries,
} from "./validate-agent-config.mjs";

test("parses customization frontmatter", () => {
  assert.deepEqual(
    parseCustomizationFrontmatter(
      "---\nname: verifier\ndescription: Verify changed behavior\n---\nBody\n",
      "agent.md",
    ),
    {
      name: "verifier",
      description: "Verify changed behavior",
    },
  );
});

test("rejects malformed YAML and non-string customization fields", () => {
  assert.throws(
    () => parseCustomizationFrontmatter(
      "---\nname: verifier\ndescription: 'unterminated\n---\nBody\n",
      "agent.md",
    ),
    /invalid frontmatter/u,
  );
  const invalid = parseCustomizationFrontmatter(
    "---\nname: verifier\ndescription:\n  nested: review\n---\nBody\n",
    "agent.md",
  );
  assert.throws(
    () => validateCustomizationEntries([{
      ...invalid,
      file: "agent.md",
      kind: "agent",
      text: "",
    }]),
    /missing a description/u,
  );
});

test("rejects malformed and dangling customization references", () => {
  assert.throws(() =>
    validateCustomizationEntries([
      {
        file: "reviewer.md",
        kind: "agent",
        name: "reviewer",
        description: "Review a change",
        text: "Route to @missing-reviewer.",
      },
    ])
  , /missing customization/u);
  assert.throws(() =>
    validateCustomizationEntries([
      {
        file: "one.md",
        kind: "agent",
        name: "reviewer",
        description: "One",
        text: "",
      },
      {
        file: "two.md",
        kind: "skill",
        name: "reviewer",
        description: "Two",
        text: "",
      },
    ])
  , /duplicates customization/u);
});

test("validates agent and skill files through the repository directory shape", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "norm-agent-config-"));
  await mkdir(resolve(root, ".github", "agents"), { recursive: true });
  await mkdir(resolve(root, ".github", "skills", "security"), { recursive: true });
  await writeFile(
    resolve(root, ".github", "agents", "verifier.agent.md"),
    "---\nname: verifier\ndescription: Verify a change\n---\nUse @security.\n",
  );
  await writeFile(
    resolve(root, ".github", "skills", "security", "SKILL.md"),
    "---\nname: security\ndescription: Review a change for security\n---\nReview inputs.\n",
  );
  const result = await validateAgentConfiguration(root);
  assert.deepEqual([...result.names].sort(), ["security", "verifier"]);
});
