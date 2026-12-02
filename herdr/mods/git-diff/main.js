// The git panel's diff, as a pane beside the terminals. Opened by the `git` mod with props { tab };
// what it shows is shared("git.diff.v1")[tab]: a file, branch, commit, stash or pull request target.
// Branches, commits, stashes and pull requests get a header (title, facts, message as Markdown)
// and, from the panel, a link to the remote's host: GitHub, GitLab, Bitbucket, ...
// A branch shows what merging it would bring in: its commits and diff since the merge-base with
// its base, as its pull request would.
// File diffs show unstaged and staged hunks; each hunk can be staged, unstaged or discarded.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle, TextView } from "gpui-base";
import { props, shared, setShared, exec, readTextFile, watchFolder, theme, settings, window, run, panes, nextCommand, checking } from "herdr";
import { READ, PATCH, parsePatch, hunkPatch, applyScript, HUNK } from "./patch.js";

const DIFF = "git.diff.v1";
const TOUCH = "git.touch.v1";
const FOCUS = "git.diff.focus.v1"; // { tab, at }: set by the git panel when a file is clicked.
const MAX_ROWS = 20000;

const rowHeight = (size) => Math.ceil(size * 1.8), charWidth = (size) => size * 0.64;
const icon = (name, size, color) => svg(`mods/git/icons/${name}.svg`).size(size).flex_none().text_color(color);
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));
const clip = (text) => (text.length > 2000 ? text.slice(0, 2000) + " … (line truncated)" : text);
const stop = (_e, cx) => cx.stop_propagation();
const MAX_BRANCH_COMMITS = 100;
// Markdown's punctuation, escaped so a commit subject shows as written.
const plain = (text) => text.replace(/[\\`*_{}\[\]<>()#+!|~-]/g, "\\$&");
const tidy = (text) => String(text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:")).join(" · ").replace(/^error: |^fatal: /, "").slice(0, 300);

export default class GitDiff extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.list = VirtualListScrollHandle.new();
    this.rows = []; this.hunks = []; this.sel = -1; this.longest = 0; this.gutterChars = 3;
    this.target = null; this.loadedKey = null; this.touchSeen = shared(TOUCH) ?? 0; this.lastLoad = 0;
    // A pane split for a click takes the keyboard the panel asked for just before it existed
    // (focusDiff): its "git-diff.focus:<tab>" command came before this copy was listening.
    const asked = shared(FOCUS), askedNow = Boolean(asked && asked.tab === props()?.tab && Date.now() - asked.at < 3000);
    // Tab is the window's focus-traversal key: its binding is dispatched before on_key_down
    // listeners run, so the pane never hears it. A binding scoped to this pane's key context
    // is deeper than the window's and wins.
    cx.bind_keys([{ keystroke: "tab", action: "git-diff.other-section", context: "GitDiff" }]);
    // A check exits right after init: a poll or command loop started here would never settle.
    if (checking()) return;
    cx.timer.every(500, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      if (askedNow) this.takeKeyboard(cx);
      for (;;) {
        const c = await nextCommand();
        // "focus" comes from pane.go, which has already moved herdr's focus here.
        if (c === "focus") this.handle.focus();
        // "focus:<tab>" comes from the git panel's file click (focusDiff).
        else if (c === `focus:${props()?.tab}`) this.takeKeyboard(cx);
        cx.notify();
      }
    });
  }

  // Takes the keyboard for a file clicked in the git panel. herdr applies pane.focus a moment
  // after the call, and moving its focus then takes the keyboard back from the mod's handle,
  // so the handle is focused only once panes() reports this pane focused (and again a frame
  // later). Never from render: focus() in a task started by render never lands.
  takeKeyboard(cx) {
    const tab = props()?.tab, started = Date.now();
    let asked = false;
    this.keyboardTry?.cancel();
    const attempt = (cx) => {
      const mine = panes().find((p) => p.tab === tab && p.mod === "git-diff");
      if (mine?.focused) {
        this.handle.focus(); cx.notify();
        this.keyboardTry = cx.timer.after(50, (cx) => { this.handle.focus(); cx.notify(); });
        return;
      }
      if (mine && !asked) { asked = true; run("pane.focus", { pane: mine.pane }); }
      if (Date.now() - started > 1500) return;
      this.keyboardTry = cx.timer.after(25, attempt);
    };
    attempt(cx);
  }

  close() { this.watch?.cancel(); }

  wanted() {
    const tab = props()?.tab;
    return (tab && shared(DIFF)?.[tab]) || null;
  }

  // Names this pane for what it shows ("Diff", "Branch", "Pull Request"). The pane does it, not the
  // panel: right after the panel's pane.split, panes() doesn't list the new pane yet.
  nameSelf() {
    const t = this.target;
    if (!t) return;
    const want = t.kind === "pullRequest" ? t.term ?? "Pull Request" : t.kind === "branch" ? "Branch" : "Diff";
    const mine = panes().find((p) => p.tab === props()?.tab && p.mod === "git-diff");
    if (mine && mine.name !== want) run("pane.rename", { pane: mine.pane, name: want });
  }

  tick(cx) {
    this.nameSelf();
    const t = this.target, w = window();
    if (!t || (t.kind !== "file" && t.kind !== "branch") || this.loading || this.busy) return;
    if (w?.active === false || w?.visible === false) return;
    const since = Date.now() - this.lastLoad;
    if ((this.dirty && since > 500) || since > (t.on ? 4000 : 15000)) this.load(cx);
  }

  watchRoot(t, cx) {
    if (t.on || checking() || this.watching === t.root) return;
    this.watch?.cancel();
    const root = this.watching = t.root;
    cx.spawn(async (cx) => {
      try {
        while (this.watching === root) {
          this.watch = watchFolder(root);
          const paths = await this.watch;
          if (this.watching !== root) return;
          const file = `${root}/${this.target?.path}`;
          if (paths.some((p) => p === root || p === file || /\/\.git\/index$/.test(p))) this.dirty = true;
        }
      } catch {}
    });
  }

  load(cx) {
    const t = this.target;
    if (!t) return;
    if (t.kind === "pullRequest") {
      const key = JSON.stringify([t.kind, t.root, t.on, t.path, t.rev, t.url]);
      this.apply(this.pullRequestRows(t), key === this.loadedKey);
      this.loadedKey = key; this.error = null;
      return;
    }
    if (this.loading) { this.again = true; return; }
    this.loading = true; this.dirty = false; this.again = false; this.lastLoad = Date.now();
    const key = this.loadedKey;
    cx.spawn(async (cx) => {
      try {
        const out = await this.read(t);
        if (this.target !== t) return;
        this.apply(out, key === JSON.stringify([t.kind, t.root, t.on, t.path, t.rev, t.url]));
        this.loadedKey = JSON.stringify([t.kind, t.root, t.on, t.path, t.rev, t.url]);
        this.error = null;
      } catch (e) {
        if (this.target === t) { this.error = tidy(e?.message ?? e); this.rows = []; this.hunks = []; this.head = null; }
      } finally {
        this.loading = false;
        if (this.again) this.load(cx);
        cx.notify();
      }
    });
  }

  // A pull request needs no reading: its details came with the target. Built synchronously,
  // because a load that never awaits finishes inside render, where its cx.notify() is lost.
  pullRequestRows(t) {
    const author = typeof t.author === "string" ? t.author : t.author?.login, lines = [];
    lines.push({ k: "meta", text: `${t.ref ?? `#${t.number}`}${author ? ` · ${author}` : ""}${t.isDraft ? " · Draft" : ""}` });
    lines.push({ k: "meta", text: `${t.headRefName} → ${t.baseRefName}` });
    if (t.updatedAt) {
      let when = t.updatedAt;
      try { when = new Date(t.updatedAt).toLocaleString(); } catch {}
      lines.push({ k: "dim", text: `Updated ${when}` });
    }
    const head = { title: t.title || `${t.term ?? "Pull Request"} ${t.ref ?? `#${t.number}`}`, lines, section: "Description", body: t.body, empty: "No description" };
    return { rows: [], hunks: [], head };
  }

  async read(t) {
    const git = async (args) => {
      const r = await exec("git", [...READ, ...args], { cwd: t.root, on: t.on });
      if (r.code !== 0) throw new Error(r.stderr || `git ${args[0]} failed`);
      return r.stdout;
    };
    const rows = [], hunks = [];
    if (t.kind === "file") {
      const status = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", t.path]);
      if (status.startsWith("??")) {
        const text = await readTextFile(`${t.root}/${t.path}`, { on: t.on }).catch(() => null);
        rows.push({ k: "section", text: "Untracked file" });
        if (text === null) rows.push({ k: "note", text: "Can't show this file (binary, over 1 MiB, or unreadable)" });
        else if (text.includes("\0")) rows.push({ k: "note", text: "Binary file" });
        else {
          const lines = text.replace(/\n$/, "").split("\n");
          lines.slice(0, MAX_ROWS).forEach((line, i) => rows.push({ k: "+", text: clip(untab(line)) || " ", b: i + 1, h: -1 }));
          if (lines.length > MAX_ROWS) rows.push({ k: "note", text: `… ${lines.length - MAX_ROWS} more lines` });
        }
        return { rows, hunks, untracked: true, staged: false, unstaged: true };
      }
      const [unstaged, staged] = await Promise.all([git(["diff", ...PATCH, "--", t.path]), git(["diff", "--cached", ...PATCH, "--", t.path])]);
      const u = parsePatch(unstaged), s = parsePatch(staged);
      const count = (files) => files.reduce((n, f) => n + f.hunks.length, 0);
      if (u.length) { rows.push({ k: "section", text: `Unstaged · ${count(u)} hunk${count(u) === 1 ? "" : "s"}` }); for (const f of u) this.fileRows(rows, hunks, f, "unstaged", false); }
      if (s.length) { rows.push({ k: "section", text: `Staged · ${count(s)} hunk${count(s) === 1 ? "" : "s"}` }); for (const f of s) this.fileRows(rows, hunks, f, "staged", false); }
      if (!rows.length) rows.push({ k: "note", text: status ? "No text changes" : "No changes: this file is clean" });
      return { rows, hunks, untracked: false, staged: s.length > 0, unstaged: u.length > 0 };
    }
    if (t.kind === "commit") {
      const [meta, patch] = await Promise.all([
        git(["show", "-s", "--no-show-signature", "--date=format-local:%a %d %b %Y %H:%M", "--format=%H%x00%an <%ae>%x00%ad%x00%D%x00%B", t.rev]),
        git(["show", "--format=", "--diff-merges=first-parent", ...PATCH, t.rev]),
      ]);
      const [hash, author, date, refs, body = ""] = meta.split("\0");
      const [subject, ...message] = body.replace(/\n+$/, "").split("\n");
      const lines = [{ k: "meta", text: author }, { k: "dim", text: `${hash.slice(0, 12)} · ${date}` }];
      if (refs) lines.push({ k: "dim", text: refs });
      const text = message.join("\n").trim();
      const head = { title: subject || "(no message)", lines, section: text ? "Message" : null, body: text };
      for (const f of parsePatch(patch)) this.fileRows(rows, hunks, f, null, true);
      return { rows, hunks, head };
    }
    if (t.kind === "pullRequest") return this.pullRequestRows(t);
    if (t.kind === "branch") return this.branchRows(t, git);
    let patch;
    try { patch = await git(["stash", "show", "-p", "--include-untracked", ...PATCH, t.rev]); }
    catch { patch = await git(["stash", "show", "-p", ...PATCH, t.rev]); }
    const head = { title: t.title || t.rev, lines: [{ k: "dim", text: t.rev }] };
    for (const f of parsePatch(patch)) this.fileRows(rows, hunks, f, null, true);
    return { rows, hunks, head };
  }

  // The ref a branch is compared with. Its pull request's base when it has one; else the remote's
  // default branch (origin's first); the default branch itself is compared with its upstream.
  async branchBase(t, git, upstream) {
    const ok = async (ref) => (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then(() => true, () => false));
    const remote = upstream?.split("/")[0] ?? "origin";
    const pr = t.pullRequest?.baseRefName;
    if (pr) for (const ref of [`${remote}/${pr}`, pr]) if (ref !== t.rev && (await ok(ref))) return ref;
    const heads = (await git(["for-each-ref", "--format=%(symref:short)", "refs/remotes/*/HEAD"]).catch(() => "")).split("\n").filter(Boolean);
    let def = heads.find((h) => h.startsWith("origin/")) ?? heads[0] ?? null;
    if (!def) for (const name of ["main", "master", "trunk"]) {
      const ref = (await ok(`origin/${name}`)) ? `origin/${name}` : (await ok(`refs/heads/${name}`)) ? name : null;
      if (ref) { def = ref; break; }
    }
    if (!def) return upstream;
    const defName = def.includes("/") && !(await ok(`refs/heads/${def}`)) ? def.slice(def.indexOf("/") + 1) : def;
    // A default branch with no upstream set still has the remote's copy to compare with.
    if (defName === t.rev) return upstream ?? (def !== t.rev ? def : null);
    return def;
  }

  async branchRows(t, git) {
    const ref = `refs/heads/${t.rev}`;
    const [track, tip] = await Promise.all([
      git(["for-each-ref", "--format=%(upstream:short)%00%(upstream:track,nobracket)", ref]),
      git(["log", "-1", "--no-show-signature", "--date=format-local:%a %d %b %Y %H:%M", "--format=%H%x00%an%x00%ad", ref, "--"]).catch(() => ""),
    ]);
    if (!tip.trim()) throw new Error(`Branch ${t.rev} no longer exists`);
    const [upstreamName = "", trackText = ""] = track.trim().split("\0"), gone = trackText === "gone";
    const upstream = upstreamName && !gone ? upstreamName : null;
    const [hash, author, date] = tip.trim().split("\0");
    const base = await this.branchBase(t, git, upstream);
    const lines = [], rows = [], hunks = [];
    const ahead = +(/ahead (\d+)/.exec(trackText)?.[1] ?? 0), behind = +(/behind (\d+)/.exec(trackText)?.[1] ?? 0);
    const counts = (a, b) => [a ? `${a} ahead` : "", b ? `${b} behind` : ""].filter(Boolean).join(", ") || "Up to date with";
    if (!upstreamName) lines.push({ k: "meta", text: "No upstream: not pushed" });
    else if (gone) lines.push({ k: "meta", text: `Upstream ${upstreamName} is gone` });
    else if (base !== upstream) lines.push({ k: "meta", text: `Tracks ${upstreamName}${ahead || behind ? ` · ↑${ahead} ↓${behind}` : " · up to date"}` });
    if (t.pullRequest) lines.push({ k: "meta", text: `${t.pullRequest.ref} · ${t.pullRequest.title}${t.pullRequest.isDraft ? " · Draft" : ""}` });
    if (!base) {
      lines.push({ k: "dim", text: `${hash.slice(0, 12)} · ${author} · ${date}${t.current ? " · checked out" : ""}` });
      rows.push({ k: "note", text: "Nothing to compare with: no default branch or upstream found" });
      return { rows, hunks, head: { title: t.rev, lines } };
    }
    const mergeBase = await git(["merge-base", base, ref]).then((o) => o.trim(), () => null);
    const [count, log] = await Promise.all([
      git(["rev-list", "--left-right", "--count", `${base}...${ref}`]),
      git(["log", "--no-show-signature", "-n", String(MAX_BRANCH_COMMITS + 1), "--format=%h%x09%s", `${base}..${ref}`, "--"]),
    ]);
    const [left, right] = count.trim().split(/\s+/).map(Number);
    lines.unshift({ k: "meta", text: `${counts(right, left)} ${base}` });
    lines.push({ k: "dim", text: `${hash.slice(0, 12)} · ${author} · ${date}${t.current ? " · checked out" : ""}` });
    const commits = log.split("\n").filter(Boolean).map((l) => l.split("\t"));
    const body = commits.slice(0, MAX_BRANCH_COMMITS).map(([h, ...s]) => `- \`${h}\` ${plain(s.join("\t"))}`)
      .concat(right > MAX_BRANCH_COMMITS ? [`- … ${right - MAX_BRANCH_COMMITS} more`] : []).join("\n");
    const head = { title: t.rev, lines, section: `Commits not on ${base}`, body, empty: `No commits beyond ${base}` };
    if (!mergeBase) { rows.push({ k: "note", text: `No common history with ${base}, so no diff` }); return { rows, hunks, head }; }
    for (const f of parsePatch(await git(["diff", ...PATCH, `${base}...${ref}`, "--"]))) this.fileRows(rows, hunks, f, null, true);
    return { rows, hunks, head };
  }

  fileRows(rows, hunks, file, sec, header) {
    if (rows.length > MAX_ROWS) return;
    if (header) rows.push({ k: "file", text: file.path, add: file.add, del: file.del });
    for (const note of file.notes) rows.push({ k: "dim", text: note });
    if (file.binary) rows.push({ k: "note", text: "Binary file changed" });
    for (const h of file.hunks) {
      const index = hunks.length, m = /^@@+ -(\d+)(?:,\d+)? \+(\d+)/.exec(h.header);
      let a = m ? +m[1] : 0, b = m ? +m[2] : 0;
      hunks.push({ sec, row: rows.length, end: rows.length, path: file.path, patch: hunkPatch(file, h) });
      rows.push({ k: "@", text: h.header, h: index });
      for (const line of h.lines) {
        const k = line[0], text = clip(untab(line.slice(1))) || " ";
        if (k === "+") rows.push({ k, text, b: b++, h: index });
        else if (k === "-") rows.push({ k, text, a: a++, h: index });
        else if (k === "\\") rows.push({ k, text: line, h: index });
        else rows.push({ k: " ", text, a: a++, b: b++, h: index });
      }
      hunks[index].end = rows.length - 1;
    }
  }

  // Puts the new rows in, keeping the cursor on the same hunk number in the same section.
  apply({ rows, hunks, head = null, ...flags }, same) {
    const old = this.hunks[this.sel], oldSec = old?.sec, oldIndex = old ? this.hunks.filter((h) => h.sec === oldSec).indexOf(old) : 0;
    this.rows = rows; this.hunks = hunks; this.head = head; this.flags = flags;
    this.longest = Math.max(0, ...rows.map((r) => r.text.length));
    this.gutterChars = Math.max(3, String(Math.max(0, ...rows.map((r) => Math.max(r.a ?? 0, r.b ?? 0)))).length);
    if (!hunks.length) { this.sel = -1; return; }
    if (same && old) {
      const inSec = hunks.filter((h) => h.sec === oldSec);
      const pick = inSec[Math.min(oldIndex, inSec.length - 1)] ?? hunks[Math.min(this.sel, hunks.length - 1)];
      this.sel = hunks.indexOf(pick);
    } else {
      this.sel = 0;
      this.list.scroll_to_item(0);
    }
  }

  // ---------- Actions ----------

  selectHunk(i, cx) {
    if (!this.hunks.length) return;
    this.sel = Math.max(0, Math.min(this.hunks.length - 1, i)); this.armed = false;
    this.reveal(this.hunks[this.sel]);
    cx.notify();
  }

  // Brings a hunk's header to the top, or shows as much of it as fits.
  reveal(h) {
    const size = settings().font_size, rh = rowHeight(size);
    const first = Math.floor(this.list.offset().y / rh), page = Math.max(1, Math.floor(this.list.viewport_size().height / rh));
    if (h.row < first) this.list.scroll_to_item(h.row);
    else if (h.row >= first + page) this.list.scroll_to_item(Math.min(this.rows.length - 1, h.row + page - 1));
    else if (h.end >= first + page) this.list.scroll_to_item(Math.min(h.end, h.row + page - 1));
  }

  page(by) {
    const size = settings().font_size, rh = rowHeight(size);
    const first = Math.floor(this.list.offset().y / rh), page = Math.max(1, Math.floor(this.list.viewport_size().height / rh));
    if (by > 0) this.list.scroll_to_item(Math.min(this.rows.length - 1, first + 2 * page - 1));
    else this.list.scroll_to_item(Math.max(0, first - page));
  }

  // With a patch, `args` is one git command or a list of them; each reads the patch on stdin,
  // and each runs only if the one before it succeeded.
  git(cx, label, args, patch) {
    const t = this.target;
    if (!t || this.busy) return;
    this.busy = label; this.note = null; this.armed = false;
    const script = applyScript(args);
    cx.spawn(async (cx) => {
      try {
        const r = patch === undefined
          ? await exec("env", ["GIT_TERMINAL_PROMPT=0", "git", ...args], { cwd: t.root, on: t.on })
          : await exec("sh", ["-c", script, "sh", patch], { cwd: t.root, on: t.on });
        if (r.code !== 0) throw new Error(r.stderr || r.stdout || `git ${args[0]} failed`);
      } catch (e) {
        this.note = tidy(e?.message ?? e);
      } finally {
        this.busy = null;
        this.touchSeen = Date.now(); setShared(TOUCH, this.touchSeen);
        this.load(cx); cx.notify();
      }
    });
    cx.notify();
  }

  toggleHunk(cx) {
    const h = this.hunks[this.sel];
    if (!h?.sec) return;
    if (h.sec === "unstaged") this.git(cx, "Staging hunk", HUNK.stage, h.patch);
    else this.git(cx, "Unstaging hunk", HUNK.unstage, h.patch);
  }

  discardHunk(cx) {
    const h = this.hunks[this.sel];
    if (!h?.sec) return;
    if (!this.armed) { this.armed = true; cx.notify(); return; }
    if (h.sec === "unstaged") this.git(cx, "Discarding hunk", HUNK.discardUnstaged, h.patch);
    // A staged hunk: HUNK.discardStaged checks the working tree first, then unstages and discards.
    else this.git(cx, "Discarding hunk", HUNK.discardStaged, h.patch);
  }

  toggleFile(cx) {
    const t = this.target, f = this.flags ?? {};
    if (t?.kind !== "file") return;
    if (f.unstaged) this.git(cx, "Staging file", ["add", "--", t.path]);
    else if (f.staged) this.git(cx, "Unstaging file", ["restore", "--staged", "--", t.path]);
  }

  otherSection(cx) {
    const h = this.hunks[this.sel];
    const next = this.hunks.findIndex((x) => x.sec && x.sec !== h?.sec);
    if (next >= 0) this.selectHunk(next, cx);
  }

  closePane() {
    const mine = panes().find((p) => p.tab === props()?.tab && p.mod === "git-diff" && p.focused) ?? panes().find((p) => p.tab === props()?.tab && p.mod === "git-diff");
    if (mine) run("pane.close", { pane: mine.pane });
  }

  onKey(e, cx) {
    const m = e.modifiers;
    if (m.platform || m.alt) return;
    const k = m.control ? e.keystroke : (e.key_char && e.key_char.trim() ? e.key_char : e.keystroke);
    const handled = {
      j: () => this.selectHunk(this.sel + 1, cx), down: () => this.selectHunk(this.sel + 1, cx), n: () => this.selectHunk(this.sel + 1, cx),
      k: () => this.selectHunk(this.sel - 1, cx), up: () => this.selectHunk(this.sel - 1, cx), N: () => this.selectHunk(this.sel - 1, cx),
      space: () => this.toggleHunk(cx), d: () => this.discardHunk(cx), a: () => this.toggleFile(cx),
      pagedown: () => this.page(1), "ctrl-d": () => this.page(1), pageup: () => this.page(-1), "ctrl-u": () => this.page(-1),
      home: () => this.list.scroll_to_item(0), g: () => this.list.scroll_to_item(0), end: () => this.list.scroll_to_bottom(), G: () => this.list.scroll_to_bottom(),
      R: () => this.load(cx), q: () => this.closePane(),
      escape: () => { if (this.armed || this.note) { this.armed = false; this.note = null; } else return false; },
    }[k];
    if (handled && handled() !== false) { cx.stop_propagation(); cx.notify(); }
  }

  // ---------- Drawing ----------

  render(cx) {
    const want = this.wanted();
    if (want && (!this.target || want.seq !== this.target.seq)) {
      // Another kind of target: drop the old header and rows, so "Loading…" shows, not the last one.
      if (want.kind !== this.target?.kind) { this.rows = []; this.hunks = []; this.head = null; this.sel = -1; }
      // The last target's error goes too: it isn't this one's.
      this.target = want; this.armed = false; this.note = null; this.error = null;
      this.watchRoot(want, cx); this.load(cx); this.nameSelf();
    }
    const touch = shared(TOUCH) ?? 0;
    if (touch !== this.touchSeen) { this.touchSeen = touch; this.dirty = true; }
    const t = theme(), size = settings().font_size;
    return v_flex().id("git-diff").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13).track_focus(this.handle).key_context("GitDiff")
      .on_mouse_down("left", (_e, cx) => { this.handle.focus(); cx.notify(); })
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_action("git-diff.other-section", (_e, cx) => { this.otherSection(cx); cx.notify(); })
      .child(this.bar(t))
      .child(this.target ? this.body(t, size) : v_flex().flex_1().items_center().justify_center().gap(6).text_color(t.dim)
        .child(icon("diff", 22, t.dim)).child("Pick a file, branch, commit, stash or pull request in the Git panel"));
  }

  bar(t) {
    const target = this.target, h = this.hunks[this.sel], f = this.flags ?? {};
    const chip = (id, label, hint, on, fn, danger) => h_flex().id(id).h(22).px(6).gap(4).flex_none().items_center().rounded(5).border_1().border_color(danger && this.armed ? t.ansi1 : t.border).text_size(11)
      .text_color(!on ? t.dim : danger ? t.ansi1 : t.muted)
      .when(on, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(danger ? t.ansi1 : t.foreground)))
      .on_mouse_down("left", stop).on_click((_e, cx) => { if (on) fn(cx); cx.notify(); })
      .when(Boolean(hint), (el) => el.child(div().text_size(10).text_color(t.dim).child(hint))).child(label);
    const kind = { file: "Working tree", branch: "Branch", commit: "Commit", stash: "Stash", pullRequest: target?.term ?? "Pull Request" }[target?.kind] ?? "Diff";
    const parts = target?.kind === "file" ? target.path.split("/") : null, name = parts ? parts.pop() : target?.title ?? "";
    const actionable = target?.kind === "file";
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(h_flex().h(34).px(10).gap(8).items_center()
        .child(div().flex_none().px(5).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(kind))
        .child(h_flex().flex_1().min_w(0).gap(6).items_center()
          .child(div().min_w(0).truncate().font_semibold().child(name || "Nothing selected"))
          .when(Boolean(parts?.length), (el) => el.child(div().min_w(0).flex_1().truncate().text_size(11).text_color(t.dim).child(parts.join("/")))))
        .when(Boolean(this.loading || this.busy), (el) => el.child(div().text_size(12).text_color(t.dim).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 80).child("⠋")))
        .when(this.hunks.length > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`${this.sel + 1}/${this.hunks.length}`)))
        .when(target?.kind !== "pullRequest", (el) => el.child(h_flex().id("gd-prev").size(22).flex_none().justify_center().items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
          .on_click((_e, cx) => this.selectHunk(this.sel - 1, cx)).child(icon("chevron-up", 13, t.muted))))
        .when(target?.kind !== "pullRequest", (el) => el.child(h_flex().id("gd-next").size(22).flex_none().justify_center().items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
          .on_click((_e, cx) => this.selectHunk(this.sel + 1, cx)).child(icon("chevron-down", 13, t.muted))))
        .child(h_flex().id("gd-close").size(22).flex_none().justify_center().items_center().rounded(5).cursor_pointer().hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
          .on_click(() => this.closePane()).child(icon("x", 13, t.muted))))
      .when(actionable, (el) => el.child(h_flex().px(10).pb(6).gap(4).items_center().flex_wrap()
        .child(chip("gd-hunk", h?.sec === "staged" ? "Unstage hunk" : "Stage hunk", "␣", Boolean(h?.sec), (cx) => this.toggleHunk(cx)))
        .child(chip("gd-discard", this.armed ? "Press d again to discard" : "Discard hunk", "d", Boolean(h?.sec), (cx) => this.discardHunk(cx), true))
        .child(chip("gd-file", f.unstaged ? "Stage file" : "Unstage file", "a", Boolean(f.unstaged || f.staged), (cx) => this.toggleFile(cx)))
        .when(this.hunks.some((x) => x.sec === "staged") && this.hunks.some((x) => x.sec === "unstaged"), (el) => el.child(chip("gd-other", "Staged ⇄ unstaged", "tab", true, (cx) => this.otherSection(cx))))))
      .when(Boolean(target?.link), (el) => el.child(h_flex().px(10).pb(6).gap(4).items_center()
        .child(chip("gd-open-web", target.link.label, "↗", Boolean(target.link.url), (cx) => cx.open_url(target.link.url)))))
      .when(Boolean(this.note || this.error), (el) => el.child(div().px(10).pb(6).text_size(11).text_color(t.ansi1).child(this.note || this.error)));
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 4; }

  row(r, i, t, size) {
    const height = rowHeight(size), sel = r.h !== undefined && r.h === this.sel && r.h >= 0;
    if (r.k === "section") return h_flex().w_full().h(height).flex_none().px(12).items_center().bg(t.raised).text_color(t.muted).font_semibold().child(r.text);
    if (r.k === "dim" || r.k === "note") return div().w_full().h(height).flex_none().px(12).truncate().text_color(t.dim).child(r.text);
    if (r.k === "file") return h_flex().w_full().h(height).flex_none().px(12).gap(10).items_center().bg(t.raised).border_t(1).border_color(t.border)
      .child(div().font_semibold().truncate().child(r.text)).child(div().text_color(t.ansi2).child(`+${r.add}`)).child(div().text_color(t.ansi1).child(`−${r.del}`));
    if (r.k === "@") return div().w_full().h(height).flex_none().px(12).truncate().border_l(3).border_color(sel ? t.accent : "#00000000")
      .bg(sel ? t.selected : t.surface).text_color(sel ? t.foreground : t.dim).child(r.text);
    const g = this.gutter(size);
    return h_flex().w_full().h(height).flex_none().gap(8).border_l(3).border_color(sel ? t.accent + "88" : "#00000000")
      .when(r.k === "+", (e) => e.bg(t.ansi2 + "1c")).when(r.k === "-", (e) => e.bg(t.ansi1 + "1c"))
      .child(div().w(g).flex_none().text_right().text_color(t.dim).child(r.a === undefined ? "" : String(r.a)))
      .child(div().w(g).flex_none().text_right().text_color(t.dim).child(r.b === undefined ? "" : String(r.b)))
      .child(div().w(10).flex_none().text_color(r.k === "+" ? t.ansi2 : r.k === "-" ? t.ansi1 : t.dim).child(r.k === " " ? "" : r.k === "\\" ? "" : r.k))
      .child(div().flex_1().min_w(0).truncate().text_color(r.k === "\\" ? t.dim : t.foreground).child(r.text));
  }

  // The header of a branch, pull request, commit or stash: a large title, its facts in the UI font, then
  // its description or message as Markdown. Raw HTML never renders (`raw_html(false)`): a pull
  // request's body is written by whoever opened it, so its HTML shows as text.
  header(t, head) {
    const ui = 13, height = rowHeight(ui), text = String(head.body ?? "").replace(/\r\n/g, "\n").trim();
    return v_flex().w_full().flex_none().text_size(ui)
      .child(div().w_full().h(40).flex_none().px(12).pt(12).text_size(19).line_height("26px").truncate().font_semibold().text_color(t.foreground).child(head.title))
      .children(head.lines.map((r) => div().w_full().h(height).flex_none().px(12).truncate().text_color(r.k === "dim" ? t.dim : t.muted).child(r.text)))
      .when(Boolean(head.section), (el) => el.child(h_flex().w_full().h(height).flex_none().mt(6).px(12).items_center().bg(t.raised).text_color(t.muted).font_semibold().child(head.section)))
      .when(Boolean(head.section), (el) => el.child(text
        ? div().w_full().px(12).pt(Math.round(height / 3)).pb(12).text_color(t.foreground)
          .child(TextView.markdown(`gd-md-${this.target?.seq}`, text).raw_html(false).selectable(true)
            .on_link_click((url, cx) => cx.open_url(url)))
        : div().w_full().h(height).px(12).flex_none().text_color(t.dim).child(head.empty ?? "")))
      .when(!head.section, (el) => el.pb(10));
  }

  body(t, size) {
    const head = this.head;
    // A pull request is all header: it scrolls as one.
    if (head && this.target?.kind === "pullRequest") return div().id("gd-head").flex_1().min_h(0).overflow_y_scrollbar().child(v_flex().w_full().pb(16).child(this.header(t, head)));
    const width = Math.max(300, this.longest * charWidth(size) + 2 * this.gutter(size) + 60);
    if (!this.rows.length && !head) return div().flex_1().p(12).text_color(this.error ? t.ansi1 : t.dim).child(this.error ?? (this.loading ? "Loading…" : "Nothing to show"));
    // A branch, commit or stash: its header above the diff, scrolling on its own when the message is long.
    const diff = !this.rows.length ? div().flex_1().p(12).text_color(t.dim).child("No file changes")
      : this.diffList(t, size, width);
    if (!head) return diff;
    return v_flex().flex_1().min_h(0)
      .child(div().id("gd-head").w_full().flex_none().max_h(260).overflow_y_scroll().border_b(1).border_color(t.border).child(this.header(t, head)))
      .child(diff);
  }

  diffList(t, size, width) {
    return div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
      .child(div().id("gd-x").size_full().overflow_x_scrollbar()
        .child(div().w_full().min_w(width).h_full()
          .child(v_virtual_list("gd-rows", this.rows.length, rowHeight(size), (i) => String(i),
            (range) => this.rows.slice(range.start, range.end).map((r, j) => this.row(r, range.start + j, t, size)))
            .track_scroll(this.list).size_full()
            .on_item_click((key, cx) => {
              const r = this.rows[Number(key)];
              if (r?.h !== undefined && r.h >= 0) { this.sel = r.h; this.armed = false; }
              this.handle.focus(); cx.notify();
            }))))
      .child(Scrollbar.vertical("gd-rows").viewport_from_layout().absolute().inset_0());
  }
}
