// The Graph section's data: the log with parents and full ref names, the labels on each row, and
// the lanes the graph draws. No herdr imports, so node can test it.
// The lane layout and labels follow rabeeh-ta/herdr-git-graph (MIT), the way VS Code's Git Graph
// draws a history.

import { short } from "./parse.js";

/** `git log --decorate=full --format=GRAPH_FORMAT`: one tab-separated commit per line. */
export const GRAPH_FORMAT = "%H%x09%P%x09%h%x09%an%x09%cr%x09%D%x09%s";

/** What `git log` walks: one branch, or every branch, tag and remote branch plus HEAD. */
export function graphScope(ref) {
  // Not `--all`: that also walks other tools' private refs (refs/stash, checkpoints), which have no label.
  return ref ? [ref] : ["--branches", "--tags", "--remotes", "--ignore-missing", "HEAD"];
}

export function parseGraphLog(text) {
  return String(text ?? "").split("\n").filter(Boolean).map((line) => {
    const [hash, parents, abbrev, author, date, refs, ...subject] = line.split("\t");
    const labels = labelsOf(refs);
    return {
      hash, abbrev, author, date: short(date), subject: subject.join("\t"), labels,
      parents: parents ? parents.split(" ") : [],
      head: labels.some((l) => l.head),
    };
  });
}

// `%D` with --decorate=full: "HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1".
// Becomes labels: the checked-out branch first, a remote branch of the same name riding on its
// local branch's label (`main | origin`), then other remote branches, then tags.
export function labelsOf(text) {
  const branches = [], remotes = [], tags = [];
  let detached = false;
  for (let name of text ? text.split(", ") : []) {
    const head = name.startsWith("HEAD -> ");
    if (head) name = name.slice(8);
    if (name === "HEAD") detached = true;
    else if (name.startsWith("refs/heads/")) branches.push({ kind: "branch", name: name.slice(11), head });
    else if (name.startsWith("tag: refs/tags/")) tags.push({ kind: "tag", name: name.slice(15) });
    else if (name.startsWith("refs/remotes/") && !name.endsWith("/HEAD")) remotes.push(name.slice(13));
  }
  const paired = new Set();
  for (const b of branches) {
    const r = remotes.find((r) => !paired.has(r) && r.slice(r.indexOf("/") + 1) === b.name);
    if (r) { paired.add(r); b.remote = r.slice(0, r.indexOf("/")); }
  }
  branches.sort((a, b) => Number(b.head) - Number(a.head));
  return [
    ...(detached ? [{ kind: "head", name: "HEAD", head: true }] : []),
    ...branches,
    ...remotes.filter((r) => !paired.has(r)).map((name) => ({ kind: "remote", name })),
    ...tags,
  ];
}

/**
 * Lays commits out on lanes. Commits come newest first, every child before its parents
 * (git log --date-order). A lane is a column waiting for one commit and keeps its column until
 * that commit arrives, so lines bend only where branches fork or merge. A `dashed` commit (the
 * uncommitted changes) draws its line to its parent dashed.
 *
 * Each row gets the commit's `lane` and its `segments`, [fromLane, fromY, toLane, toY, colorLane,
 * dashed] with y 0 = the row's top, 0.5 = the dot, 1 = its bottom. `width` is the most lanes any
 * row uses.
 */
export function layoutLanes(commits) {
  const lanes = [], dashed = []; // lanes[i]: the hash that column waits for, or null.
  const free = () => { const i = lanes.indexOf(null); return i < 0 ? lanes.length : i; };
  let width = 1;
  const rows = commits.map((commit) => {
    const before = lanes.slice(), wasDashed = dashed.slice(), segments = [];
    let lane = before.indexOf(commit.hash);
    if (lane < 0) { lane = free(); lanes[lane] = commit.hash; dashed[lane] = false; } // A branch tip: nothing above it.
    before.forEach((hash, j) => {
      if (hash === null || hash === undefined) return;
      if (hash === commit.hash) {
        segments.push([j, 0, lane, 0.5, j, Boolean(wasDashed[j])]);
        if (j !== lane) { lanes[j] = null; dashed[j] = false; } // Branches that end here.
      } else segments.push([j, 0, j, 1, j, Boolean(wasDashed[j])]);
    });
    const [first, ...rest] = commit.parents;
    lanes[lane] = first ?? null;
    dashed[lane] = Boolean(first && commit.dashed);
    if (first) segments.push([lane, 0.5, lane, 1, lane, dashed[lane]]);
    for (const parent of rest) {
      let k = lanes.indexOf(parent);
      if (k < 0) { k = free(); lanes[k] = parent; dashed[k] = Boolean(commit.dashed); }
      segments.push([lane, 0.5, k, 1, k, dashed[k]]);
    }
    width = Math.max(width, before.length, lanes.length);
    while (lanes.length && lanes[lanes.length - 1] === null) { lanes.pop(); dashed.length = lanes.length; }
    return { lane, segments };
  });
  return { rows, width };
}
