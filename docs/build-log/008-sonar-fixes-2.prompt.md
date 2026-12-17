You are working in the night-shift-crew repository (Node.js ES modules). SonarQube Cloud's quality gate fails again: reliability D on new code. Fix the real causes of these 9 issues. Do not add NOSONAR comments, exclusions or false-positive marks, and do not change any gate. The line numbers may have shifted slightly.

Sort without a compare function (5 places):
- src/judge/observe.mjs line 7
- src/scout/entry-points.mjs line 24
- src/scout/scan-module.mjs line 145
- src/scout/static-map.mjs lines 10 and 49
Add one shared compare function in a small module (for example src/util/order.mjs) that gives the same order on every machine. Compare strings by UTF-16 code units (a < b ? -1 : a > b ? 1 : 0), not localeCompare, because localeCompare depends on locale settings and these results feed hashes and comparisons. Use it in all 5 places, and anywhere else in src/ that sorts strings without a compare function.

Regexes that can be very slow because of backtracking:
- src/judge/evidence-rules.mjs line 80. This one matters most: it reads text from the app under test and could stall a night run. Rewrite it so its running time is linear in the input: simple scanning code, or regexes with no nested or overlapping quantifiers. Also cap the input length it looks at, if it isn't capped already.
- src/scout/static-map.mjs line 67: same approach.

Others:
- src/scout/scan-module.mjs line 29: use Number.parseInt instead of the global parseInt.
- src/scout/tsconfig.mjs line 11: remove the useless assignment to "i" without changing behaviour.

Also check the rest of src/ for the same patterns (sort without a compare function, global parseInt or parseFloat, regexes with nested quantifiers on untrusted text) and fix them the same way.

Tests:
- Add a test for the compare function.
- Add a test that runs the evidence-rules text check on a 200 KB adversarial string. Pick one that would make the old regex slow, for example a long run of the characters its quantifiers overlap on. It must finish in under 200 ms.
- Run `node --test test/`. All tests must still pass.

Do not touch README.md or the runs/ folder. Finish with a short note listing each fix.
