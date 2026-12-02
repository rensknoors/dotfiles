// Unified diffs into files and hunks, and the shell script that hands one hunk to `git apply`.
// No herdr or gpui imports, so node can test them (tests/ at the repository root).

/**
 * What the pane runs git with: reads that write nothing under .git, and git's own names.
 * diff.suppressBlankEmpty would write a blank context line as an empty line, which parsePatch
 * skips, so the one-hunk patch would be corrupt.
 */
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false", "-c", "color.ui=false", "-c", "diff.suppressBlankEmpty=false"];
/** What it reads diffs with: git's own patch, which `git apply` takes back. */
export const PATCH = ["--no-ext-diff", "--no-textconv", "--no-color"];

/** The path a `diff --git a/x b/y` (or `diff --cc x`) line names: the new one on a rename. */
export function pathOf(line) {
  const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
  if (m) return m[1] === m[2] ? m[1] : m[2];
  return line.replace(/^diff --(cc|combined) /, "");
}

/** A unified diff into files, each with the header lines a patch of one hunk needs. */
export function parsePatch(text) {
  const files = [];
  let file = null, hunk = null;
  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (/^diff --(git|cc|combined) /.test(line)) {
      file = { header: [line], hunks: [], path: pathOf(line), notes: [], binary: false, add: 0, del: 0 };
      files.push(file); hunk = null; continue;
    }
    if (!file) continue;
    if (line.startsWith("@@")) { hunk = { header: line, lines: [] }; file.hunks.push(hunk); continue; }
    if (!hunk) {
      file.header.push(line);
      // Git ends the name with a tab when it has a space in it.
      if (line.startsWith("+++ b/")) file.path = line.slice(6).replace(/\t$/, "");
      if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true;
      if (/^(new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to)/.test(line)) file.notes.push(line);
      continue;
    }
    if (!line) continue;
    if (line[0] === "+") file.add++;
    else if (line[0] === "-") file.del++;
    hunk.lines.push(line);
  }
  return files;
}

/** A patch of one hunk: its file's header lines, then the hunk. */
export function hunkPatch(file, hunk) {
  return [...file.header, hunk.header, ...hunk.lines].join("\n");
}

/** What each hunk action runs: one `git` argument list, or several that run in turn. */
export const HUNK = {
  stage: ["apply", "--cached"],
  unstage: ["apply", "--cached", "-R"],
  discardUnstaged: ["apply", "-R"],
  // A staged hunk is in the index and the working tree: check that it reverses cleanly in the
  // working tree first, so a failure leaves it staged rather than half discarded.
  discardStaged: [["apply", "-R", "--check"], ["apply", "--cached", "-R"], ["apply", "-R"]],
};

/**
 * The `sh -c` script for `args` (one git command or a list of them). Run as
 * `sh -c <script> sh <patch>`: each command reads the patch, `$1`, on stdin, and runs only if
 * the one before it succeeded.
 */
export function applyScript(args) {
  const steps = Array.isArray(args[0]) ? args : [args];
  return steps.map((s) => `printf '%s\\n' "$1" | GIT_TERMINAL_PROMPT=0 git ${s.join(" ")} --whitespace=nowarn -`).join(" && ");
}
