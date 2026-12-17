Three fixes in the fix-and-prove step, found by run fix-16707b11 (kept unedited). Do not run real fixes; Claude Code does.

1. src/bad-night/case-fixer.mjs has a hard-coded expectation sentence ("The app should not hang …") whatever the finding was. Build the expectation instead from the case's "expect" field plus one general sentence per rule that fired. Put the sentences in a table next to the rules, written generally, for example R2: "it should finish within its time budget"; R3: "it should not report success when a required delivery failed"; R5: "repeating a request must not repeat work that already succeeded; a retry should only redo what failed"; R7: "work still owed should be done once the service is back". Cover R1 to R9. No app-specific words.
2. Save the exact prompt given to the Fixer as runs/<fix-run>/fixer.prompt.txt (with key values redacted), and link it from FIX-REPORT.md.
3. For a stacked fix (--base-patch), Judge part d must replay the "original" side on the pinned commit plus the base patch, the same code the evidence was recorded on, not on the bare pinned commit. Part e likewise. Record which code each side used in proof.json and FIX-REPORT.md.

Add tests with stubs for all three. Run the tests that work inside your sandbox (skip test/isolation.test.mjs). Do not touch README.md or runs/.
