import assert from "node:assert/strict";
import test from "node:test";
import {
  advisoryIsAllowed,
  parseSecurityAuditReport,
  severityIsBlocked,
} from "./security-audit.mjs";

test("allows an advisory covered by a matching Miniflare path exception", () => {
  const allowed = advisoryIsAllowed(
    {
      module_name: "undici",
      findings: [{ paths: ["packages__idp>miniflare>undici"] }],
    },
    [{
      scope: "packages__idp>miniflare",
    }],
  );
  assert.equal(allowed, true);
});

test("rejects an advisory outside the exception scope", () => {
  const allowed = advisoryIsAllowed(
    {
      module_name: "hono",
      findings: [{ paths: ["packages__idp>hono"] }],
    },
    [{
      scope: "packages__idp>miniflare",
    }],
  );
  assert.equal(allowed, false);
});

test("blocks every dependency advisory severity", () => {
  for (const severity of ["info", "low", "moderate", "high", "critical"]) {
    assert.equal(severityIsBlocked({ severity }), true);
  }
  assert.equal(severityIsBlocked({ severity: "unknown" }), false);
});

test("requires a complete pnpm audit report even after command failure", () => {
  assert.throws(
    () => parseSecurityAuditReport('{"error":{"code":"EAI_AGAIN"}}', 1),
    /pnpm audit failed/u,
  );
  assert.throws(
    () => parseSecurityAuditReport('{"advisories":{}}', 0),
    /incomplete or unverifiable/u,
  );
  assert.throws(
    () => parseSecurityAuditReport("{}", 2),
    /unexpected status/u,
  );
  const report = parseSecurityAuditReport(JSON.stringify({
    advisories: {},
    metadata: {
      vulnerabilities: {
        critical: 0,
        high: 0,
        moderate: 0,
        low: 0,
        info: 0,
      },
    },
  }), 0);
  assert.deepEqual(report.advisories, {});
  assert.deepEqual(
    parseSecurityAuditReport(JSON.stringify({
      advisories: {
        1: {
          severity: "low",
          module_name: "example",
          title: "Example advisory",
        },
      },
      metadata: {
        vulnerabilities: {
          info: 0,
          critical: 0,
          high: 0,
          moderate: 0,
          low: 1,
        },
      },
    }), 1).metadata.vulnerabilities.low,
    1,
  );
});

test("rejects inconsistent or malformed audit advisories", () => {
  const vulnerabilities = {
    info: 0,
    low: 0,
    moderate: 0,
    high: 0,
    critical: 0,
  };
  for (const [report, status, pattern] of [
    [
      { advisories: { bad: null }, metadata: { vulnerabilities } },
      0,
      /invalid or incomplete advisory/u,
    ],
    [
      {
        advisories: {},
        metadata: {
          vulnerabilities: { ...vulnerabilities, high: 1 },
        },
      },
      0,
      /does not match/u,
    ],
    [
      {
        advisories: {
          1: {
            severity: "high",
            module_name: "example",
            title: "Example",
          },
        },
        metadata: {
          vulnerabilities: { ...vulnerabilities, high: 1 },
        },
      },
      0,
      /status does not match/u,
    ],
  ]) {
    assert.throws(
      () => parseSecurityAuditReport(JSON.stringify(report), status),
      pattern,
    );
  }
});
