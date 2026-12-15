// Ticket title: names each tab "<ticket number> · <what its agent is on>", e.g. "289 · PR 77 feedback".
//
// The ticket is the issue key of the agent's own checkout, without its project prefix
// (lookup.sh): a worktree's branch, the branch branch-handover.sh noted when it detached
// the worktree, or the worktree's folder name. Never the shell's folder or a branch the
// main checkout borrowed from a worktree: both belong to other agents.
// The summary is the agent's terminal title, which Claude Code keeps as a short topic
// of the conversation, so no model call is made here. agy sets no terminal title; it
// reports its conversation title as its status message instead.
//
// It draws nothing: it sits in the layout as a floating block only to stay running.
// A name the person gave a tab stays; "" (tab.rename) hands the tab back to this mod.
import { View, div } from "gpui-kit";
import {
  appHome, checking, exec, hc, machines, panes, readTextFile, run, setShared, shared, spaces, terminals,
} from "herdr";

const OWNED = "ticket-title.names"; // tab id → the name this mod gave it
const KEY = /\b[A-Z][A-Z0-9]+-(\d+)\b/;
const KEYS = new RegExp(KEY.source, "g");
const MAX = 32;
const REFRESH_MS = 30_000; // a checkout's branch also changes between turns

const ticketIn = (text) => text?.match(KEY)?.[1] ?? null;

function summary(pane, message, ticket) {
  // Agents lead their title with a status glyph. Without a title the pane shows the
  // terminal's address.
  let text = (pane.title ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (text === pane.terminal) text = "";
  text ||= message;
  if (!text || text === pane.program?.name || /^[~/]/.test(text)) return "";
  text = text.replace(KEYS, "$1");
  if (ticket) text = text.replace(new RegExp(`^${ticket}\\b[\\s:·›–-]*`), "");
  if (text.length <= MAX) return text;
  const cut = text.slice(0, MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export default class TicketTitle extends View {
  init(_props, cx) {
    this.key = {}; // terminal → text holding its ticket key (lookup.sh)
    this.checked = {}; // terminal → when it was last looked up
    this.status = {};
    this.looking = {};
    if (!checking()) cx.timer.every(REFRESH_MS, () => cx.notify());
  }

  // A pane reports the branch of its shell's folder, which isn't always where its agent
  // works (`cd repo && claude` in one line, EnterWorktree), so lookup.sh finds the agent's
  // own checkout from both folders.
  lookup(terminal, machine, cx) {
    if (this.looking[terminal]) return;
    this.looking[terminal] = true;
    this.checked[terminal] = Date.now();
    cx.spawn(async (cx) => {
      let key = this.key[terminal] ?? "";
      try {
        this.script ??= await readTextFile(`${appHome()}/mods/ticket-title/lookup.sh`);
        const info = JSON.parse((await hc(["get", terminal])).stdout);
        const args = [info.cwd ?? "", info.foreground?.cwd ?? ""];
        const out = await exec("sh", ["-c", this.script, "ticket-title", ...args], { on: machine });
        const line = out.stdout.trim();
        if (line.startsWith("key=")) key = line.slice(4);
      } catch (e) {
        console.error(`ticket-title: ${e?.message ?? e}`);
      }
      delete this.looking[terminal];
      if (this.key[terminal] !== key) {
        this.key[terminal] = key;
        cx.notify();
      }
    });
  }

  name(tab, space, all, messages, cx) {
    const agent = all.find((p) => p.tab === tab.id && p.terminal && p.status);
    if (!agent) return "";
    const t = agent.terminal;

    const before = this.status[t];
    this.status[t] = agent.status;
    const turnEnded = before === "working" && agent.status !== "working";
    const stale = Date.now() - (this.checked[t] ?? 0) >= REFRESH_MS;
    if (stale || turnEnded) this.lookup(t, space.machine, cx);

    const message = messages.get(t) ?? "";
    const ticket = ticketIn(this.key[t]) ?? ticketIn(agent.title) ?? ticketIn(message);
    return [ticket, summary(agent, message, ticket)].filter(Boolean).join(" · ");
  }

  render(cx) {
    if (checking()) return div();

    const owned = shared(OWNED) ?? {};
    const next = {};
    const all = panes();
    const messages = new Map(terminals().map((k) => [k.address, (k.report?.msg ?? k.status?.msg ?? "").trim()]));
    const seen = new Set();

    for (const space of spaces()) {
      for (const tab of space.tabs) {
        seen.add(tab.id);
        const mine = owned[tab.id];
        if (tab.named && tab.name !== mine) continue;

        const name = this.name(tab, space, all, messages, cx);
        if (name) next[tab.id] = name;
        if (name !== (mine ?? "")) run("tab.rename", { id: tab.id, name });
      }
    }

    // A machine still loading hasn't listed its tabs yet: keep what was given to them.
    if (machines().some((m) => m.layout === "loading")) {
      for (const [id, name] of Object.entries(owned)) if (!seen.has(id)) next[id] = name;
    }
    if (JSON.stringify(next) !== JSON.stringify(owned)) setShared(OWNED, next);

    return div();
  }
}
