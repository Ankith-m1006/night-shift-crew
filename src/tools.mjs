import { accessSync, constants, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { expandHome, loadConfig } from "./run.mjs";

function checked(path, mode = constants.X_OK) {
  try {
    if (!isAbsolute(path) || !statSync(path).isFile()) throw new Error("expected an absolute path to a regular file");
    accessSync(path, mode);
  } catch (cause) {
    throw new Error(`Cannot use tool ${path}: ${cause.message}`, { cause });
  }
  return path;
}

const node = checked(process.execPath);
const bin = dirname(node);
const npmBin = join(bin, "../lib/node_modules/npm/bin");
export const tools = Object.freeze({
  node, git: checked("/usr/bin/git"), sh: checked("/bin/sh"), tar: checked("/usr/bin/tar"),
  npm: checked(join(npmBin, "npm-cli.js"), constants.R_OK),
  npx: checked(join(npmBin, "npx-cli.js"), constants.R_OK),
  tirion: checked(expandHome(loadConfig().tirion.bin))
});

// The fnm node directory and ~/.local/bin/tirion are fixed paths, but still user-writable.
export const fixedEnv = (base = {}) => ({ ...base, PATH: `${bin}:/usr/bin:/bin` });
