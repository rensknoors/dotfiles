// Parsers for what the git panel reads, and the remote's host. No herdr imports, so node can
// test them (tests/ at the repository root).

/** Git's message, without hints and blank lines, short enough for one notice. */
export function tidy(text) {
  return String(text ?? "").split("\n").map((l) => l.trim())
    .filter((l) => l && !l.startsWith("hint:") && !/^\(use "git/.test(l))
    .join(" · ").replace(/^error: |^fatal: /, "").slice(0, 400);
}

/** `git status --porcelain=v2 --branch -z --no-renames`: the branch line and every file. */
export function parseStatus(text) {
  const head = { name: null, oid: null, upstream: null, ahead: 0, behind: 0 }, files = [];
  const entries = text.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;
    if (e.startsWith("# ")) {
      const [, key, ...rest] = e.split(" "), value = rest.join(" ");
      if (key === "branch.head") head.name = value === "(detached)" ? null : value;
      else if (key === "branch.oid") head.oid = value === "(initial)" ? null : value;
      else if (key === "branch.upstream") head.upstream = value;
      else if (key === "branch.ab") { const m = /\+(\d+) -(\d+)/.exec(value); if (m) { head.ahead = +m[1]; head.behind = +m[2]; } }
      continue;
    }
    const kind = e[0], parts = e.split(" ");
    if (kind === "?") files.push(file(e.slice(2), ".", ".", { untracked: true }));
    else if (kind === "1") files.push(file(parts.slice(8).join(" "), parts[1][0], parts[1][1]));
    else if (kind === "2") { files.push(file(parts.slice(9).join(" "), parts[1][0], parts[1][1])); i++; }
    else if (kind === "u") files.push(file(parts.slice(10).join(" "), parts[1][0], parts[1][1], { conflict: true }));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { head, files };
}

function file(path, x, y, { untracked = false, conflict = false } = {}) {
  return {
    path, x, y, untracked, conflict,
    staged: !untracked && !conflict && x !== ".",
    unstaged: untracked || conflict || y !== ".",
    add: 0, del: 0,
  };
}

/** `git diff --numstat -z` into { path: { add, del } }, added onto `into`. */
export function addNumstat(text, into) {
  for (const entry of text.split("\0")) {
    const [a, d, ...rest] = entry.split("\t");
    if (!rest.length) continue;
    const path = rest.join("\t"), old = into[path] ?? { add: 0, del: 0 };
    into[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0) };
  }
  return into;
}

export const BRANCH_FORMAT = "%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(committerdate:relative)";
export function parseBranches(text) {
  return text.split("\n").filter(Boolean).map((line) => {
    const [head, name, upstream, track, date] = line.split("\t");
    const ahead = +(/ahead (\d+)/.exec(track)?.[1] ?? 0), behind = +(/behind (\d+)/.exec(track)?.[1] ?? 0);
    return { name, current: head === "*", upstream: upstream || null, gone: track === "gone", ahead, behind, date: short(date) };
  });
}

export const LOG_FORMAT = "%H%x09%h%x09%an%x09%cr%x09%D%x09%s";
export function parseLog(text) {
  return text.split("\n").filter(Boolean).map((line) => {
    const [hash, abbrev, author, date, refs, ...subject] = line.split("\t");
    return { hash, abbrev, author, date: short(date), refs: refs ? refs.split(", ").filter(Boolean) : [], subject: subject.join("\t") };
  });
}

export const STASH_FORMAT = "%gd%x09%cr%x09%gs";
export function parseStash(text) {
  return text.split("\n").filter(Boolean).map((line) => {
    const [ref, date, ...subject] = line.split("\t");
    return { ref, date: short(date), subject: subject.join("\t").replace(/^(WIP on|On) [^:]+: /, "") };
  });
}

// "3 hours ago" → "3h", the way lazygit's lists stay narrow. graph.js uses it too.
export function short(date = "") {
  const m = /^(\d+) (second|minute|hour|day|week|month|year)s? ago$/.exec(date.trim());
  if (!m) return date.replace(/, \d+ \w+ ago$/, "").replace(/ ago$/, "");
  return m[1] + { second: "s", minute: "m", hour: "h", day: "d", week: "w", month: "mo", year: "y" }[m[2]];
}

// ---------- The remote's host ----------

// Each known host: what it's called, what a pull request is called there, and its commit page,
// the way lazygit's `services` map a remote to its web pages. Anything else gets its own
// host name and `/commit/<hash>`, the common form (Gitea, Forgejo, cgit, sourcehut).
const HOSTS = [
  { test: /(^|\.)github\b/, kind: "github", name: "GitHub", term: "Pull Request", commit: "/commit/" },
  { test: /(^|\.)gitlab\b/, kind: "gitlab", name: "GitLab", term: "Merge Request", commit: "/-/commit/" },
  { test: /(^|\.)bitbucket\b/, kind: "bitbucket", name: "Bitbucket", term: "Pull Request", commit: "/commits/" },
  { test: /(^|\.)(dev\.azure\.com|visualstudio\.com)$/, kind: "azure", name: "Azure DevOps", term: "Pull Request", commit: "/commit/" },
  { test: /^codeberg\.org$/, kind: "gitea", name: "Codeberg", term: "Pull Request", commit: "/commit/" },
  { test: /(^|\.)(gitea|forgejo)\b/, kind: "gitea", name: "Gitea", term: "Pull Request", commit: "/commit/" },
  { test: /^git\.sr\.ht$/, kind: "sourcehut", name: "sourcehut", term: "Patch", commit: "/commit/" },
];

/** A host name's forge: { kind, name, term, commit }. Unknown hosts are named by their host. */
export function hostInfo(host) {
  host = String(host ?? "").toLowerCase();
  const known = HOSTS.find((h) => h.test.test(host));
  return known ? { kind: known.kind, name: known.name, term: known.term, commit: known.commit }
    : { kind: "other", name: host || "remote", term: "Pull Request", commit: "/commit/" };
}

/**
 * A remote URL (https, ssh or scp-like `git@host:owner/repo`) as the repository's web page:
 * { kind, name, term, web, commit }. Null for local remotes, which have no web page.
 */
export function forge(url) {
  url = String(url ?? "").trim();
  if (!url || /^file:/i.test(url) || url.startsWith("/") || url.startsWith(".")) return null;
  let scheme = "https", host, path, m;
  if ((m = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]+@)?([^/:]+)(:\d+)?\/(.+)$/i.exec(url))) {
    host = m[2]; path = m[4];
    if (/^https?$/i.test(m[1])) { scheme = m[1].toLowerCase(); host += m[3] ?? ""; }
  } else if ((m = /^(?:[^@/]+@)?([^:/]{2,}):(?!\/\/)(.+)$/.exec(url))) {
    host = m[1]; path = m[2];
  } else return null;
  host = host.toLowerCase();
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  // Azure DevOps ssh remotes are ssh.dev.azure.com:v3/org/project/repo; its pages are
  // dev.azure.com/org/project/_git/repo.
  if (host === "ssh.dev.azure.com" || host.startsWith("vs-ssh.")) {
    const [, org, project, repo] = path.split("/");
    host = "dev.azure.com"; path = `${org}/${project}/_git/${repo}`;
  }
  return { ...hostInfo(host.replace(/:\d+$/, "")), web: `${scheme}://${host}/${path}` };
}

/**
 * The web remote for `branch`, from `git config --get-regexp '^(remote\..+\.url|branch\..+\.remote)$'`:
 * the branch's own remote, then origin, then any other remote with a web page.
 */
export function remoteForge(branch, config) {
  const urls = {}, remotes = {};
  for (const line of String(config ?? "").split("\n")) {
    let m;
    if ((m = /^remote\.(.+)\.url (.+)$/.exec(line))) urls[m[1]] ??= m[2];
    else if ((m = /^branch\.(.+)\.remote (.+)$/.exec(line))) remotes[m[1]] = m[2];
  }
  for (const name of [remotes[branch], "origin", ...Object.keys(urls)]) {
    const f = name && urls[name] ? forge(urls[name]) : null;
    if (f) return f;
  }
  return null;
}
