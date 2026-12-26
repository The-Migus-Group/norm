#!/usr/bin/env node
import { isMainModule } from "./is-main-module.mjs";

import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Risk tiers describe how a grouped run trades coverage breadth for wall
 * time. They carry metadata only; every tier is still part of `pnpm verify`.
 */
export const GROUP_TIERS = Object.freeze({
  core: "Cheap general and security-boundary specs; the default fast pass",
  extended:
    "Security- or provider-critical but expensive suites; select when touching those paths",
  soak: "Longest suites; defer to a dedicated pass and pair with the full gate",
});

/**
 * Package name keys match the pnpm `--filter` values used by the root scripts.
 */
const PACKAGES = Object.freeze([
  { name: "@the-migus-group/norm-idp", path: "packages/idp" },
  { name: "@the-migus-group/norm-api", path: "packages/member-api" },
  { name: "@the-migus-group/norm-sdk", path: "packages/app-sdk" },
]);

/**
 * Every unit-lane spec must be claimed by exactly one group; claims are
 * enforced against the working tree by `validateRegistry`, which runs both in
 * `scripts/test-groups.spec.mjs` and at grouped-runner startup.
 *
 * File paths are relative to the package directory. The Miniflare integration
 * suite (`*.integration.spec.ts`) stays outside the registry because it is
 * owned entirely by `pnpm test:integration`.
 */
export const TEST_GROUPS = Object.freeze([
  {
    name: "sdk-protocol",
    tier: "core",
    description: "SDK OIDC, DPoP, and HTTP client behavior",
    packages: {
      "@the-migus-group/norm-sdk": [
        "src/api-client.spec.ts",
        "src/dpop.spec.ts",
        "src/oidc.spec.ts",
      ],
    },
  },
  {
    name: "sdk-resources",
    tier: "core",
    description: "SDK membership, contact, entity, and relationship clients",
    packages: {
      "@the-migus-group/norm-sdk": [
        "src/contact.spec.ts",
        "src/entities.spec.ts",
        "src/membership.spec.ts",
        "src/relationships.spec.ts",
      ],
    },
  },
  {
    name: "api-core",
    tier: "core",
    description:
      "Membership API worker routing, authentication, internal identity, membership, and payment mapping",
    packages: {
      "@the-migus-group/norm-api": [
        "src/auth.spec.ts",
        "src/body.spec.ts",
        "src/internal-identity.spec.ts",
        "src/membership.spec.ts",
        "src/payments.spec.ts",
        "src/worker.spec.ts",
      ],
    },
  },
  {
    name: "api-audience",
    tier: "core",
    description: "Audience lifecycle, entity collections, and contact intake",
    packages: {
      "@the-migus-group/norm-api": [
        "src/audience.spec.ts",
        "src/collections.spec.ts",
        "src/contact.spec.ts",
      ],
    },
  },
  {
    name: "api-admin-review",
    tier: "core",
    description: "Administrative member review endpoints",
    packages: {
      "@the-migus-group/norm-api": ["src/admin-review.spec.ts"],
    },
  },
  {
    name: "api-communications",
    tier: "soak",
    description: "Generic communications workflows (the longest API suite)",
    packages: {
      "@the-migus-group/norm-api": ["src/communications.spec.ts"],
    },
  },
  {
    name: "idp-core",
    tier: "core",
    description:
      "IdP request bodies, parameterized D1 access, logging allowlist, disabled-user D1 triggers, token auth, user policy, cooldown, templates, and redirect seeding",
    packages: {
      "@the-migus-group/norm-idp": [
        "src/body.spec.ts",
        "src/browser/cooldown.spec.ts",
        "src/d1-rest.spec.ts",
        "src/email/template.spec.ts",
        "src/logging.spec.ts",
        "src/schema.spec.ts",
        "src/token-auth.spec.ts",
        "src/user-policy.spec.ts",
        "scripts/seed-client.spec.ts",
      ],
    },
  },
  {
    name: "idp-config",
    tier: "extended",
    description:
      "Fail-closed IdP configuration validation with issuer and redirect origin handling",
    packages: {
      "@the-migus-group/norm-idp": ["src/env.spec.ts"],
    },
  },
  {
    name: "idp-deprovision",
    tier: "extended",
    description: "Identity disable, erase, and audited revocation with rollback",
    packages: {
      "@the-migus-group/norm-idp": ["src/deprovision-user.spec.ts"],
    },
  },
  {
    name: "idp-rate-limits",
    tier: "extended",
    description: "Rate-limit resolution and exhaustion behavior",
    packages: {
      "@the-migus-group/norm-idp": ["src/rate-limits.spec.ts"],
    },
  },
  {
    name: "idp-mail",
    tier: "extended",
    description:
      "Mail queue backoff and SendGrid webhook signature, deduplication, and suppression handling",
    packages: {
      "@the-migus-group/norm-idp": [
        "src/email/mailer.queue.spec.ts",
        "src/email/sendgrid-events.spec.ts",
      ],
    },
  },
]);

const SPEC_SUFFIX = ".spec.ts";
const INTEGRATION_SUFFIX = ".integration.spec.ts";
const TIER_RANK = new Map(
  Object.keys(GROUP_TIERS).map((tier, index) => [tier, index]),
);

function basename(file) {
  return file.slice(file.lastIndexOf("/") + 1);
}

/**
 * Basenames of every unit-lane spec in a package, including scripts specs.
 */
export async function collectSpecFiles(packagePath) {
  const names = [];
  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await walk(resolve(current, entry.name));
      } else if (
        entry.name.endsWith(SPEC_SUFFIX) &&
        !entry.name.endsWith(INTEGRATION_SUFFIX)
      ) {
        names.push(entry.name);
      }
    }
  };
  await walk(resolve(process.cwd(), packagePath));
  return names;
}

function validateGroupShape() {
  const problems = [];
  const packageNames = new Set(PACKAGES.map((pkg) => pkg.name));
  const seen = new Set();
  for (const group of TEST_GROUPS) {
    if (seen.has(group.name)) problems.push(`duplicate group name ${group.name}`);
    seen.add(group.name);
    if (!(group.tier in GROUP_TIERS))
      problems.push(`group ${group.name} has unknown tier ${group.tier}`);
    if (!group.description)
      problems.push(`group ${group.name} needs a description`);
    const packages = Object.entries(group.packages ?? {});
    if (packages.length === 0)
      problems.push(`group ${group.name} has no package files`);
    for (const [packageName, files] of packages) {
      if (!packageNames.has(packageName))
        problems.push(`group ${group.name} names unknown package ${packageName}`);
      if ((files ?? []).length === 0)
        problems.push(`group ${group.name} lists no files for ${packageName}`);
      for (const file of files ?? []) {
        if (!file.endsWith(SPEC_SUFFIX))
          problems.push(`group ${group.name} lists non-spec file ${file}`);
      }
    }
  }
  return problems;
}

/**
 * Verifies the registry mirrors the working tree: shape problems, claims that
 * point at files that no longer exist, and on-disk specs that no group
 * claims. An empty result means the registry is complete.
 */
export async function validateRegistry() {
  const problems = validateGroupShape();
  const specsByPackage = new Map();
  for (const pkg of PACKAGES) {
    specsByPackage.set(pkg.name, new Set(await collectSpecFiles(pkg.path)));
  }
  const claims = new Map();
  for (const group of TEST_GROUPS) {
    for (const [packageName, files] of Object.entries(group.packages ?? {})) {
      const onDisk = specsByPackage.get(packageName) ?? new Set();
      for (const file of files) {
        const name = basename(file);
        const claimKey = `${packageName}:${name}`;
        if (claims.has(claimKey))
          problems.push(
            `${packageName}/${name} is claimed by ${claims.get(claimKey)} and ${group.name}`,
          );
        claims.set(claimKey, group.name);
        if (!onDisk.has(name))
          problems.push(
            `${group.name} claims missing file ${packageName}/${file}`,
          );
      }
    }
  }
  for (const [packageName, names] of specsByPackage) {
    for (const name of names) {
      if (!claims.has(`${packageName}:${name}`))
        problems.push(
          `unclaimed unit spec ${packageName} ${name}: add it to a group in scripts/test-groups.mjs`,
        );
    }
  }
  return problems;
}

/**
 * Resolves `--groups` / `--skip-groups` lists into selected group names.
 * Without `--groups`, the full registry minus skips is selected.
 */
export function selectGroups({ select = [], skip = [] } = {}) {
  const errors = [];
  const names = new Set(TEST_GROUPS.map((group) => group.name));
  for (const name of select)
    if (!names.has(name)) errors.push(`unknown --groups entry: ${name}`);
  for (const name of skip)
    if (!names.has(name)) errors.push(`unknown --skip-groups entry: ${name}`);
  if (select.length === 0 && skip.length === 0)
    errors.push(
      "choose --groups=<names> or --skip-groups=<names>, or run with --list first",
    );
  if (errors.length > 0) return { groups: [], errors };
  const skipped = new Set(skip);
  const groups = (select.length > 0 ? select : [...names]).filter(
    (name) => !skipped.has(name),
  );
  if (groups.length === 0)
    errors.push("no groups remain after exclusions");
  return { groups, errors };
}

/**
 * Flattens groups into one vitest invocation per package, ordered so the
 * commands with only core-tier groups run first and deferred tiers trail.
 * Filters are file basenames, which vitest matches against spec paths.
 */
export function buildPlan(groupNames) {
  const selected = new Set(groupNames);
  const plan = new Map();
  for (const [index, group] of TEST_GROUPS.entries()) {
    if (!selected.has(group.name)) continue;
    for (const [packageName, files] of Object.entries(group.packages)) {
      let entry = plan.get(packageName);
      if (!entry) {
        entry = {
          package: packageName,
          filters: [],
          groups: [],
          firstGroup: index,
          tierRank: TIER_RANK.get(group.tier) ?? TIER_RANK.size,
        };
        plan.set(packageName, entry);
      } else {
        entry.tierRank = Math.min(
          entry.tierRank,
          TIER_RANK.get(group.tier) ?? TIER_RANK.size,
        );
      }
      for (const file of files) {
        if (!entry.filters.includes(basename(file)))
          entry.filters.push(basename(file));
      }
      entry.groups.push(group.name);
    }
  }
  return [...plan.values()]
    .sort(
      (a, b) => a.tierRank - b.tierRank || a.firstGroup - b.firstGroup,
    )
    .map(({ package: packageName, filters, groups }) => ({
      package: packageName,
      filters,
      groups,
    }));
}

/**
 * One pnpm command line per package entry.
 */
export function planCommand(entry) {
  return `pnpm --filter ${entry.package} exec vitest run ${entry.filters.join(" ")}`;
}

const isMain = await isMainModule(import.meta.url);
if (isMain) {
  process.stdout.write(
    "This module holds the grouped-test registry; run scripts/run-test-groups.mjs.\n",
  );
}
