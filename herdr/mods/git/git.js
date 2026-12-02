// Git for the panel: one runner. The parsers live in parse.js, re-exported here.
import { exec } from "herdr";
import { tidy } from "./parse.js";

export * from "./parse.js";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false", "-c", "color.ui=false"];

// Writes never wait on a prompt nobody can answer: no credential prompt, no editor.
const WRITE_ENV = ["GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=true", "GIT_SEQUENCE_EDITOR=true", "GIT_MERGE_AUTOEDIT=no"];

/** Runs a read-only git command in the repo. Resolves with exec's result. */
export function read(repo, args, timeout) {
  return exec("git", [...READ, ...args], { cwd: repo.root, on: repo.on, timeout });
}

/** Runs a git command that changes the repo. Throws with git's own message on failure. */
export async function write(repo, args, timeout = 60000) {
  const r = await exec("env", [...WRITE_ENV, "git", ...args], { cwd: repo.root, on: repo.on, timeout });
  if (r.code !== 0) throw new Error(tidy(r.stderr || r.stdout) || `git ${args[0]} failed`);
  return tidy(r.stdout || r.stderr);
}
