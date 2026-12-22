import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  compareQualityBudgets,
  extractQualityMetric,
  qualityBudgetCanDecrease,
  QUALITY_LIMITS,
  updateQualityBudget,
  validateEslintResult,
  validateQualityBudget,
} from "./quality-budget.mjs";

const allowance = (file, rule, metrics) => ({ file, rule, metrics });

test("extracts every quality metric from ESLint diagnostics", () => {
  assert.equal(
    extractQualityMetric("complexity", "Function has a complexity of 19. Maximum allowed is 15."),
    19,
  );
  assert.equal(
    extractQualityMetric("max-depth", "Blocks are nested too deeply (5). Maximum allowed is 4."),
    5,
  );
  assert.equal(
    extractQualityMetric(
      "max-lines-per-function",
      "Function has too many lines (281). Maximum allowed is 150.",
    ),
    281,
  );
  assert.equal(
    extractQualityMetric(
      "max-params",
      "Function has too many parameters (7). Maximum allowed is 5.",
    ),
    7,
  );
  assert.equal(
    extractQualityMetric(
      "max-statements",
      "Function has too many statements (56). Maximum allowed is 40.",
    ),
    56,
  );
});

test("accepts unchanged quality debt and rejects new or changed debt", () => {
  const expected = [allowance("src/worker.ts", "complexity", [20, 41])];
  assert.deepEqual(compareQualityBudgets(expected, expected), []);
  assert.match(
    compareQualityBudgets(expected, [
      allowance("src/worker.ts", "complexity", [20, 42]),
    ])[0],
    /observed/u,
  );
  assert.match(
    compareQualityBudgets([], expected)[0],
    /not budgeted/u,
  );
});

test("permits only reductions when updating the budget", () => {
  const expected = [
    allowance("src/worker.ts", "complexity", [20, 41]),
    allowance("src/worker.ts", "max-depth", [5]),
  ];
  assert.equal(
    qualityBudgetCanDecrease(expected, [
      allowance("src/worker.ts", "complexity", [41]),
    ]),
    true,
  );
  assert.equal(
    qualityBudgetCanDecrease(expected, [
      allowance("src/worker.ts", "complexity", [20, 42]),
    ]),
    false,
  );
  assert.equal(
    qualityBudgetCanDecrease(expected, [
      allowance("src/new.ts", "complexity", [16]),
    ]),
    false,
  );
});

test("locks the enforced quality limits", () => {
  const valid = validateQualityBudget({
    version: 1,
    limits: QUALITY_LIMITS,
    allowances: [],
  });
  assert.deepEqual(valid, []);
  assert.throws(() =>
    validateQualityBudget({
      version: 1,
      limits: { ...QUALITY_LIMITS, complexity: 20 },
      allowances: [],
    })
  );
  assert.throws(() =>
    validateQualityBudget({
      version: 1,
      limits: QUALITY_LIMITS,
      allowances: [
        allowance("src/worker.ts", "complexity", [QUALITY_LIMITS.complexity]),
      ],
    })
  );
});

test("rejects failed or signalled ESLint collection", () => {
  assert.throws(
    () => validateEslintResult(
      { status: 1, stdout: "[]", stderr: "fatal parse error", signal: null },
      "worker",
    ),
    /exit status 1.*fatal parse error/u,
  );
  assert.throws(
    () => validateEslintResult(
      { status: null, stdout: "[]", stderr: "", signal: "SIGTERM" },
      "worker",
    ),
    /SIGTERM/u,
  );
  assert.doesNotThrow(() =>
    validateEslintResult(
      { status: 0, stdout: "[]", stderr: "", signal: null },
      "worker",
    )
  );
});

test("updates only a decreasing budget through the file-writing path", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "norm-quality-budget-"));
  const path = resolve(directory, "quality-budget.json");
  const expected = [
    allowance("packages/idp/src/worker.ts", "complexity", [20, 41]),
  ];
  const decreased = [
    allowance("packages/idp/src/worker.ts", "complexity", [19]),
  ];

  await updateQualityBudget(path, expected, decreased);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(saved.allowances, decreased);

  await assert.rejects(
    updateQualityBudget(path, expected, [
      allowance("packages/idp/src/worker.ts", "complexity", [20, 42]),
    ]),
    /introduces or increases/u,
  );
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
});
