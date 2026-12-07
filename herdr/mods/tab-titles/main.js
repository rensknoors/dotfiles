import { View, div } from "gpui-kit";
import { spaces, panes, run, home } from "herdr";

const MAX = 20;

function shorten(text) {
  let out = "";
  for (const word of text.split(/\s+/)) {
    const next = out ? `${out} ${word}` : word;
    if (next.length > MAX) { if (!out) out = word.slice(0, MAX - 1) + "…"; break; }
    out = next;
  }
  return out;
}

// An agent's terminal title is its summary of the conversation. Drop status glyphs
// (✳, spinners) and ignore bare program names, which mean "no summary yet".
function conversationTitle(p) {
  const text = p.title.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  if (!text || text.toLowerCase() === (p.program?.name ?? "").toLowerCase()) return null;
  return shorten(text);
}

// Without an agent: the folder name of the first terminal ("~" at home).
function folderTitle(p, home) {
  const cwd = (p.cwd ?? "").replace(/\/+$/, "");
  if (!cwd || cwd === home) return "~";
  const base = cwd.split("/").pop();
  return base.length > MAX ? base.slice(0, MAX - 1) + "…" : base;
}

function titleFor(tab, home) {
  const terms = panes().filter((x) => x.tab === tab.id && x.terminal);
  const agent = terms.find((x) => x.app);
  const fromAgent = agent && conversationTitle(agent);
  if (fromAgent) return fromAgent;
  const first = terms.find((x) => x.cwd);
  return first ? folderTitle(first, home) : null;
}

// Names tabs nobody named themselves, and keeps them in sync with the conversation
// (or folder). A tab renamed by hand no longer matches what we set, so it is left alone.
export default class TabTitles extends View {
  init(_props, cx) {
    this.auto = JSON.parse(localStorage.getItem("auto") ?? "{}");
    cx.timer.every(2000, () => this.sync());
    this.sync();
  }

  sync() {
    const h = home().replace(/\/+$/, "");
    const live = new Set();
    for (const s of spaces()) {
      for (const t of s.tabs) {
        live.add(t.id);
        const ours = this.auto[t.id];
        if (t.named && t.name !== ours) { delete this.auto[t.id]; continue; }
        const want = titleFor(t, h);
        if (!want || want === t.name) continue;
        run("tab.rename", { id: t.id, name: want });
        this.auto[t.id] = want;
      }
    }
    for (const id of Object.keys(this.auto)) if (!live.has(id)) delete this.auto[id];
    localStorage.setItem("auto", JSON.stringify(this.auto));
  }

  render() { return div().size_full(); }
}
