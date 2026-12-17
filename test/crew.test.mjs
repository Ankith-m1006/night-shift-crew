import { test } from "node:test";
import assert from "node:assert/strict";
import { TEST_FILE, cleanTsconfig, modelSpendUsd } from "../src/crew.mjs";

test("model spend uses the whole session, falling back only for turn-only results", () => {
  const turn = { estimated_usd_micros: 250000 };
  assert.equal(modelSpendUsd({ usage: { session: { estimated_usd_micros: 1250000 }, turn } }), 1.25);
  assert.equal(modelSpendUsd({ usage: { turn } }), 0.25);
  assert.equal(modelSpendUsd({ usage: { session: {}, turn } }), 0);
  assert.equal(modelSpendUsd({}), 0);
});

test("test paths require a test directory segment or a test filename suffix", () => {
  for (const path of ["test/a.js", "lib/tests/fixture.json", "__tests__/nested/a", "a.test.tsx", "src/a.spec.cjs"]) assert.ok(TEST_FILE.test(path), path);
  for (const path of ["contest/a.js", "src/testing/a.ts", "src/__tests__", "a.spec.ts.map", "a.test.css", "test.js"]) assert.ok(!TEST_FILE.test(path), path);
});

test("tsconfig comments and trailing commas do not affect quoted content", () => {
  const text = String.raw`{ // aliases
    "compilerOptions": { "paths": { "@/*": ["./src/*", /* alias */ ], }, },
    "literal": "\"https://example/*path*/,}", /* multi
    line */
  }`;
  assert.deepEqual(JSON.parse(cleanTsconfig(text)), {
    compilerOptions: { paths: { "@/*": ["./src/*"] } }, literal: '"https://example/*path*/,}'
  });
  assert.throws(() => cleanTsconfig("{} /*"), SyntaxError);
});
