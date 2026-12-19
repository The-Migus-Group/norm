#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

function parsePackageKey(rawKey) {
  let key = rawKey.trim().replace(/^["']|["']$/gu, "").replace(/:$/u, "");
  const peerStart = key.indexOf("(");
  if (peerStart >= 0) key = key.slice(0, peerStart);
  const separator = key.lastIndexOf("@");
  if (separator <= 0) return null;
  const name = key.slice(0, separator);
  const version = key.slice(separator + 1);
  if (!name || !version) return null;
  return { name, version };
}

function deterministicUuid(value) {
  const digest = Buffer.from(
    createHash("sha256").update(value).digest("hex"),
    "hex",
  );
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function compareComponents(left, right) {
  const leftKey = `${left.name}@${left.version}`;
  const rightKey = `${right.name}@${right.version}`;
  if (leftKey < rightKey) return -1;
  if (leftKey > rightKey) return 1;
  return 0;
}

export function createCycloneDxSbom(
  lockfileText,
  directPackages = [],
  { normVersion, sourceCommit } = {},
) {
  const components = new Map();
  for (const line of lockfileText.split(/\r?\n/u)) {
    const match = /^  ['"]?(.+?)['"]?:$/u.exec(line);
    if (!match) continue;
    const component = parsePackageKey(match[1]);
    if (!component) continue;
    const purl =
      `pkg:npm/${encodeURIComponent(component.name)}@` +
      encodeURIComponent(component.version);
    components.set(purl, {
      type: "library",
      name: component.name,
      version: component.version,
      purl,
    });
  }
  for (const component of directPackages) {
    if (!component.name || !component.version) continue;
    const purl =
      `pkg:npm/${encodeURIComponent(component.name)}@` +
      encodeURIComponent(component.version);
    components.set(purl, {
      type: "library",
      name: component.name,
      version: component.version,
      purl,
      scope: "required",
    });
  }
  const lockfileSha256 = createHash("sha256")
    .update(lockfileText)
    .digest("hex");
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${deterministicUuid(
      `norm-release:${lockfileSha256}:${normVersion ?? ""}:${sourceCommit ?? ""}`,
    )}`,
    version: 1,
    metadata: {
      ...(normVersion
        ? {
            component: {
              type: "application",
              name: "@the-migus-group/norm",
              version: normVersion,
              ...(sourceCommit
                ? {
                    properties: [
                      {
                        name: "norm.sourceCommit",
                        value: sourceCommit,
                      },
                    ],
                  }
                : {}),
            },
          }
        : {}),
      tools: {
        components: [
          {
            type: "application",
            name: "norm-release-artifacts",
            version: "1",
          },
        ],
      },
    },
    components: [...components.values()].sort(compareComponents),
  };
}

export async function createReleaseSbom(
  lockfilePath,
  outputPath,
  options = {},
) {
  const lockfileText = await readFile(lockfilePath, "utf8");
  const sbom = createCycloneDxSbom(lockfileText, [], options);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");
  return sbom;
}
