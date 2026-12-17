import { test } from "node:test";
import assert from "node:assert/strict";
import { TEST_FILE, cleanTsconfig } from "../src/crew.mjs";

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
