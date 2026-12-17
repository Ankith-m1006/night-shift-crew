You are working in the night-shift-crew repository (Node.js ES modules, no build step). SonarQube Cloud's quality gate fails on this code. Fix the real causes of these 7 issues. Do not add NOSONAR comments, do not exclude files, and do not change any SonarQube setting.

Issues reported at commit f83c4b0:

src/crew.mjs
- line 13 (reliability): "Group parts of the regex together to make the intended operator precedence explicit." This is the TEST_FILE regular expression.
- line 35 (reliability): "Simplify this regular expression to reduce its complexity; it can be very slow because of backtracking." This is the code that strips comments and trailing commas from tsconfig.json before JSON.parse.
- lines 25, 26 and 102 (security): "Make sure the PATH variable only contains fixed, unwriteable directories." These are execFileSync calls that run "git" by bare name.

src/target.mjs
- lines 10 and 35 (security): the same PATH issue. These are the git helper and the "npm ci" call.

What to do:
1. Rewrite the TEST_FILE regex so that every alternative is grouped explicitly. It must match exactly the same paths as before.
2. Replace the tsconfig comment and trailing-comma stripping with code that cannot backtrack badly. For example, a small character-by-character scanner that removes // and /* */ comments outside strings and drops commas that come right before } or ]. It must still parse Pronto-style tsconfig files.
3. For PATH, make a real fix, not a trick to silence the rule. Add a new module src/tools.mjs that finds every external program once at startup and returns absolute paths:
   - git: /usr/bin/git, or another absolute path checked to exist and be executable.
   - node: process.execPath.
   - npm and npx: the npm-cli.js and npx-cli.js that ship next to that node (lib/node_modules/npm/bin/), run as [node, cli.js, ...].
   - tirion: the path from crew.config.json, after expandHome.
   Each one must exist, be a regular file, and be executable (or readable, for the .js files). Throw a clear error otherwise.
   Every execFileSync or spawn must use these absolute paths. Every child process must get an explicit env whose PATH is a fixed minimal list: the directory of node, then /usr/bin, then /bin. Do not inherit the parent's PATH.
   For commands run inside the Omega LocalSandbox (runLocked in src/target.mjs and the Fixer in src/crew.mjs), pass the same fixed PATH through the profile's env.
4. Add a short comment in src/tools.mjs that says plainly what this cannot fully guarantee: node's own folder (installed by fnm under the user's home) and ~/.local/bin/tirion are writable by the user, so they are fixed but not unwriteable.
5. Add tests in test/ using node:test:
   - TEST_FILE matches the same sample paths as before (include positive and negative examples).
   - The tsconfig cleaner handles line comments, block comments, a "//" inside a string, and trailing commas.
   - src/tools.mjs returns absolute paths that exist.
6. Run `node --test test/` and make sure it passes. Also run `node -e "import('./src/crew.mjs').then(()=>console.log('ok'))"` to make sure every module still loads.

Keep each change small and in the existing style. Do not touch the runs/ folder or the README. Finish with a short note listing each file you changed and why.
