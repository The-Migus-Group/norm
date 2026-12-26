#!/usr/bin/env node
import { isMainModule } from "./is-main-module.mjs";

import { spawn } from "node:child_process";
import process from "node:process";

import {
  buildPlan,
  GROUP_TIERS,
  planCommand,
  selectGroups,
  TEST_GROUPS,
  validateRegistry,
} from "./test-groups.mjs";

/**
 * Parses grouped-run arguments.
 *
 * `--groups`/`--skip-groups`/`--tier` accept comma-separated values and may
 * repeat. Selector flags exclude each other; `--skip-groups` always subtracts.
 */
export function parseArgs(argv) {
  const request = { select: [], skip: [], tier: "" };
  const flags = { list: false, validate: false, plan: false };
  const errors = [];
  const append = (target, value) => {
    for (const name of value.split(",")) {
      if (name) target.push(name);
    }
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const [name, inlineValue] = splitFlag(argument);
    const next = () => {
      const value = inlineValue ?? argv[index + 1];
      if (value === undefined) errors.push(`${name} requires a value`);
      else index += inlineValue === undefined ? 1 : 0;
      return value;
    };
    switch (name) {
      case "--list":
        flags.list = true;
        break;
      case "--validate":
        flags.validate = true;
        break;
      case "--plan":
        flags.plan = true;
        break;
      case "--groups":
      case "--skip-groups":
      case "--tier": {
        const value = next();
        if (value === undefined) break;
        if (name === "--groups") append(request.select, value);
        else if (name === "--skip-groups") append(request.skip, value);
        else request.tier = value;
        break;
      }
      default:
        errors.push(`unknown flag: ${argument}`);
    }
  }
  if (request.select.length > 0 && request.tier)
    errors.push("use either --groups or --tier, not both");
  return { request, flags, errors };
}

function splitFlag(argument) {
  const separator = argument.indexOf("=");
  if (separator === -1) return [argument, undefined];
  return [argument.slice(0, separator), argument.slice(separator + 1)];
}

/**
 * Resolves the final group selection for flags that run or print a plan.
 *
 * `--tier` and `--groups` are exclusive; without either, `--skip-groups`
 * subtracts from the full registry.
 */
export function resolveSelection(request, { select = [], skip = [], tier = "" }) {
  const errors = [];
  if (tier) {
    if (!(tier in GROUP_TIERS)) errors.push(`unknown --tier: ${tier}`);
    if (select.length > 0)
      errors.push("use either --groups or --tier, not both");
  } else if (select.length === 0 && skip.length === 0) {
    errors.push(
      "choose --tier=core, --groups=<names>, or --skip-groups=<names>; --list shows the registry",
    );
  }
  if (errors.length > 0) return { groups: [], errors };
  const effective =
    select.length > 0
      ? select
      : tier
        ? TEST_GROUPS.filter((group) => group.tier === tier).map(
            (group) => group.name,
          )
        : [];
  // An empty select tells selectGroups to start from the full registry.
  return selectGroups({ select: effective, skip });
}

function listGroups() {
  for (const [tier, description] of Object.entries(GROUP_TIERS)) {
    const groups = TEST_GROUPS.filter((group) => group.tier === tier);
    process.stdout.write(`${tier}: ${description}\n`);
    for (const group of groups) {
      process.stdout.write(`  ${group.name}\n    ${group.description}\n`);
      for (const [packageName, files] of Object.entries(group.packages)) {
        for (const file of files) {
          process.stdout.write(`    ${packageName} ${file}\n`);
        }
      }
    }
  }
}

function printPlan(plan) {
  if (plan.length === 0) {
    process.stdout.write("no groups selected\n");
    return;
  }
  for (const entry of plan) {
    process.stdout.write(`${entry.groups.join(", ")}\n  ${planCommand(entry)}\n`);
  }
}

async function validateAndReport() {
  const problems = await validateRegistry();
  if (problems.length === 0) {
    process.stdout.write(`test-group registry covers every unit spec.\n`);
    return 0;
  }
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  return 1;
}

async function runGroups(selection) {
  const plan = buildPlan(selection.groups);
  if (plan.length === 0) {
    process.stderr.write("selection matched no package specs\n");
    return 1;
  }
  printPlan(plan);
  let exitCode = 0;
  for (const entry of plan) {
    const exit = await runPackage(entry);
    if (exit !== 0) exitCode = exit;
  }
  return exitCode;
}

function runPackage(entry) {
  return new Promise((resolvePromise) => {
    const child = spawn(
      "pnpm",
      ["--filter", entry.package, "exec", "vitest", "run", ...entry.filters],
      { stdio: "inherit", shell: process.platform === "win32" },
    );
    child.on("error", (error) => {
      process.stderr.write(
        `failed to start ${entry.package}: ${error.message}\n`,
      );
      resolvePromise(1);
    });
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}

async function run() {
  const { request, flags, errors } = parseArgs(process.argv.slice(2));
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`${error}\n`);
    return 1;
  }
  if (flags.list) {
    listGroups();
    return 0;
  }
  if (flags.validate) return validateAndReport();

  const problems = await validateRegistry();
  if (problems.length > 0) return validateAndReport();
  const selection = resolveSelection(request, request);
  if (selection.errors.length > 0) {
    for (const error of selection.errors) process.stderr.write(`${error}\n`);
    return 1;
  }
  const plan = buildPlan(selection.groups);
  if (flags.plan) {
    printPlan(plan);
    return 0;
  }
  return runGroups(selection);
}

if (await isMainModule(import.meta.url)) {
  const code = await run();
  if (code !== 0) process.exitCode = code;
}
