import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPlan,
  collectSpecFiles,
  GROUP_TIERS,
  planCommand,
  selectGroups,
  TEST_GROUPS,
  validateRegistry,
} from "./test-groups.mjs";
import { parseArgs, resolveSelection } from "./run-test-groups.mjs";

test("plan runs cheap tiers before deferred package commands", () => {
  const plan = buildPlan(["api-communications", "sdk-protocol", "api-core"]);
  const order = plan.map((entry) => entry.package);
  // A core-tier command precedes the command whose cheapest group is soak.
  assert.ok(
    order.indexOf("@the-migus-group/norm-sdk") <
      order.indexOf("@the-migus-group/norm-api"),
  );
  // Within an entry, registry order keeps core groups ahead of soak ones.
  const api = plan.find(
    (entry) => entry.package === "@the-migus-group/norm-api",
  );
  assert.ok(api.groups.indexOf("api-core") < api.groups.indexOf("api-communications"));
  assert.equal(plan[0].groups[0], "sdk-protocol");
});

test("plan scopes each file to its owning package command", () => {
  const plan = buildPlan(["api-core", "sdk-protocol"]);
  const commands = plan.map((entry) => planCommand(entry));
  assert.equal(plan.length, 2);
  assert.ok(
    commands.some(
      (command) =>
        command.startsWith("pnpm --filter @the-migus-group/norm-api exec") &&
        command.includes("worker.spec.ts"),
    ),
  );
  assert.ok(
    commands.some(
      (command) =>
        command.startsWith("pnpm --filter @the-migus-group/norm-sdk exec") &&
        command.includes("oidc.spec.ts"),
    ),
  );
  assert.ok(!commands.some((command) => command.includes("communications")));
});

test("skipping a group removes only that group's files", () => {
  const selection = selectGroups({ skip: ["api-communications"] });
  assert.deepEqual(selection.errors, []);
  const plan = buildPlan(selection.groups);
  const apiEntry = plan.find(
    (entry) => entry.package === "@the-migus-group/norm-api",
  );
  assert.ok(apiEntry);
  assert.ok(!apiEntry.filters.includes("communications.spec.ts"));
  assert.ok(apiEntry.filters.includes("worker.spec.ts"));
});

test("full selection covers every registered group", () => {
  const selection = selectGroups({ select: TEST_GROUPS.map((g) => g.name) });
  assert.deepEqual(selection.errors, []);
  assert.equal(selection.groups.length, TEST_GROUPS.length);
});

test("selection rejects unknown and empty combinations", () => {
  assert.ok(selectGroups({ select: ["nope"] }).errors.some((e) => /--groups/u.test(e)));
  assert.ok(
    selectGroups({ skip: ["nope"] }).errors.some((e) => /skip-groups/u.test(e)),
  );
  assert.ok(selectGroups().errors.length > 0);
  assert.ok(
    selectGroups({ select: ["api-core"], skip: ["api-core"] }).errors.some(
      (e) => /no groups remain/u.test(e),
    ),
  );
});

test("parseArgs understands repeated and comma-separated selectors", () => {
  const { request, errors } = parseArgs([
    "--groups=api-core",
    "--groups",
    "idp-config,idp-core",
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(request.select, ["api-core", "idp-config", "idp-core"]);
  assert.equal(request.tier, "");
});

test("parseArgs rejects conflicting and unknown input", () => {
  assert.ok(
    parseArgs([
      "--groups",
      "api-core",
      "--tier",
      "core",
    ]).errors.length > 0,
  );
  assert.ok(parseArgs(["--wat"]).errors.some((e) => /unknown flag/u.test(e)));
  assert.ok(parseArgs(["--list", "--validate", "--plan"]).errors.length === 0);
  assert.ok(parseArgs(["--groups"]).errors.some((e) => /requires a value/u.test(e)));
});

test("tier selection subtracts skips and requires a selection", () => {
  const tiered = resolveSelection(
    { tier: "core", skip: ["idp-core"], select: [] },
    { tier: "core", skip: ["idp-core"] },
  );
  assert.deepEqual(tiered.errors, []);
  assert.ok(!tiered.groups.includes("idp-core"));
  assert.ok(tiered.groups.includes("api-core"));

  const unknown = resolveSelection(
    { tier: "premium", select: [], skip: [] },
    { tier: "premium" },
  );
  assert.ok(unknown.errors.some((e) => /unknown --tier/u.test(e)));

  const bare = resolveSelection(
    { tier: "", select: [], skip: [] },
    { tier: "", select: [], skip: [] },
  );
  assert.ok(bare.errors.length > 0);

  assert.ok(
    resolveSelection(
      { tier: "core", select: ["api-core"], skip: [] },
      { tier: "core", select: ["api-core"] },
    ).errors.length > 0,
  );
});

test("every tier in the registry is described", () => {
  const tiers = new Set(TEST_GROUPS.map((group) => group.tier));
  for (const tier of tiers) assert.ok(tier in GROUP_TIERS);
  assert.ok(Object.keys(GROUP_TIERS).length >= tiers.size);
});

test("registry stays consistent with the on-disk specs", async () => {
  assert.deepEqual(await validateRegistry(), []);
});

test("collectSpecFiles ignores integration specs", async () => {
  const names = await collectSpecFiles("packages/idp");
  assert.ok(names.includes("worker.integration.spec.ts") === false);
  assert.ok(names.includes("token-auth.spec.ts"));
});
