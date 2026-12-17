You are working in the night-shift-crew repository (Node.js ES modules). Make sure the Fixer cannot read the Breaker's private records, and prove it with a test.

Background:
- The Fixer runs Tirion inside an Omega LocalSandbox (`@future-agi/omega-core` 1.4.2) with `confineShell: "required"` (macOS seatbelt). Writes outside the workspace are blocked, but reads are not.
- The Breaker stores its ground truth (the injected fault's file, line and operator, plus `breaker.patch`) in the run folder `runs/<id>/`. That is outside the Fixer's workspace (`runs/<id>/work/fixer/app`), but the Fixer can still read it today.
- The Fixer must receive only the evidence the crew hands it in the prompt.

Tasks:
1. Keep every private record outside the workspace, in one folder per run: `runs/<id>/private/`. This means `breaker.patch` and the Breaker's full result with the ground truth. The Breaker's public result in `steps/breaker.json` should keep only what the Fixer may see: the symptom, which checks failed, and their output. The Judge and the Reporter read the private folder. Update src/crew.mjs and src/run.mjs to match, and keep each step safe to repeat.
2. Deny the Fixer's sandbox any access to the private folder. Read `node_modules/@future-agi/omega-core/dist/sandbox.d.ts` and `sandbox.js` to find how. `antiLeak.forbiddenPaths` and `kernelReadableProtectedPaths` are the likely options. Its docs say forbiddenPaths are "relative to the sandbox root, or absolute inside it", so check whether a path outside the root is enforced at all, and whether the macOS kernel denies reads or only the file tools do.
   - If an option enforces this for shell commands at the kernel level, use it.
   - If none does for a path outside the root, find another real solution and explain it in a comment. One example: deny the whole `runs/` tree and give the Fixer a workspace outside the crew repo. Do not just hide the path from the prompt.
3. Add a test, test/isolation.test.mjs, that proves it with a harmless probe:
   - Write a new probe file with a random canary string into a fresh run's private folder.
   - Build the same sandbox the Fixer uses, on a throwaway workspace.
   - Show that `cat <probe>`, `node -e "require('fs').readFileSync('<probe>')"` and `cp <probe> ./x` all fail, and that the canary appears nowhere in their output.
   - Show that reading a normal file inside the workspace still works.
   - If something cannot be blocked, the test must assert the limit honestly and the comment must say so. Never skip the check silently.
4. Run `node --test test/`. Everything must pass. Also run `node -e "import('./src/crew.mjs').then(()=>console.log('ok'))"`.

Do not change the runs/2026* folders that are already committed. Do not touch README.md. Finish with a short note: which option you used, what it blocks (file tools, shell reads, shell writes), and anything it cannot block.
