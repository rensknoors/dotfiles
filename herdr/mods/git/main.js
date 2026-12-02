// A lazygit-style git panel: files, branches, commits, stash, pull requests and a commit graph in
// one card. Keyboard (lazygit's keys) or mouse; diffs open in a `git-diff` pane beside the terminals.
// Talks to the diff panes through shared state: DIFF holds what each tab's pane shows,
// TOUCH is bumped after any change so every panel and diff pane reloads.

import { View, div, svg, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, run, shared, setShared, nextCommand, layout, keys, checking } from "herdr";
import * as G from "./git.js";
import { GRAPH_FORMAT, graphScope, parseGraphLog, layoutLanes } from "./graph.js";

// local: no Commits section (the Graph covers it), keys start at 1, and each section has an icon
// in its own theme color.
const SECTIONS = [
  { id: "files", title: "Files", key: "1", icon: "file-diff", color: "ansi2" },
  { id: "branches", title: "Branches", key: "2", icon: "branch", color: "ansi4" },
  { id: "stash", title: "Stash", key: "3", icon: "archive", color: "ansi5" },
  { id: "pullRequests", title: "Pull Requests", key: "4", icon: "pull-request", color: "ansi3" },
  { id: "graph", title: "Graph", key: "5", icon: "git-graph", color: "ansi6" },
];
const DIFF = "git.diff.v1";
const TOUCH = "git.touch.v1";
const FOCUS = "git.focus.v1"; // Set to Date.now() by mods/git-open: take the keyboard once shown.
const DIFF_FOCUS = "git.diff.focus.v1"; // { tab, at }: that tab's diff pane takes the keyboard (focusDiff).
// The text prompts and their placeholders. InputState takes a placeholder only when it's made,
// so each prompt has its own state.
const PROMPTS = { branch: "branch-name", stash: "message (optional)" };
// Pull requests come from the network (gh, glab): listed at most this often, however often git is
// reread (R and the palette's refresh list them at once).
const PULL_REQUEST_EVERY = { local: 10000, remote: 5000 };
const ROW = 26;
const TURN_MS = 200; // local: how long a section's chevron takes to turn.
const SECTION_HEAD = 30; // local: a section header's height, for the fold animation.
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const icon = (name, size, color) => svg(`mods/git/icons/${name}.svg`).size(size).flex_none().text_color(color);
const mono = () => settings().font_family ?? "JetBrains Mono";
const baseName = (path) => path.split("/").pop();
const stop = (_e, cx) => cx.stop_propagation();
const NOT_A_REPO = "Not a git repository";
// The graph: lanes LANE wide after PAD, at most MAX_LANES shown (wider histories clip on the right).
// `herdr`'s window() shadows the global window, whose paint_path draws the lines.
const LANE = 12, PAD = 4, MAX_LANES = 8, UNCOMMITTED = "*";
const laneColors = (t) => [t.ansi4, t.ansi2, t.ansi5, t.ansi3, t.ansi6, t.ansi1, t.ansi12, t.ansi10, t.ansi13, t.ansi11, t.ansi14, t.ansi9].filter(Boolean);
const paintPath = (path, color) => globalThis.window.paint_path(path, color);

// Where the panel looks: the shown tab's terminal. When a mod pane (the diff) has the focus, the
// tab's last focused terminal, else its first, so the panel never shows another tab's repo.
// `lastTerm` maps tab id to the pane id of its last focused terminal.
function where(lastTerm) {
  const space = spaces().find((s) => s.active), f = focused();
  // A layout terminal block (or a window's terminal) has the keyboard: no pane, its own folder.
  if (f && f.pane === null && f.terminal) {
    return { cwd: f.cwd || space?.folder || null, on: f.terminal.includes("/") ? f.terminal.split("/")[0] : null };
  }
  const mine = f?.tab ? panes().filter((p) => p.tab === f.tab) : [];
  let pane = mine.find((p) => p.pane === f?.pane);
  if (pane?.terminal) lastTerm[f.tab] = pane.pane;
  else pane = mine.find((p) => p.terminal && p.pane === lastTerm[f?.tab]) ?? mine.find((p) => p.terminal && p.focused) ?? mine.find((p) => p.terminal);
  return { cwd: pane?.cwd || space?.folder || null, on: space?.machine ?? null };
}

// Whether a block showing this mod is on screen (not a hidden column, not the other child of a stack).
function shownIn(node) {
  if (!node || node.hidden) return false;
  if (node.type === "block") return node.content?.mod === "git";
  const kids = node.children ?? [];
  if (node.type === "stack") return shownIn(kids.find((c) => c.id === node.active) ?? kids[0]);
  return kids.some(shownIn);
}

// The node to hide when the panel closes: the layout's "panel" column around this block
// (what the tab bar's Changes button toggles), else the block itself.
function closeTarget(node, path = []) {
  if (!node) return null;
  if (node.type === "block" && node.content?.mod === "git" && shownIn(node)) return ([...path, node].reverse().find((n) => n.id === "panel") ?? node).id;
  for (const c of node.children ?? []) { const id = closeTarget(c, [...path, node]); if (id) return id; }
  return null;
}

const empty = () => ({ head: {}, files: [], branches: [], commits: [], stash: [], pullRequests: [], unpushed: new Set(), remotes: [], state: null, ...emptyGraph() });
const emptyGraph = () => ({ graph: [], graphUnpushed: new Set(), graphLanes: 1, graphError: null });
const itemKey = { files: (f) => f.path, branches: (b) => b.name, commits: (c) => c.hash, stash: (s) => s.ref, pullRequests: (pr) => pr.url, graph: (c) => c.hash };
const noCursor = () => ({ files: 0, branches: 0, commits: 0, stash: 0, pullRequests: 0, graph: 0 });

export default class GitPanel extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.commitHandle = cx.focus_handle(); // The Commit button: Tab from the message lands here.
    let saved = null;
    try { saved = localStorage.getItem("section"); } catch {}
    this.section = SECTIONS.some((s) => s.id === saved) ? saved : "files";
    try { this.graphAll = localStorage.getItem("graphAll") === "1"; } catch { this.graphAll = false; }
    this.cursor = noCursor();
    this.picked = {};
    this.scroll = Object.fromEntries(SECTIONS.map((s) => [s.id, ScrollHandle.new()]));
    this.data = empty();
    this.repo = null; this.where = null; this.lastLoad = 0; this.lastTerm = {};
    this.touchSeen = shared(TOUCH) ?? 0;
    // A copy started by git-open showing the panel must still answer its request.
    const asked = shared(FOCUS) ?? 0;
    this.focusSeen = Date.now() - asked < 3000 ? 0 : asked;
    // Tab is the window's focus-traversal key: its binding is dispatched before on_key_down
    // listeners run, so the panel never hears it. Bindings scoped to the panel's key context are
    // deeper than the window's and win; their actions go through key() like any other key.
    // The app's pane.go keys (cmd-shift-e, cmd-alt-left…) are bound here too: a focusable mod leaves
    // with its own run("pane.go") (herdr.d.ts, nextCommand). These only reach the panel when herdr
    // counts it as holding the keyboard, which is when a pane.go moved onto it. After a click or
    // cmd-shift-g herdr still counts the terminal, takes the key itself and goes left from there.
    this.goKeys = keys().filter((b) => b.section === "global" && /^pane\.go:(left|right|up|down)$/.test(b.action));
    cx.bind_keys([
      { keystroke: "tab", action: "git.next-section", context: "GitPanel" },
      { keystroke: "shift-tab", action: "git.prev-section", context: "GitPanel" },
      ...this.goKeys.map((b) => ({ keystroke: b.keys, action: `git.${b.action}`, context: "GitPanel" })),
    ]);

    this.message = "";
    this.commitInput = InputState.new({ placeholder: "Commit message  (c)" });
    this.commitInput.on("change", (_e, cx) => {
      const had = Boolean(this.message.trim());
      this.message = this.commitInput.value();
      if (had !== Boolean(this.message.trim())) cx.notify();
    });
    this.commitInput.on("submit", (_e, cx) => this.commit(cx));
    this.promptInputs = Object.fromEntries(Object.entries(PROMPTS).map(([kind, placeholder]) => [kind, InputState.new({ placeholder })]));
    this.promptInput = this.promptInputs.branch; // The shown prompt's state (askText).
    for (const input of Object.values(this.promptInputs)) input.on("submit", (_e, cx) => this.submitPrompt(cx));
    for (const input of [this.commitInput, ...Object.values(this.promptInputs)]) {
      input.on("focus", (_e, cx) => { this.typing = input; cx.notify(); });
      input.on("blur", (_e, cx) => { if (this.typing === input) this.typing = null; cx.notify(); });
    }

    this.acx = cx; // Kept for takeKeyboard's timers, which actions without a cx start.
    // A check exits right after init: a poll or command loop started here would never settle.
    if (checking()) return;
    cx.timer.every(400, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        else if (c === "refresh") this.refresh(cx, true);
        // "git.key:<key>" presses a panel key, so keys.json (or a script) can drive it: "git.key:P" pushes.
        else if (c.startsWith("key:")) this.key(c.slice(4), cx);
        cx.notify();
      }
    });
  }

  close() { this.watch?.cancel(); }

  // ---------- Finding the repo and keeping it fresh ----------

  locate(cx) {
    const w = where(this.lastTerm), key = JSON.stringify([w.on, w.cwd]);
    if (key === this.where?.key) return;
    const visit = this.where = { ...w, key };
    if (!w.cwd) { this.setRepo(null, cx); this.error = "No folder"; return; }
    cx.spawn(async (cx) => {
      const r = await exec("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir"], { cwd: w.cwd, on: w.on }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (this.where !== visit) return;
      if (r.code !== 0) { this.setRepo(null, cx); this.error = NOT_A_REPO; cx.notify(); return; }
      const [root, gitDir] = r.stdout.trim().split("\n"), repoKey = JSON.stringify([w.on, root]);
      if (this.repo?.key !== repoKey) this.setRepo({ root, gitDir, on: w.on, key: repoKey, name: baseName(root) }, cx);
      cx.notify();
    });
  }

  setRepo(repo, cx) {
    this.watch?.cancel(); this.watch = null;
    this.repo = repo; this.data = empty(); this.error = null; this.loaded = false;
    this.pullRequestError = null; this.pullRequestsAt = 0;
    this.logRef = null; this.confirm = null; this.prompt = null; this.notice = null; this.help = false;
    this.cursor = noCursor(); this.picked = {}; this.graphWant = null;
    this.message = ""; this.commitInput.set_value("");
    if (repo) { this.refresh(cx); this.startWatch(repo, cx); }
  }

  startWatch(repo, cx) {
    if (repo.on || checking()) return; // Another machine: polled instead.
    cx.spawn(async (cx) => {
      try {
        while (this.repo === repo) {
          this.watch = watchFolder(repo.root);
          const paths = await this.watch;
          if (this.repo !== repo) return;
          if (paths.some((p) => !/\/node_modules\/|\/\.git\/objects\/|\.lock$/.test(p))) this.dirty = true;
        }
      } catch { /* Too many folders to watch: the poll still runs. */ }
    });
  }

  // Whether the panel (or its message box or Commit button) has the keyboard.
  hasKeyboard() { return this.handle.is_focused() || this.commitHandle.is_focused() || Boolean(this.typing); }

  // Gives the panel the keyboard once `ready()` holds. Always from a timer: focus() in a task
  // started by render never lands. herdr moves the keyboard itself when it applies a focus change
  // a moment after the command (git-open's popup closing, the pane a pane.split made), so this
  // waits for `ready()`, then keeps checking for 300ms and takes the keyboard back if that late
  // move took it. Gives up after 1.5s, or as soon as `stop()` says the keyboard belongs elsewhere.
  takeKeyboard(ready = () => true, stop = () => false) {
    this.keyboardTry?.cancel();
    const started = Date.now();
    let got = 0;
    const attempt = (cx) => {
      if (stop()) return;
      if (got) {
        if (!this.hasKeyboard()) { this.handle.focus(); cx.notify(); }
        if (Date.now() - got > 300) return;
      } else if (ready()) { got = Date.now(); this.handle.focus(); cx.notify(); }
      else if (Date.now() - started > 1500) return;
      this.keyboardTry = cx.timer.after(25, attempt);
    };
    this.keyboardTry = this.acx.timer.after(0, attempt);
  }

  tick(cx) {
    // Herdr doesn't tell a mod when the keyboard leaves it (pane.go, a key), so catch up here.
    let changed = this.drawnFocused !== undefined && this.drawnFocused !== this.hasKeyboard();
    if (this.notice && this.notice.kind !== "error" && Date.now() - this.notice.at > 5000) { this.notice = null; changed = true; }
    const w = window(), active = w?.active !== false && w?.visible !== false, shown = shownIn(layout());
    const returned = (active && this.wasActive === false) || (shown && this.wasShown === false);
    this.wasActive = active; this.wasShown = shown;
    if (this.repo && !this.busy && !this.loading && shown && active) {
      const since = Date.now() - this.lastLoad;
      if (returned || (this.dirty && since > 600) || since > (this.repo.on ? 5000 : 10000)) { this.refresh(cx); return; }
    }
    if (changed) cx.notify();
  }

  // Rereads git. Pull requests are listed again only when `pullRequests` asks (R, the palette's
  // refresh) or PULL_REQUEST_EVERY has passed, so a folder that keeps changing (a build) doesn't
  // call gh or glab on every reread.
  refresh(cx, pullRequests = false) {
    const repo = this.repo;
    // No repository: look for one again (after a `git init`). Only on R, the button or
    // git.refresh; nothing polls for one.
    if (!repo) { this.where = null; this.locate(cx); return; }
    if (this.loading) { this.again = true; this.againPullRequests ||= pullRequests; return; }
    this.loading = true; this.dirty = false; this.again = false; this.lastLoad = Date.now();
    const listPullRequests = pullRequests || this.againPullRequests || Date.now() - this.pullRequestsAt >= PULL_REQUEST_EVERY[repo.on ? "remote" : "local"];
    this.againPullRequests = false;
    if (listPullRequests) this.pullRequestsAt = Date.now();
    const lastPullRequests = { items: this.data.pullRequests, error: this.pullRequestError };
    const ref = this.logRef ?? "HEAD";
    cx.spawn(async (cx) => {
      try {
        const q = (args) => G.read(repo, args);
        // Which host the remote is on decides how pull requests are listed and what links say.
        const statusP = q(["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all"]);
        const forgeP = Promise.all([statusP, q(["config", "--get-regexp", "^(remote\\..+\\.url|branch\\..+\\.remote)$"])])
          .then(([s, c]) => G.remoteForge(G.parseStatus(s.stdout).head.name, c.stdout), () => null);
        const [status, unstaged, staged, branches, log, unpushed, stash, remotes, state, forge, pullRequests] = await Promise.all([
          statusP,
          q(["diff", "--numstat", "-z", "--no-renames"]),
          q(["diff", "--cached", "--numstat", "-z", "--no-renames"]),
          q(["for-each-ref", "--sort=-committerdate", `--format=${G.BRANCH_FORMAT}`, "refs/heads"]),
          q(["log", "-n", "300", "--no-show-signature", `--format=${G.LOG_FORMAT}`, ref, "--"]),
          q(["rev-list", "-n", "300", ref, "--not", "--remotes"]),
          q(["stash", "list", `--format=${G.STASH_FORMAT}`]),
          q(["remote"]),
          this.repoState(repo),
          forgeP,
          listPullRequests ? forgeP.then((f) => this.pullRequestList(repo, f)) : lastPullRequests,
        ]);
        if (this.repo !== repo) return;
        if (status.code !== 0) throw new Error(G.tidy(status.stderr) || "git status failed");
        const { head, files } = G.parseStatus(status.stdout);
        const stats = G.addNumstat(staged.stdout, G.addNumstat(unstaged.stdout, {}));
        for (const f of files) Object.assign(f, stats[f.path] ?? {});
        const remoteNames = remotes.stdout.split("\n").filter(Boolean);
        this.data = {
          head, files, state,
          branches: G.parseBranches(branches.stdout),
          commits: log.code === 0 ? G.parseLog(log.stdout) : [],
          unpushed: new Set(remoteNames.length && unpushed.code === 0 ? unpushed.stdout.split("\n").filter(Boolean) : []),
          stash: stash.code === 0 ? G.parseStash(stash.stdout) : [],
          pullRequests: pullRequests.items,
          remotes: remoteNames,
          forge,
          // The graph loads on its own (loadGraph, below), so moving through branches doesn't reload the rest.
          graph: this.data.graph, graphUnpushed: this.data.graphUnpushed, graphLanes: this.data.graphLanes, graphError: this.data.graphError,
        };
        this.pullRequestError = pullRequests.error;
        this.error = null; this.loaded = true;
        for (const s of SECTIONS) this.keepCursor(s.id);
        this.loadGraph(cx);
      } catch (e) {
        // Look for the repository again on the next render: if `.git` was deleted, locate clears
        // the stale lists and says "Not a git repository" (or finds the repository around it).
        if (this.repo === repo) { this.error = G.tidy(e?.message ?? e); this.where = null; }
      } finally {
        this.loading = false;
        if (this.again && this.repo === repo) this.refresh(cx);
        cx.notify();
      }
    });
  }

  // Open pull requests from the remote's host: GitHub through gh, GitLab through glab. Other hosts
  // (Bitbucket, Azure DevOps, Gitea, ...) have no CLI the panel speaks yet; the list says so.
  async pullRequestList(repo, f) {
    const opts = { cwd: repo.root, on: repo.on, timeout: 20000 };
    const cli = async (cmd, args, missing) => {
      let r;
      try { r = await exec(cmd, args, opts); } catch (e) { throw new Error(missing); }
      if (r.code === 127) throw new Error(missing);
      if (r.code !== 0) throw new Error(G.tidy(r.stderr || r.stdout) || `${cmd} failed`);
      return JSON.parse(r.stdout || "[]");
    };
    if (!f) return { items: [], error: "No remote on a Git host, so no pull requests to list" };
    const term = `${f.term.toLowerCase()}s`;
    try {
      if (f.kind === "gitlab") {
        const list = await cli("glab", ["mr", "list", "--output", "json", "--per-page", "100"], "Install the GitLab CLI (glab) to list merge requests");
        return { items: list.map((m) => ({
          number: m.iid, ref: `!${m.iid}`, title: m.title, url: m.web_url, body: m.description ?? "",
          headRefName: m.source_branch, baseRefName: m.target_branch, author: m.author?.username ?? m.author?.name,
          isDraft: Boolean(m.draft ?? m.work_in_progress), updatedAt: m.updated_at,
        })), error: null };
      }
      // An unknown host may be GitHub Enterprise under its own name: let gh decide.
      if (f.kind === "github" || f.kind === "other") {
        const list = await cli("gh", ["pr", "list", "--state", "open", "--limit", "100", "--json", "number,title,headRefName,baseRefName,author,url,isDraft,updatedAt,body"], "Install the GitHub CLI (gh) to list pull requests");
        return { items: list.map((pr) => ({ ...pr, ref: `#${pr.number}` })), error: null };
      }
      return { items: [], error: `Listing ${term} on ${f.name} isn't supported (GitHub and GitLab are)` };
    } catch (e) {
      if (f.kind === "other") return { items: [], error: `Listing ${term} works on GitHub and GitLab; ${f.name} isn't one` };
      return { items: [], error: G.tidy(e?.message ?? e) || `Couldn't load ${term}` };
    }
  }

  // ---------- The graph ----------

  // The branch the graph follows: the one under the Branches cursor once you've moved it there,
  // else the checked-out one. null when it shows every branch ("a" toggles).
  graphRef() {
    if (this.graphAll) return null;
    const { branches, head } = this.data, picked = this.picked.branches;
    return (picked && branches.some((b) => b.name === picked) ? picked : head.name) ?? "HEAD";
  }

  // Whether the graph's history holds HEAD, so the uncommitted changes sit on top of it.
  graphHasHead() {
    const ref = this.graphRef();
    return ref === null || ref === "HEAD" || ref === this.data.head.name;
  }

  graphScopeLabel() {
    const ref = this.graphRef();
    return ref === null ? "all branches" : ref === "HEAD" ? (this.data.head.oid?.slice(0, 7) ?? "HEAD") : ref;
  }

  // Reads the graph's history. A newer call drops an older one's result (moving through branches).
  loadGraph(cx) {
    const repo = this.repo;
    if (!repo) return;
    const ref = this.graphRef(), scope = graphScope(ref), seq = this.graphSeq = (this.graphSeq ?? 0) + 1;
    this.graphWant = JSON.stringify([ref, this.graphAll]);
    cx.spawn(async (cx) => {
      const fail = (e) => ({ code: 1, stdout: "", stderr: String(e?.message ?? e) });
      const [log, unpushed] = await Promise.all([
        G.read(repo, ["log", "-n", "300", "--date-order", "--decorate=full", "--no-show-signature", `--format=${GRAPH_FORMAT}`, ...scope, "--"]).catch(fail),
        G.read(repo, ["rev-list", "-n", "300", ...scope, "--not", "--remotes"]).catch(fail),
      ]);
      if (this.repo !== repo || seq !== this.graphSeq) return;
      let commits = log.code === 0 ? parseGraphLog(log.stdout) : [];
      // The working tree's changes as the newest row, joined to HEAD by a dashed line.
      const changes = this.data.files.length, headOid = this.data.head.oid;
      if (changes && this.graphHasHead() && commits.some((c) => c.hash === headOid)) {
        commits = [{ hash: UNCOMMITTED, abbrev: "", parents: [headOid], labels: [], uncommitted: true, dashed: true,
          subject: `Uncommitted changes (${changes})`, author: "", date: "" }, ...commits];
      }
      const { rows, width } = layoutLanes(commits);
      const remotes = this.data.remotes.length > 0;
      Object.assign(this.data, {
        graph: commits.map((c, i) => ({ ...c, ...rows[i] })),
        graphLanes: Math.min(width, MAX_LANES),
        graphUnpushed: new Set(remotes && unpushed.code === 0 ? unpushed.stdout.split("\n").filter(Boolean) : []),
        graphError: log.code === 0 ? null : G.tidy(log.stderr) || "git log failed",
      });
      this.keepCursor("graph");
      cx.notify();
    });
  }

  // Reloads the graph when what it follows changed (the Branches cursor moved, "a" toggled).
  syncGraph(cx) {
    if (JSON.stringify([this.graphRef(), this.graphAll]) === this.graphWant) return;
    this.cursor.graph = 0; this.picked.graph = undefined;
    this.loadGraph(cx);
  }

  toggleGraphAll(cx) {
    this.graphAll = !this.graphAll;
    try { localStorage.setItem("graphAll", this.graphAll ? "1" : "0"); } catch {}
    this.syncGraph(cx);
    cx.notify();
  }

  async repoState(repo) {
    const has = (p) => readTextFile(`${repo.gitDir}/${p}`, { on: repo.on }).then((t) => t !== null, () => false);
    const [merge, rebaseM, rebaseA, pick, revert] = await Promise.all(["MERGE_HEAD", "rebase-merge/head-name", "rebase-apply/head-name", "CHERRY_PICK_HEAD", "REVERT_HEAD"].map(has));
    return rebaseM || rebaseA ? "rebase" : merge ? "merge" : pick ? "cherry-pick" : revert ? "revert" : null;
  }

  // ---------- Selection ----------

  items(section = this.section) { return this.data[section] ?? []; }
  current(section = this.section) { return this.items(section)[this.cursor[section]] ?? null; }

  keepCursor(section) {
    const list = this.items(section), key = this.picked[section];
    const found = key === undefined ? -1 : list.findIndex((it) => itemKey[section](it) === key);
    this.cursor[section] = found >= 0 ? found : Math.max(0, Math.min(list.length - 1, this.cursor[section]));
  }

  // local: `folded` closes the open section (its header clicked, or its number pressed, again);
  // going to any section opens it again.
  goSection(id, cx) {
    if (this.section === id && !this.folded) return;
    this.section = id; this.help = false; this.folded = false;
    try { localStorage.setItem("section", id); } catch {}
    this.scroll[id].scroll_to_item(this.cursor[id]);
    cx.notify();
  }

  cycle(by, cx) {
    const i = SECTIONS.findIndex((s) => s.id === this.section);
    this.goSection(SECTIONS[(i + by + SECTIONS.length) % SECTIONS.length].id, cx);
  }

  select(section, i, cx, open = false) {
    const list = this.items(section);
    if (!list.length) return;
    i = Math.max(0, Math.min(list.length - 1, i));
    this.cursor[section] = i; this.picked[section] = itemKey[section](list[i]);
    this.scroll[section].scroll_to_item(i);
    this.showDiff(this.target(section, list[i]), open);
    if (section === "branches") this.syncGraph(cx);
    cx.notify();
  }

  move(by, cx) { this.select(this.section, this.cursor[this.section] + by, cx); }

  // ---------- The diff pane ----------

  target(section, item) {
    if (!item || !this.repo) return null;
    const base = { root: this.repo.root, on: this.repo.on };
    if (section === "files") return { ...base, kind: "file", path: item.path, title: item.path };
    // `link` is the button the pane shows: "Open on GitLab", named for the remote's host.
    const f = this.data.forge;
    if (section === "commits" || section === "graph") {
      if (item.uncommitted) return null; // Its files are the Files section's.
      const pushed = !(section === "graph" ? this.data.graphUnpushed : this.data.unpushed).has(item.hash);
      const link = f && { label: pushed ? `Open on ${f.name}` : `Not on ${f.name} yet`, url: pushed ? `${f.web}${f.commit}${item.hash}` : null };
      return { ...base, kind: "commit", rev: item.hash, title: item.subject, link };
    }
    if (section === "stash") return { ...base, kind: "stash", rev: item.ref, title: item.subject };
    // The pane reads the branch's upstream, base and diff itself, so they stay fresh while it's open.
    if (section === "branches") {
      const pr = this.data.pullRequests.find((p) => p.headRefName === item.name);
      const pullRequest = pr && { ref: pr.ref, title: pr.title, url: pr.url, baseRefName: pr.baseRefName, isDraft: pr.isDraft };
      const link = pr && { label: `Open ${pr.ref} on ${f?.name ?? G.hostInfo(null).name}`, url: pr.url ?? null };
      return { ...base, kind: "branch", rev: item.name, title: item.name, current: item.current, pullRequest, term: f?.term ?? "Pull Request", link };
    }
    if (section === "pullRequests") {
      let host = null;
      try { host = new URL(item.url).hostname; } catch {}
      const name = f?.name ?? G.hostInfo(host).name, term = f?.term ?? "Pull Request";
      return { ...base, kind: "pullRequest", ...item, title: item.title, term, link: { label: `Open on ${name}`, url: item.url ?? null } };
    }
    return null;
  }

  // Shows the target in this tab's diff pane. Only `open` makes a pane; moving the cursor updates one.
  showDiff(target, open) {
    const tab = focused()?.tab;
    if (!tab || !target) return;
    const pane = panes().find((p) => p.tab === tab && p.mod === "git-diff");
    if (!pane && !open) return;
    const live = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
    const all = Object.fromEntries(Object.entries(shared(DIFF) ?? {}).filter(([id]) => live.has(id)));
    const old = all[tab];
    const detailsChanged = ["title", "number", "body", "headRefName", "baseRefName", "updatedAt", "isDraft", "author", "link", "term", "current", "pullRequest"]
      .some((field) => JSON.stringify(old?.[field]) !== JSON.stringify(target[field]));
    if (!old || old.kind !== target.kind || old.root !== target.root || old.on !== target.on || old.path !== target.path || old.rev !== target.rev || old.url !== target.url || detailsChanged) {
      all[tab] = { ...target, seq: Date.now() };
      setShared(DIFF, all);
    }
    // The diff pane names itself for what it shows (nameSelf in git-diff).
    if (pane) return;
    const f = focused(), mine = panes().filter((p) => p.tab === tab);
    const anchor = mine.find((p) => p.pane === f?.pane) ?? mine.find((p) => p.focused) ?? mine[0];
    if (!anchor) return;
    run("pane.split", { direction: "right", pane: anchor.pane, mod: "git-diff", props: { tab } });
    // Keep the keyboard here, so j/k walks the diff, as when the pane already exists. herdr focuses
    // the new pane a moment after the split, which takes the keyboard from the panel and gives it to
    // nobody, so once the pane is listed, focus the terminal again (where herdr's focus was) and take
    // the keyboard once herdr reports that. A file click hands it to the diff instead (focusDiff,
    // right after this): its DIFF_FOCUS stops this.
    const since = Date.now();
    let refocused = false;
    this.takeKeyboard(() => {
      const here = panes().filter((p) => p.tab === tab);
      if (!here.some((p) => p.mod === "git-diff")) return false;
      if (!refocused) { refocused = true; run("pane.focus", { pane: anchor.pane }); return false; }
      return Boolean(here.find((p) => p.pane === anchor.pane)?.focused);
    }, () => { const d = shared(DIFF_FOCUS); return Boolean(d && d.tab === tab && d.at >= since); });
  }

  // Hands the keyboard to this tab's diff pane, so its keys (a: stage file) answer, not the panel's.
  // The pane does the handoff (takeKeyboard in git-diff): it focuses its own pane in herdr and
  // takes the keyboard once herdr reports that done. "git-diff.focus:<tab>" asks an open pane;
  // a pane just split isn't listening yet, so DIFF_FOCUS names the tab for its init.
  focusDiff() {
    const tab = focused()?.tab, pane = panes().find((p) => p.tab === tab && p.mod === "git-diff");
    if (!tab) return;
    setShared(DIFF_FOCUS, { tab, at: Date.now() });
    if (pane) run(`git-diff.focus:${tab}`);
  }

  // ---------- Doing things ----------

  say(text, kind = "ok") { this.notice = { text, kind, at: Date.now() }; }

  touch() { this.touchSeen = Date.now(); setShared(TOUCH, this.touchSeen); }

  act(label, fn, cx) {
    if (this.busy || !this.repo) return;
    const repo = this.repo;
    this.busy = label; this.notice = null; this.confirm = null;
    cx.spawn(async (cx) => {
      try {
        const text = await fn(repo);
        if (this.repo === repo && text !== false) this.say(text || `${label}: done`);
      } catch (e) {
        if (this.repo === repo) {
          this.say(G.tidy(e?.message ?? e), "error");
          if (typeof e?.followUp === "function") e.followUp();
        }
      } finally {
        this.busy = null; this.touch(); this.refresh(cx); cx.notify();
      }
    });
    cx.notify();
  }

  // A choice bar in the card: enter (or the first choice's key) confirms, esc cancels.
  ask(text, choices) { this.confirm = { text, choices }; this.prompt = null; }
  choose(c, cx) { this.confirm = null; this.act(c.busy ?? c.label, c.fn, cx); }

  // `kind` picks the prompt's input, and with it the placeholder (PROMPTS).
  askText(label, kind, fn, cx) {
    this.confirm = null;
    this.prompt = { label, fn };
    this.promptInput = this.promptInputs[kind];
    this.promptInput.set_value("");
    this.promptInput.focus();
    cx.notify();
  }

  submitPrompt(cx) {
    const p = this.prompt, value = this.promptInput.value().trim();
    if (!p) return;
    if (!value && !p.optional) return;
    this.prompt = null; this.promptInput.blur(); this.handle.focus();
    this.act(p.label, (repo) => p.fn(repo, value), cx);
  }

  stopTyping(cx) {
    this.prompt = null;
    this.typing?.blur(); this.typing = null;
    this.handle.focus();
    cx.notify();
  }

  async unstage(repo, paths) {
    if (this.data.head.oid) await G.write(repo, ["restore", "--staged", "--", ...paths]);
    else await G.write(repo, ["rm", "--cached", "-r", "-q", "--", ...paths]);
  }

  toggleFile(f, cx) {
    if (!f) return;
    this.act(f.unstaged ? "Stage" : "Unstage", async (repo) => {
      if (f.unstaged) { await G.write(repo, ["add", "--", f.path]); return `Staged ${baseName(f.path)}`; }
      await this.unstage(repo, [f.path]); return `Unstaged ${baseName(f.path)}`;
    }, cx);
  }

  toggleAll(cx) {
    const files = this.data.files;
    if (!files.length) return;
    if (files.some((f) => f.unstaged)) this.act("Stage all", async (repo) => { await G.write(repo, ["add", "-A"]); return "Staged all changes"; }, cx);
    else this.act("Unstage all", async (repo) => {
      if (this.data.head.oid) await G.write(repo, ["reset", "-q"]); else await G.write(repo, ["rm", "--cached", "-r", "-q", "."]);
      return "Unstaged all changes";
    }, cx);
  }

  discard(f) {
    if (!f) return;
    this.ask(`Discard all changes to ${baseName(f.path)}?`, [{ key: "y", label: "Discard", danger: true, fn: async (repo) => {
      if (f.untracked) await G.write(repo, ["clean", "-f", "-q", "--", f.path]);
      else if (f.x === "A") { await G.write(repo, ["rm", "--cached", "-f", "-q", "--", f.path]); await G.write(repo, ["clean", "-f", "-q", "--", f.path]).catch(() => {}); }
      else await G.write(repo, ["restore", "--source=HEAD", "--staged", "--worktree", "--", f.path]);
      return `Discarded ${baseName(f.path)}`;
    } }]);
  }

  commit(cx) {
    const message = this.commitInput.value().trim(), { files, state } = this.data;
    if (!message) { this.commitInput.focus(); return; }
    if (!files.length && state !== "merge") { this.say("Nothing to commit", "error"); cx.notify(); return; }
    const staged = files.some((f) => f.staged);
    this.act("Committing", async (repo) => {
      if (!staged && files.length) await G.write(repo, ["add", "-A"]);
      await G.write(repo, ["commit", "-m", message], 300000);
      this.message = ""; this.commitInput.set_value("");
      return `Committed “${message.split("\n")[0]}”`;
    }, cx);
    this.commitInput.blur(); this.handle.focus();
  }

  amend() {
    const head = this.data.commits[0];
    if (!head || this.logRef) return;
    this.ask(`Amend “${head.subject}” with the staged changes?`, [{ key: "y", label: "Amend", busy: "Amending", fn: async (repo) => {
      await G.write(repo, ["commit", "--amend", "--no-edit"], 300000); return "Amended the last commit";
    } }]);
  }

  fetch(cx) { this.act("Fetching", async (repo) => { await G.write(repo, ["fetch", "--all", "--prune"], 180000); return "Fetched"; }, cx); }
  pull(cx) {
    const { head, remotes } = this.data;
    if (!head.name) { this.say("Not on a branch: nothing to pull", "error"); cx.notify(); return; }
    const remote = remotes.includes("origin") ? "origin" : remotes[0];
    if (!head.upstream && !remote) { this.say("No remote to pull from", "error"); cx.notify(); return; }
    this.act("Pulling", async (repo) => {
      // Without an upstream, pull the same-named branch from the remote and start tracking it.
      const args = head.upstream ? ["pull"] : ["pull", remote, head.name];
      let out;
      try { out = await G.write(repo, args, 180000); }
      catch (e) {
        if (!head.upstream && /couldn't find remote ref/i.test(e.message)) throw new Error(`${remote}/${head.name} doesn't exist yet: push first`);
        throw e;
      }
      if (!head.upstream) await G.write(repo, ["branch", "--set-upstream-to", `${remote}/${head.name}`]);
      return /up to date/i.test(out) ? `${head.name} is already up to date` : `Pulled ${head.name}`;
    }, cx);
  }

  push(cx) {
    const { head, remotes } = this.data;
    if (!head.name) { this.say("Not on a branch: nothing to push", "error"); cx.notify(); return; }
    const remote = remotes.includes("origin") ? "origin" : remotes[0];
    if (!head.upstream && !remote) { this.say("No remote to push to", "error"); cx.notify(); return; }
    this.act("Pushing", async (repo) => {
      try {
        if (head.upstream) await G.write(repo, ["push"], 180000);
        else await G.write(repo, ["push", "-u", remote, "HEAD"], 180000);
        return head.upstream ? `Pushed ${head.name}` : `Pushed and tracking ${remote}/${head.name}`;
      } catch (e) {
        // "[rejected]" is the remote being ahead; "[remote rejected]" (a hook said no) isn't.
        if (/\[rejected\]|non-fast-forward|fetch first/i.test(e.message)) e.followUp = () => this.rejected(head, remote);
        throw e;
      }
    }, cx);
  }

  // After a rejected push the remote has commits this branch doesn't, so rebasing onto them comes
  // first. A force push needs a fetch: a lease on stale remote-tracking info fails ("stale info").
  // A lease on info just fetched protects nothing by itself, so this says what the push would drop
  // and asks again, with the lease pinned to the commit that fetch saw.
  rejected(head, fallbackRemote) {
    const push = (remote, ref, extra = []) => ["push", ...extra, ...(head.upstream ? [] : ["-u"]), remote, `HEAD:${ref}`];
    this.ask("Push was rejected: the remote has commits this branch doesn't.", [
      { key: "r", label: "Pull --rebase", busy: "Rebasing", fn: async (repo) => {
        const { remote, ref } = await this.pushTarget(repo, head.name, fallbackRemote);
        await G.write(repo, ["pull", "--rebase", "--autostash", remote, ref], 180000);
        return `Rebased ${head.name} onto ${remote}/${ref.replace(/^refs\/heads\//, "")}. Press P to push.`;
      } },
      { key: "F", label: "Fetch, then force push", danger: true, busy: "Fetching", fn: async (repo) => {
        const { remote, ref } = await this.pushTarget(repo, head.name, fallbackRemote);
        const name = ref.replace(/^refs\/heads\//, "");
        await G.write(repo, ["fetch", remote], 180000);
        const oid = (await G.read(repo, ["rev-parse", "--verify", "-q", `refs/remotes/${remote}/${name}`])).stdout.trim();
        const lost = oid ? Number((await G.read(repo, ["rev-list", "--count", `HEAD..${oid}`])).stdout.trim()) || 0 : 0;
        if (!lost) { await G.write(repo, push(remote, ref), 180000); return `Pushed ${head.name}`; }
        this.ask(`Force push drops ${lost} commit${lost > 1 ? "s" : ""} on ${remote}/${name} that ${lost > 1 ? "aren't" : "isn't"} here.`, [
          { key: "y", label: "Force push", danger: true, busy: "Force pushing", fn: async (repo) => {
            try { await G.write(repo, push(remote, ref, [`--force-with-lease=${ref}:${oid}`]), 180000); }
            catch (e) {
              if (/stale info/.test(e.message)) throw new Error(`${remote}/${name} changed again after the fetch, so nothing was pushed. Press P to start over.`);
              throw e;
            }
            return `Force pushed ${head.name}`;
          } },
        ]);
        return false;
      } },
    ]);
  }

  // Where this branch pushes: its upstream's remote and branch, else the same name on `fallback`.
  async pushTarget(repo, branch, fallback) {
    const r = await G.read(repo, ["for-each-ref", "--format=%(upstream:remotename)%09%(upstream:remoteref)", `refs/heads/${branch}`]);
    const [remote, ref] = r.stdout.trim().split("\t");
    return remote && ref ? { remote, ref } : { remote: fallback, ref: `refs/heads/${branch}` };
  }

  // local: no lazygit() here; the L key and the Lazygit button are removed.

  checkout(b, cx) {
    if (!b || b.current) return;
    this.act("Checking out", async (repo) => { await G.write(repo, ["switch", b.name]); return `On ${b.name}`; }, cx);
  }

  newBranch(cx) {
    const base = this.section === "branches" ? this.current("branches")?.name : this.data.head.name;
    this.askText(`New branch${base ? ` from ${base}` : ""}`, "branch", async (repo, name) => {
      await G.write(repo, ["switch", "-c", name, ...(base ? [base] : [])]); return `Created and switched to ${name}`;
    }, cx);
  }

  deleteBranch(b, force) {
    if (!b) return;
    if (b.current) { this.say("Can't delete the branch you're on", "error"); return; }
    this.ask(`${force ? "Force delete" : "Delete"} branch ${b.name}?`, [{ key: "y", label: force ? "Force delete" : "Delete", danger: true, busy: "Deleting", fn: async (repo) => {
      try { await G.write(repo, ["branch", force ? "-D" : "-d", b.name]); }
      catch (e) { if (/not fully merged/.test(e.message)) e.message = `${b.name} isn't fully merged. Press D to force delete.`; throw e; }
      return `Deleted ${b.name}`;
    } }]);
  }

  mergeBranch(b) {
    if (!b || b.current) return;
    this.ask(`Merge ${b.name} into ${this.data.head.name ?? "HEAD"}?`, [{ key: "y", label: "Merge", busy: "Merging", fn: async (repo) => {
      await G.write(repo, ["merge", "--no-edit", b.name], 120000); return `Merged ${b.name}`;
    } }]);
  }

  rebaseBranch(b) {
    if (!b || b.current) return;
    this.ask(`Rebase ${this.data.head.name ?? "HEAD"} onto ${b.name}?`, [{ key: "y", label: "Rebase", busy: "Rebasing", fn: async (repo) => {
      await G.write(repo, ["rebase", b.name], 120000); return `Rebased onto ${b.name}`;
    } }]);
  }

  setLogRef(ref, cx) {
    this.logRef = ref && ref !== this.data.head.name ? ref : null;
    this.cursor.commits = 0; this.picked.commits = undefined;
    this.goSection("commits", cx);
    this.refresh(cx);
  }

  copyHash(c, cx) {
    if (!c) return;
    const script = 'if command -v pbcopy >/dev/null; then printf %s "$1" | pbcopy; elif command -v wl-copy >/dev/null; then printf %s "$1" | wl-copy; else printf %s "$1" | xclip -selection clipboard; fi';
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", script, "sh", c.hash]).catch(() => ({ code: 1 }));
      this.say(r.code === 0 ? `Copied ${c.abbrev}` : `Couldn't copy: ${c.hash}`, r.code === 0 ? "ok" : "error");
      cx.notify();
    });
  }

  checkoutCommit(c) {
    if (!c) return;
    this.ask(`Check out ${c.abbrev}? You'll be on a detached HEAD.`, [{ key: "y", label: "Check out", busy: "Checking out", fn: async (repo) => {
      await G.write(repo, ["checkout", "--detach", c.hash]); return `HEAD is at ${c.abbrev}`;
    } }]);
  }

  revert(c) {
    if (!c) return;
    this.ask(`Revert ${c.abbrev} “${c.subject}”?`, [{ key: "y", label: "Revert", busy: "Reverting", fn: async (repo) => {
      await G.write(repo, ["revert", "--no-edit", c.hash], 120000); return `Reverted ${c.abbrev}`;
    } }]);
  }

  stashPush(cx) {
    if (!this.data.files.length) { this.say("Nothing to stash", "error"); cx.notify(); return; }
    this.askText("Stash all changes", "stash", async (repo, message) => {
      await G.write(repo, ["stash", "push", "-u", ...(message ? ["-m", message] : [])]); return "Stashed your changes";
    }, cx);
    this.prompt.optional = true;
  }

  stashDo(s, verb, cx) {
    if (!s) return;
    const go = () => this.act(verb === "apply" ? "Applying" : verb === "pop" ? "Popping" : "Dropping", async (repo) => {
      await G.write(repo, ["stash", verb, s.ref]); return `${verb === "apply" ? "Applied" : verb === "pop" ? "Popped" : "Dropped"} ${s.ref}`;
    }, cx);
    if (verb === "drop") this.ask(`Drop ${s.ref} “${s.subject}”?`, [{ key: "y", label: "Drop", danger: true, busy: "Dropping", fn: async (repo) => {
      await G.write(repo, ["stash", "drop", s.ref]); return `Dropped ${s.ref}`;
    } }]);
    else go();
  }

  inProgress() {
    const op = this.data.state;
    if (!op) return;
    const go = op === "merge" ? null : op;
    this.ask(`${op[0].toUpperCase() + op.slice(1)} in progress.`, [
      { key: "c", label: "Continue", busy: "Continuing", fn: async (repo) => {
        if (go) await G.write(repo, [go, "--continue"], 120000); else await G.write(repo, ["commit", "--no-edit"], 300000);
        return `Continued the ${op}`;
      } },
      { key: "a", label: "Abort", danger: true, busy: "Aborting", fn: async (repo) => { await G.write(repo, [op, "--abort"]); return `Aborted the ${op}`; } },
    ]);
  }

  // What the selected item offers, for the key handler and the action bar alike.
  actions(section) {
    const it = this.current(section), files = this.data.files;
    if (section === "files") return [
      { key: "space", hint: "␣", label: it && !it.unstaged ? "Unstage" : "Stage", on: !!it, run: (cx) => this.toggleFile(it, cx) },
      { key: "a", label: files.length && !files.some((f) => f.unstaged) ? `Unstage all (${files.length})` : `Stage all (${files.filter((f) => f.unstaged).length})`, on: files.length > 0, run: (cx) => this.toggleAll(cx) },
      { key: "enter", hint: "⏎", label: "Diff", on: !!it, run: () => this.showDiff(this.target("files", it), true) },
      { key: "d", label: "Discard", danger: true, on: !!it, run: () => this.discard(it) },
      { key: "s", label: "Stash", on: files.length > 0, run: (cx) => this.stashPush(cx) },
      { key: "A", label: "Amend", on: this.data.commits.length > 0, run: () => this.amend() },
    ];
    if (section === "branches") return [
      { key: "space", hint: "␣", label: "Checkout", on: !!it && !it.current, run: (cx) => this.checkout(it, cx) },
      // local: enter shows the branch in the Graph (there's no Commits section for its log).
      { key: "enter", hint: "⏎", label: "Graph", on: !!it, run: (cx) => { this.syncGraph(cx); this.goSection("graph", cx); } },
      { key: "W", label: "Compare", on: !!it, run: () => this.showDiff(this.target("branches", it), true) },
      { key: "n", label: "New", on: true, run: (cx) => this.newBranch(cx) },
      { key: "M", label: "Merge", on: !!it && !it.current, run: () => this.mergeBranch(it) },
      { key: "r", label: "Rebase", on: !!it && !it.current, run: () => this.rebaseBranch(it) },
      { key: "d", label: "Delete", danger: true, on: !!it && !it.current, run: () => this.deleteBranch(it, false) },
      { key: "D", label: "Force delete", danger: true, on: !!it && !it.current, bar: false, run: () => this.deleteBranch(it, true) },
    ];
    if (section === "graph") {
      const scope = { key: "a", label: this.graphAll ? "This branch" : "All branches", on: true, run: (cx) => this.toggleGraphAll(cx) };
      if (it?.uncommitted) return [{ key: "enter", hint: "⏎", label: "Files", on: true, run: (cx) => this.goSection("files", cx) }, scope];
      return [
        { key: "enter", hint: "⏎", label: "Diff", on: !!it, run: () => this.showDiff(this.target("graph", it), true) },
        { key: "y", label: "Copy hash", on: !!it, run: (cx) => this.copyHash(it, cx) },
        { key: "space", hint: "␣", label: "Checkout", on: !!it, run: () => this.checkoutCommit(it) },
        { key: "t", label: "Revert", on: !!it, run: () => this.revert(it) },
        scope,
      ];
    }
    if (section === "commits") return [
      { key: "enter", hint: "⏎", label: "Diff", on: !!it, run: () => this.showDiff(this.target("commits", it), true) },
      { key: "y", label: "Copy hash", on: !!it, run: (cx) => this.copyHash(it, cx) },
      { key: "space", hint: "␣", label: "Checkout", on: !!it, run: () => this.checkoutCommit(it) },
      { key: "t", label: "Revert", on: !!it, run: () => this.revert(it) },
    ];
    if (section === "pullRequests") return [
      { key: "enter", hint: "⏎", label: "Show PR", on: !!it, run: () => this.showDiff(this.target("pullRequests", it), true) },
      { key: "R", label: "Refresh", on: true, run: (cx) => this.refresh(cx, true) },
    ];
    return [
      { key: "enter", hint: "⏎", label: "Diff", on: !!it, run: () => this.showDiff(this.target("stash", it), true) },
      { key: "space", hint: "␣", label: "Apply", on: !!it, run: (cx) => this.stashDo(it, "apply", cx) },
      { key: "g", label: "Pop", on: !!it, run: (cx) => this.stashDo(it, "pop", cx) },
      { key: "d", label: "Drop", danger: true, on: !!it, run: (cx) => this.stashDo(it, "drop", cx) },
    ];
  }

  // ---------- Keys ----------

  onKey(e, cx) {
    const m = e.modifiers;
    if (this.typing) {
      if (e.key === "escape") { this.stopTyping(cx); cx.stop_propagation(); }
      return;
    }
    if (m.platform || m.alt) return; // App shortcuts stay the app's.
    const k = m.control ? e.keystroke : (e.key_char && e.key_char.trim() ? e.key_char : e.keystroke);
    if (this.key(k, cx)) { cx.stop_propagation(); cx.notify(); }
  }

  key(k, cx) {
    // A prompt (new branch, stash message) whose box lost the keyboard is still modal:
    // esc or q cancels it, enter submits, any other key goes back to the box.
    if (this.prompt) {
      if (k === "escape" || k === "q") this.stopTyping(cx);
      else if (k === "enter") this.submitPrompt(cx);
      else this.promptInput.focus();
      return true;
    }
    if (this.confirm) {
      const c = this.confirm.choices.find((c) => c.key === k) ?? (k === "enter" ? this.confirm.choices[0] : null);
      if (c) this.choose(c, cx);
      else if (k === "escape" || k === "n" || k === "q") this.confirm = null;
      return true;
    }
    const section = SECTIONS.find((s) => s.key === k);
    // local: the open section's own number folds it.
    if (section) { if (section.id === this.section && !this.folded) this.folded = true; else this.goSection(section.id, cx); return true; }
    if (k === "q") { this.closePanel(); return true; }
    switch (k) {
      case "escape":
        if (this.help) this.help = false;
        else if (this.logRef && this.section === "commits") this.setLogRef(null, cx);
        else if (this.notice) this.notice = null;
        else this.closePanel(); // Nothing left to dismiss: Escape closes the panel, like q.
        return true;
      case "?": this.help = !this.help; return true;
      case "tab": case "l": case "right": case "]": this.cycle(1, cx); return true;
      case "shift-tab": case "h": case "left": case "[": this.cycle(-1, cx); return true;
      // local: moving in a folded section unfolds it first.
      case "j": case "down": case "k": case "up": case "pagedown": case "ctrl-d": case "pageup": case "ctrl-u": case "home": case "<": case "end": case ">": case "G":
        if (this.folded) { this.folded = false; return true; }
    }
    switch (k) {
      case "j": case "down": this.move(1, cx); return true;
      case "k": case "up": this.move(-1, cx); return true;
      case "pagedown": case "ctrl-d": this.move(10, cx); return true;
      case "pageup": case "ctrl-u": this.move(-10, cx); return true;
      case "home": case "<": this.select(this.section, 0, cx); return true;
      case "end": case ">": case "G": this.select(this.section, this.items().length - 1, cx); return true;
      case "f": this.fetch(cx); return true;
      case "p": this.pull(cx); return true;
      case "P": this.push(cx); return true;
      case "R": this.refresh(cx, true); return true;
      // local: no "L" (open lazygit).
      case "c": this.goSection("files", cx); this.commitInput.focus(); return true;
      case "m": this.inProgress(); return true;
    }
    // local: a folded section's actions are off (its selection isn't on screen).
    if (this.folded) return false;
    const a = this.actions(this.section).find((a) => a.key === k);
    if (a?.on) { a.run(cx); return true; }
    return false;
  }

  // Hide the whole panel and hand the keyboard back to the tab's pane.
  closePanel() {
    const id = closeTarget(layout());
    if (!id) return;
    this.help = false; this.confirm = null; this.prompt = null;
    run("layout.hide", { id });
    const tab = focused()?.tab, pane = panes().find((p) => p.tab === tab && p.focused);
    if (pane) run("pane.focus", { pane: pane.pane });
  }

  // A pane.go key pressed in the panel: herdr moves from the panel and hands the keyboard on
  // (a terminal, or the diff pane through its "focus" command). A text box gives it up first.
  leave(direction) {
    this.typing?.blur(); this.typing = null;
    run("pane.go", { direction });
  }

  // ---------- Drawing ----------

  render(cx) {
    // git-open asked for the keyboard (cmd-shift-g). Its popup closing hands herdr's keyboard back
    // to the terminal a moment later, so this goes through takeKeyboard's timer and retries.
    const asked = shared(FOCUS) ?? 0;
    if (asked !== this.focusSeen && shownIn(layout())) {
      this.focusSeen = asked;
      this.takeKeyboard(() => shownIn(layout()));
    }
    this.locate(cx);
    const touch = shared(TOUCH) ?? 0;
    if (touch !== this.touchSeen) { this.touchSeen = touch; if (this.repo) this.dirty = true; }
    const t = theme(), focused = this.hasKeyboard();
    this.drawnFocused = focused;
    return v_flex().id("git").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(focused ? t.accent : t.border)
      .text_color(t.foreground).text_size(13).track_focus(this.handle).key_context("GitPanel")
      // The header and the bars above the commit box fold up when the panel is narrow (header, strip).
      .on_size_change((size, cx) => { if (Math.round(size.width) !== this.width) { this.width = Math.round(size.width); cx.notify(); } })
      .on_mouse_down("left", (_e, cx) => { if (!this.typing) { this.handle.focus(); cx.notify(); } })
      // A press elsewhere (a terminal) takes the keyboard: redraw so the accent border goes.
      .on_mouse_down_out((_e, cx) => { if (this.drawnFocused) cx.notify(); })
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_action("git.next-section", (_e, cx) => {
        // Message → Commit button → back to the panel.
        if (this.typing === this.commitInput) { this.commitInput.blur(); this.commitHandle.focus(); cx.notify(); }
        else if (this.commitHandle.is_focused()) { this.handle.focus(); cx.notify(); }
        else if (!this.typing && this.key("tab", cx)) cx.notify();
      })
      .on_action("git.prev-section", (_e, cx) => {
        if (this.commitHandle.is_focused()) { this.commitInput.focus(); cx.notify(); }
        else if (!this.typing && this.key("shift-tab", cx)) cx.notify();
      })
      .when(true, (el) => [...new Set(this.goKeys.map((b) => b.action))]
        .reduce((el, action) => el.on_action(`git.${action}`, () => this.leave(action.slice("pane.go:".length))), el))
      .child(this.header(t))
      .when(Boolean(this.data.state), (el) => el.child(this.banner(t)))
      .child(this.repo ? this.body(t, focused) : this.nothing(t))
      .when(Boolean(this.repo), (el) => el.child(this.strip(t)).child(this.commitBox(t)));
  }

  nothing(t) {
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(6).p(20).text_color(t.dim)
      .child(icon("branch", 22, t.dim))
      .child(div().child(this.error ?? "Looking for a repository…"))
      .when(Boolean(this.where?.cwd), (el) => el.child(div().text_size(12).max_w_full().truncate().child(this.where.cwd)))
      .when(this.error === NOT_A_REPO, (el) => el.child(div().mt(4).child(this.chip(t, "git-relocate", "R", "Refresh", true, (cx) => this.refresh(cx)))));
  }

  header(t) {
    // Narrower than 340px the buttons drop their words and keys (`?` still lists them); narrower
    // than 230px they move to a row of their own under the branch.
    const { head } = this.data, repo = this.repo, w = this.width ?? Infinity;
    const iconsOnly = w < 340, ownRow = w < 230; // The layout's panel min is 280: ownRow is for a smaller min.
    const button = (id, name, word, label, hint, run) => h_flex().id(`git-${id}`).h(26).px(iconsOnly ? 5 : 6).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
      .text_color(t.muted).text_size(12).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
      .on_click((_e, cx) => { run(cx); cx.notify(); })
      .child(icon(name, 13, t.muted))
      .when(!iconsOnly, (el) => el.child(div().text_size(11).text_color(t.dim).child(hint)).child(div().child(word)))
      .when(Boolean(label), (el) => el.child(div().px(4).rounded(4).bg(t.raised).text_size(11).child(label)));
    const branch = head.name ?? (head.oid ? head.oid.slice(0, 7) : repo ? "no commits" : "Git");
    const buttons = () => [
      button("fetch", "fetch", "Fetch", null, "f", (cx) => this.fetch(cx)),
      button("pull", "pull", "Pull", head.behind ? String(head.behind) : null, "p", (cx) => this.pull(cx)),
      button("push", "push", "Push", head.ahead ? String(head.ahead) : null, "P", (cx) => this.push(cx)),
      // local: no Lazygit button.
    ];
    const top = h_flex().h(42).flex_none().pl(12).pr(6).gap(6).items_center().when(!ownRow || !repo, (el) => el.border_b(1).border_color(t.border))
      .child(icon("branch", 14, t.accent))
      .child(v_flex().flex_1().min_w(0).overflow_hidden().gap(0)
        .child(h_flex().id("git-branch").gap(6).items_center().min_w(0).cursor_pointer().on_click((_e, cx) => this.goSection("branches", cx))
          .child(div().min_w(0).font_semibold().truncate().child(branch))
          .when(!head.name && Boolean(head.oid), (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("detached"))))
        .when(Boolean(repo), (el) => el.child(div().text_size(11).text_color(t.dim).truncate()
          .child([repo.on ? `${repo.on}:` : "", repo.name, head.upstream ? ` → ${head.upstream}` : ""].join("")))))
      .when(Boolean(this.busy || this.loading), (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).frames(SPIN, 80).child(SPIN[0])))
      .when(Boolean(repo) && !ownRow, (el) => el.children(buttons()));
    if (!repo || !ownRow) return top;
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(top)
      .child(h_flex().flex_none().px(6).pb(6).gap(2).items_center().justify_between().children(buttons()));
  }

  banner(t) {
    const op = this.data.state, conflicts = this.data.files.filter((f) => f.conflict).length;
    return h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.blocked + "22").border_b(1).border_color(t.border).text_size(12)
      .child(div().flex_1().min_w(0).truncate().text_color(t.blocked).child(`${op[0].toUpperCase() + op.slice(1)} in progress${conflicts ? ` · ${conflicts} conflict${conflicts > 1 ? "s" : ""}` : ""}`))
      .child(this.chip(t, "git-state", "m", "Continue / abort", true, () => this.inProgress()));
  }

  body(t, focused) {
    if (this.help) return this.helpView(t);
    // local: sections open and close with a 200ms height animation. A transition runs only between
    // fixed heights, so the body measures itself and the open section gets all of it but the
    // headers. The section that just closed keeps its list until the next change, so it shrinks
    // with its rows instead of empty. Two transitions (one shrinking, one growing) only add up to
    // the body when they run in step, and the action bar under the body changes height on a switch,
    // so the body is measured a frame late. So during a switch the opening section also grows into
    // any space left (flex_grow), and both can be squeezed (shrink, clipped, never under their
    // header): the sections always add up to the body and the headers below never move.
    // Unfolding with nothing closing doesn't grow, or it would fill at once instead of animating.
    const open = this.folded ? null : this.section;
    if (open !== this.shownOpen) {
      if (this.shownOpen !== undefined) this.turnChevrons(open, this.shownOpen);
      this.lastOpen = this.shownOpen; this.shownOpen = open;
    }
    const listH = this.bodyH === undefined ? null : Math.max(0, this.bodyH - SECTION_HEAD * SECTIONS.length);
    return v_flex().id("git-sections").flex_1().min_h(0)
      .on_size_change((size, cx) => { const h = Math.floor(size.height); if (h !== this.bodyH) { this.bodyH = h; cx.notify(); } })
      .children(SECTIONS.map((s, i) => {
        const active = s.id === open;
        const head = this.sectionHeader(t, s, active, i);
        if (listH === null) return active ? v_flex().flex_1().min_h(0).child(head).child(this.list(t, s.id, focused)) : head;
        const drawn = active || s.id === this.lastOpen;
        const grow = active && this.lastOpen != null;
        return v_flex().when(!drawn, (el) => el.flex_none())
          .when(drawn, (el) => el.flex_shrink(1).min_h(SECTION_HEAD).overflow_hidden())
          .when(grow, (el) => el.flex_grow(1))
          .child(head)
          .child(div().id(`git-fold-${s.id}`).flex_none().overflow_hidden().h(active ? listH : 0)
            .transition("height", { duration: 200, easing: "ease-out" })
            .when(drawn, (el) => el.child(v_flex().h(listH).flex_none().child(this.list(t, s.id, focused)))));
      }));
  }

  // local: chevron turn. Herdr animates opacity, size and position but not rotation, so the
  // chevron steps through icons/chevron-turn-<0…90>.svg (15° apart). A timer redraws every 16ms
  // for the 200ms the turn lasts and then stops; it's the only redraw loop, and only while turning.
  turnChevrons(open, closed) {
    this.turn = { start: Date.now(), open, closed };
    if (checking() || this.turnTask) return;
    const step = (cx) => {
      cx.notify();
      this.turnTask = Date.now() - this.turn.start < TURN_MS ? cx.timer.after(16, step) : null;
    };
    this.turnTask = this.acx.timer.after(16, step);
  }

  chevronAngle(id, active) {
    const turn = this.turn, p = turn ? Math.min(1, (Date.now() - turn.start) / TURN_MS) : 1;
    if (p < 1 && (id === turn.open || id === turn.closed)) {
      const e = 1 - (1 - p) ** 3; // ease-out, like the height transition
      const a = id === turn.open ? 90 * e : 90 * (1 - e);
      return Math.round(a / 15) * 15;
    }
    return active ? 90 : 0;
  }

  summary(id) {
    const d = this.data;
    if (id === "files") { const st = d.files.filter((f) => f.staged).length; return d.files.length ? `${st} staged` : "clean"; }
    if (id === "branches") return d.head.name ?? "";
    if (id === "commits") return d.commits[0]?.subject ?? "";
    if (id === "stash") return d.stash[0]?.subject ?? "";
    if (id === "graph") return "";
    return d.pullRequests[0]?.title ?? "";
  }

  sectionHeader(t, s, active, i) {
    const count = this.items(s.id).filter((it) => !it.uncommitted).length;
    const title = s.id === "commits" && this.logRef ? `Commits · ${this.logRef}` : s.id === "pullRequests" ? `${this.data.forge?.term ?? "Pull Request"}s`
      : s.id === "graph" && this.repo ? `Graph · ${this.graphScopeLabel()}` : s.title;
    return h_flex().id(`git-sec-${s.id}`).h(SECTION_HEAD).flex_none().px(10).gap(6).items_center().cursor_pointer()
      .when(i > 0, (el) => el.border_t(1).border_color(t.border))
      .hover((st) => st.bg(t.hover))
      .on_click((_e, cx) => { if (active) { this.folded = true; cx.notify(); } else this.goSection(s.id, cx); }) // local: clicking the open header folds it.
      // local: the chevron turns between right (0°) and down (90°) in 200ms, in step with the fold.
      .child(icon(`chevron-turn-${this.chevronAngle(s.id, active)}`, 12, active ? t.foreground : t.dim))
      // local: every section has its icon, in its own color.
      .child(icon(s.icon, 13, t[s.color]))
      .child(div().flex_none().text_color(active ? t.foreground : t.muted).when(active, (el) => el.font_semibold()).child(title))
      .when(count > 0, (el) => el.child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_size(11).text_color(t.muted).child(String(count))))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(active ? "" : this.summary(s.id)))
      .when(active && s.id === "commits" && Boolean(this.logRef), (el) => el.child(div().text_size(11).text_color(t.dim).child("esc back")))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(s.key));
  }

  list(t, id, focused) {
    const list = this.items(id), sel = this.cursor[id];
    const rows = list.map((it, i) => this.row(t, id, it, i, i === sel, focused));
    const none = { files: this.loaded ? "Working tree clean" : "Loading…", branches: "No branches yet", commits: this.loaded ? "No commits yet" : "Loading…", stash: "No stashes", pullRequests: this.loaded ? (this.pullRequestError || `No open ${(this.data.forge?.term ?? "Pull Request").toLowerCase()}s`) : "Loading…",
      graph: this.data.graphError ?? (this.loaded ? "No commits yet" : "Loading…") }[id];
    const failed = this.error || (id === "pullRequests" && this.pullRequestError) || (id === "graph" && this.data.graphError);
    return div().flex_1().min_h(0).relative()
      .child(v_flex().id(`git-list-${id}`).absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll[id]).px(4).pb(4)
        .children(rows.length ? rows : [div().p(8).text_size(12).text_color(failed ? t.ansi1 : t.dim).child(this.error ?? none)]))
      .child(Scrollbar.vertical(`git-list-${id}`).absolute().inset_0());
  }

  row(t, section, it, i, sel, focused) {
    const base = h_flex().id(`git-${section}-${itemKey[section](it)}`).h(ROW).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .when(sel, (el) => el.bg(focused ? t.selected : t.hover)).when(!sel, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((e, cx) => {
        if (section === "branches") { this.select(section, i, cx, true); if (e.click_count >= 2) this.checkout(it, cx); return; }
        if (section === "pullRequests") { this.select(section, i, cx); this.showDiff(this.target(section, it), true); return; }
        if (section === "graph" && it.uncommitted) { this.select(section, i, cx); this.goSection("files", cx); return; }
        this.select(section, i, cx, true);
        // A clicked file's diff takes the keyboard, new pane or not; enter and j/k leave it here.
        if (section === "files") this.focusDiff();
      });
    if (section === "files") {
      const parts = it.path.split("/"), name = parts.pop();
      const x = it.untracked ? "?" : it.x === "." ? " " : it.x, y = it.untracked ? "?" : it.y === "." ? " " : it.y;
      return base
        .child(h_flex().id(`git-stage-${it.path}`).w(20).flex_none().justify_center().rounded(4).font_family(mono()).text_size(12).hover((s) => s.bg(t.raised))
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.select(section, i, cx); this.toggleFile(it, cx); })
          .child(div().text_color(it.conflict ? t.ansi1 : t.ansi2).child(x)).child(div().text_color(t.ansi1).child(y)))
        .child(h_flex().flex_1().min_w(0)
          .child(div().min_w(0).truncate().text_color(it.staged && !it.unstaged ? t.ansi2 : it.conflict ? t.ansi1 : t.foreground).child(name))
          .when(parts.length > 0, (el) => el.child(div().pl(6).min_w(0).flex_1().truncate().text_size(12).text_color(t.dim).child(parts.join("/")))))
        .when(it.add > 0, (el) => el.child(div().flex_none().text_size(12).text_color(t.ansi2).child(`+${it.add}`)))
        .when(it.del > 0, (el) => el.child(div().flex_none().text_size(12).text_color(t.ansi1).child(`−${it.del}`)));
    }
    if (section === "branches") {
      const track = it.gone ? "gone" : [it.ahead ? `↑${it.ahead}` : "", it.behind ? `↓${it.behind}` : ""].join(" ").trim() || (it.upstream ? "✓" : "");
      return base
        .child(div().w(10).flex_none().text_color(t.accent).child(it.current ? "*" : ""))
        .child(div().flex_1().min_w(0).truncate().text_color(it.current ? t.accent : t.foreground).when(it.current, (el) => el.font_semibold()).child(it.name))
        .when(Boolean(track), (el) => el.child(div().flex_none().text_size(12).text_color(it.gone ? t.ansi1 : it.ahead || it.behind ? t.blocked : t.ansi2).child(track)))
        .child(div().w(30).flex_none().text_right().text_size(12).text_color(t.dim).child(it.date));
    }
    if (section === "commits") {
      const pushed = !this.data.unpushed.has(it.hash);
      const tags = it.refs.filter((r) => !r.startsWith("HEAD")).map((r) => r.replace(/^tag: /, "#"));
      return base
        .child(div().flex_none().font_family(mono()).text_size(12).text_color(pushed ? t.ansi3 : t.ansi1).child(it.abbrev))
        .when(tags.length > 0, (el) => el.child(div().flex_none().max_w(110).truncate().text_size(12).text_color(t.ansi6).child(tags.join(" "))))
        .child(div().flex_1().min_w(0).truncate().child(it.subject))
        .child(div().w(30).flex_none().text_right().text_size(12).text_color(t.dim).child(it.date));
    }
    if (section === "graph") {
      const colors = laneColors(t), color = it.uncommitted ? t.dim : colors[it.lane % colors.length];
      const pushed = !this.data.graphUnpushed.has(it.hash);
      // Merge commits are muted and the checked-out commit is tinted, as Git Graph does.
      return base.pl(2).when(it.head && !sel, (el) => el.bg(color + "14"))
        .child(this.graphCell(t, it, colors))
        .when(!it.uncommitted, (el) => el.child(div().flex_none().font_family(mono()).text_size(12).text_color(pushed ? t.ansi3 : t.ansi1).child(it.abbrev)))
        .when(it.labels.length > 0, (el) => el.child(h_flex().flex_none().max_w(180).gap(4).overflow_hidden().children(it.labels.map((l) => this.graphLabel(t, l, color)))))
        .child(div().flex_1().min_w(0).truncate().text_color(it.uncommitted ? t.muted : it.parents.length > 1 ? t.dim : t.foreground).when(it.head, (el) => el.font_semibold()).child(it.subject))
        .child(div().w(30).flex_none().text_right().text_size(12).text_color(t.dim).child(it.date));
    }
    if (section === "pullRequests") {
      const author = typeof it.author === "string" ? it.author : it.author?.login;
      return base
        .child(div().flex_none().font_family(mono()).text_size(12).text_color(t.accent).child(it.ref ?? `#${it.number}`))
        .child(div().flex_1().min_w(0).truncate().child(it.title))
        .when(it.isDraft, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("Draft")))
        .when(Boolean(author), (el) => el.child(div().max_w(90).flex_none().truncate().text_size(12).text_color(t.dim).child(author)))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(`${it.headRefName} → ${it.baseRefName}`));
    }
    return base
      .child(div().flex_none().font_family(mono()).text_size(12).text_color(t.ansi5).child(it.ref.replace(/^stash@\{(\d+)\}$/, "$1")))
      .child(div().flex_1().min_w(0).truncate().child(it.subject))
      .child(div().w(30).flex_none().text_right().text_size(12).text_color(t.dim).child(it.date));
  }

  // A row's piece of the graph: its lines as one stroked path per color (a row is a handful of
  // paints however many lanes cross it), and its dot. Coordinates are percentages of the cell, so
  // the lines line up with the dot at any zoom. HEAD is a ring; the uncommitted row a gray one.
  graphCell(t, it, colors) {
    const w = PAD * 2 + this.data.graphLanes * LANE, center = (lane) => PAD + lane * LANE + LANE / 2;
    const px = (lane) => `${(center(lane) / w) * 100}%`, py = (v) => `${v * 100}%`, paths = new Map();
    for (const [a, ya, b, yb, c, dashed] of it.segments) {
      const color = dashed ? t.dim : colors[c % colors.length], key = `${color}${dashed ? "-" : ""}`;
      let p = paths.get(key)?.p ?? (dashed ? PathBuilder.stroke(1.5).dash_array([3, 3]) : PathBuilder.stroke(1.5));
      p = p.move_to(px(a), py(ya));
      if (a === b) p = p.line_to(px(b), py(yb));
      else { const mid = py((ya + yb) / 2); p = p.cubic_bezier_to(px(b), py(yb), px(a), mid, px(b), mid); }
      paths.set(key, { p, color });
    }
    const color = it.uncommitted ? t.dim : colors[it.lane % colors.length];
    const dot = div().absolute().left(center(it.lane) - 4).top(ROW / 2 - 4).size(8).rounded(4);
    return div().relative().flex_none().w(w).h(ROW).overflow_hidden()
      .children([...paths.values()].map(({ p, color }) => paintPath(p.build(), color).absolute().top(0).left(0).size_full()))
      .child(it.head || it.uncommitted ? dot.bg(t.background).border_2().border_color(color) : dot.bg(color));
  }

  // A branch, remote branch, tag or detached HEAD on a graph row. The checked-out branch is filled
  // in its lane's color with a check; a remote branch of the same name rides on it (`main | origin`).
  graphLabel(t, l, color) {
    const filled = l.head, edge = l.kind === "tag" ? t.ansi3 : l.kind === "head" ? t.accent : color;
    const fg = filled ? t.background : l.kind === "tag" ? t.ansi3 : l.kind === "remote" ? t.muted : t.foreground;
    const glyph = l.kind === "branch" ? (l.head ? "check" : "branch") : l.kind === "tag" ? "tag" : l.kind === "remote" ? "cloud" : null;
    return h_flex().flex_none().max_w(150).h(18).px(5).gap(3).items_center().rounded(5).border_1().border_color(edge).overflow_hidden()
      .when(filled, (el) => el.bg(edge))
      .when(Boolean(glyph), (el) => el.child(icon(glyph, 10, fg)))
      .child(div().min_w(0).truncate().font_family(mono()).text_size(11.5).text_color(fg).when(filled, (el) => el.font_semibold()).child(l.name))
      .when(Boolean(l.remote), (el) => el.child(div().flex_none().ml(2).pl(4).border_l(1).border_color(filled ? t.background : edge)
        .font_family(mono()).text_size(11).text_color(filled ? t.background : t.muted).child(l.remote)));
  }

  chip(t, id, hint, label, on, run, danger) {
    return h_flex().id(id).h(22).px(6).gap(4).flex_none().items_center().rounded(5).border_1().border_color(t.border).text_size(12)
      .text_color(!on ? t.dim : danger ? t.ansi1 : t.muted)
      .when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(danger ? t.ansi1 : t.foreground)))
      .on_mouse_down("left", stop).on_click((_e, cx) => { if (on) { run(cx); cx.notify(); } })
      .child(div().font_family(mono()).text_size(11).text_color(t.dim).child(hint)).child(label);
  }

  // The line above the commit box: what's happening, a question, a prompt, or what you can do.
  strip(t) {
    const wrap = (el) => h_flex().flex_none().min_h(38).px(8).py(6).gap(4).items_center().flex_wrap().border_t(1).border_color(t.border).text_size(12).child(el);
    // Narrower than 360px a prompt or question takes the bar's whole width on its own line, with its
    // box or choices on the next, so the box stays wide enough to type in and no choice is cut off.
    const stacked = (this.width ?? Infinity) < 360;
    if (this.prompt) {
      return wrap(h_flex().flex_1().min_w(0).gap(stacked ? 6 : 8).items_center().flex_wrap()
        .child(div().when(stacked, (el) => el.w_full()).when(!stacked, (el) => el.flex_none()).text_color(t.muted).child(this.prompt.label))
        .child(div().id("git-prompt").flex_1().min_w(stacked ? 60 : 0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).cursor_text().on_mouse_down("left", stop)
          .child(Input.new(this.promptInput).w_full().h_full().text_size(12).text_color(t.foreground)))
        .child(this.chip(t, "git-prompt-cancel", "esc", "Cancel", true, (cx) => this.stopTyping(cx))));
    }
    if (this.confirm) {
      return wrap(h_flex().flex_1().min_w(0).gap(6).items_center().flex_wrap()
        .child(div().when(stacked, (el) => el.w_full()).when(!stacked, (el) => el.flex_1().min_w(0)).text_color(t.foreground).child(this.confirm.text))
        .children(this.confirm.choices.map((c, i) => this.chip(t, `git-choice-${i}`, i === 0 ? "⏎" : c.key, c.label, true, (cx) => this.choose(c, cx), c.danger)))
        .child(this.chip(t, "git-choice-no", "q / esc", "Cancel", true, () => { this.confirm = null; })));
    }
    if (this.busy) return wrap(h_flex().gap(6).text_color(t.muted).child(div().frames(SPIN, 80).child(SPIN[0])).child(`${this.busy}…`));
    if (this.notice) {
      const error = this.notice.kind === "error";
      return wrap(h_flex().id("git-notice").flex_1().min_w(0).gap(6).items_start().cursor_pointer().on_click((_e, cx) => { this.notice = null; cx.notify(); })
        .child(div().flex_1().min_w(0).text_color(error ? t.ansi1 : t.ansi2).child(this.notice.text))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("esc")));
    }
    const actions = this.folded ? [] : this.actions(this.section).filter((a) => a.bar !== false); // local: none while folded.
    return wrap(h_flex().flex_1().gap(4).flex_wrap()
      .children(actions.map((a) => this.chip(t, `git-act-${a.key}`, a.hint ?? a.key, a.label, a.on, (cx) => a.run(cx), a.danger)))
      .child(this.chip(t, "git-help", "?", "Keys", true, () => { this.help = !this.help; })));
  }

  commitBox(t) {
    const files = this.data.files, staged = files.some((f) => f.staged);
    const can = Boolean(this.message.trim()) && (files.length > 0 || this.data.state === "merge") && !this.busy;
    const label = this.busy === "Committing" ? "Committing…" : staged || !files.length ? "Commit" : "Commit all";
    return h_flex().flex_none().p(8).gap(6).border_t(1).border_color(t.border)
      .child(div().id("git-message").flex_1().min_w(0).h(30).px(10).flex().items_center().rounded(7).border_1()
        .border_color(this.typing === this.commitInput ? t.accent : t.border).cursor_text().on_mouse_down("left", stop)
        .child(Input.new(this.commitInput).h_full().text_size(12).text_color(t.foreground)))
      .child(div().id("git-commit").h(30).px(12).flex().items_center().rounded(7).text_size(12).border_1()
        .border_color(this.commitHandle.is_focused() ? t.accent : "#00000000")
        .bg(can ? t.solid : t.raised).text_color(can ? t.solid_foreground : t.dim).when(can, (el) => el.cursor_pointer())
        .track_focus(this.commitHandle)
        .on_key_down((e, cx) => {
          // Enter or Space commits; Escape goes back to the panel. Other keys reach the panel.
          const k = e.keystroke;
          if (k === "enter" || k === "space") this.commit(cx);
          else if (k === "escape") this.handle.focus();
          else return;
          cx.stop_propagation(); cx.notify();
        })
        .on_mouse_down("left", stop).on_click((_e, cx) => this.commit(cx)).child(label));
  }

  helpView(t) {
    // local: the Anywhere group has no "L" (open lazygit) entry; no Commits group; section keys 1–5.
    const groups = [
      ["Anywhere", [["q / esc", "Close the panel (a prompt: esc cancels; q once its box has lost the keyboard)"], ["1–5", "Files, Branches, Stash, Pull Requests, Graph (the open one's number, or a click on its header, folds it)"], ["tab / h l", "Next or previous section"], ["j k ↑ ↓", "Move"], ["< >  G", "Top, bottom"], ["⏎", "Open diff or selected pull request"], ["c", "Write a commit message"], ["f p P", "Fetch, pull, push"], ["R", "Refresh"], ["m", "Continue or abort a merge, rebase, cherry-pick or revert"], ["esc", "Back or dismiss first, if anything is open"]]],
      ["Files", [["␣", "Stage or unstage file"], ["a", "Stage or unstage all"], ["d", "Discard file's changes"], ["s", "Stash all changes"], ["A", "Amend last commit"], ["click XY", "Stage or unstage"]]],
      ["Branches", [["␣ / double-click", "Check out"], ["⏎", "Show it in the Graph"], ["W / click", "Compare with its base in the side pane"], ["n", "New branch from selected"], ["M", "Merge into current"], ["r", "Rebase current onto it"], ["d D", "Delete, force delete"]]],
      ["Stash", [["⏎ / click", "Show its diff"], ["␣", "Apply"], ["g", "Pop"], ["d", "Drop"]]],
      ["Pull Requests", [["⏎ / click", "Show PR details in the side pane"], ["Open on …", "Open it on the remote's host (GitHub, GitLab, Bitbucket, …)"], ["4", "Show pull requests for this repository"]]],
      ["Graph", [["5", "The branch selected in Branches as lanes (the checked-out one until you pick)"], ["a", "All branches, or back to the selected one"], ["⏎ / click", "Show its diff (uncommitted: the Files section)"], ["y", "Copy hash"], ["␣", "Check out (detached)"], ["t", "Revert"]]],
      ["Diff pane", [["j k", "Next or previous hunk"], ["␣", "Stage or unstage hunk"], ["d", "Discard hunk (twice)"], ["tab", "Jump between unstaged and staged"], ["q", "Close"]]],
    ];
    return div().flex_1().min_h(0).relative()
      .child(v_flex().id("git-help-list").absolute().inset_0().overflow_y_scroll().p(12).gap(12).children(groups.map(([title, rows]) =>
        v_flex().gap(3).child(div().text_size(12).font_semibold().text_color(t.muted).child(title)).children(rows.map(([k, what]) =>
          h_flex().gap(10).text_size(12).child(div().w(110).flex_none().font_family(mono()).text_size(12).text_color(t.accent).child(k)).child(div().flex_1().min_w(0).text_color(t.foreground).child(what)))))))
      .child(Scrollbar.vertical("git-help-list").absolute().inset_0());
  }
}
