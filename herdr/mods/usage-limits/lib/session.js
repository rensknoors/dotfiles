// The session in the focused terminal, as plain data. Pure: no Herdr imports.
import { level, tokens, usd } from "./format.js";
import { isOnBar } from "./prefs.js";
import { sessionCost } from "./pricing.js";

const fields = (line) => Object.fromEntries(line.trim().split(/\s+/).map((kv) => kv.split("=")));
const count = (f, k) => (/^\d+$/.test(f[k] ?? "") ? Number(f[k]) : null);

// A "use" line: one model's tokens over the whole session (see helpers/session.sh).
function parseUse(line) {
  const f = fields(line.slice(4));
  const n = (k) => count(f, k) ?? 0;
  if (!f.model) return null;
  return {
    model: f.model, speed: f.speed === "fast" ? "fast" : "std", long: f.long === "1",
    in: n("in"), cw5: n("cw5"), cw1h: n("cw1h"), cr: n("cr"), out: n("out"),
  };
}

// Session: { app, tokens, window|null, calls, compactions|null, last: { trigger, pre, post }|null,
//            uses: [Use] }
// compactions is null where the agent's log isn't known to record them, which is not 0.
export function parseSession(text, app) {
  const lines = (text ?? "").trim().split("\n");
  const f = fields(lines[0]);
  const n = (k) => count(f, k);
  if (!n("tokens")) return null;
  return {
    app,
    tokens: n("tokens"),
    window: n("window") || null,
    calls: n("calls") ?? 0,
    compactions: n("compactions"),
    last: f.lastTrigger ? { trigger: f.lastTrigger, pre: n("lastPre"), post: n("lastPost") } : null,
    uses: lines.slice(1).filter((l) => l.startsWith("use ")).map(parseUse).filter(Boolean),
  };
}

const percent = (s) => Math.round((s.tokens / s.window) * 100);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function context(s) {
  if (!s.window) return { text: tokens(s.tokens), detail: null, fill: null, level: "ok" };
  const p = percent(s);
  return { text: `${p}%`, detail: `${tokens(s.tokens)} of ${tokens(s.window)}`, fill: Math.min(1, s.tokens / s.window), level: level(p) };
}

// { text: "≈ $4.12", brief: "$4.12", detail } or null when the log has nothing to price.
// A model without a price makes the sum a floor ("≥"), and the detail names it.
export function costView(s) {
  const c = sessionCost(s?.uses);
  if (!c) return null;
  const missing = c.unpriced.length ? `no price for ${c.unpriced.join(", ")}` : null;
  if (missing && c.usd === 0) return { text: "—", brief: null, detail: missing };
  return { text: `${missing ? "≥" : "≈"} ${usd(c.usd)}`, brief: `${missing ? "≥" : ""}${usd(c.usd)}`, detail: missing };
}

export function sessionView(s, title) {
  if (!s) return null;
  return {
    title,
    context: context(s),
    cost: costView(s),
    calls: plural(s.calls, "call"),
    compactions: s.compactions != null ? plural(s.compactions, "compaction") : null,
    last: s.last ? `last: ${s.last.trigger}, ${tokens(s.last.pre)} → ${tokens(s.last.post)}` : null,
  };
}

export function sessionOnBar(s, prefs) {
  if (!s) return [];
  const c = context(s);
  const cost = costView(s);
  return [
    { id: "context", text: `ctx ${c.text}`, level: c.level },
    { id: "calls", text: `⇄ ${s.calls}`, level: "ok" },
    s.compactions != null ? { id: "compactions", text: `▼ ${s.compactions}`, level: "ok" } : null,
    cost?.brief ? { id: "cost", text: cost.brief, level: "ok" } : null,
  ].filter((n) => n && isOnBar(prefs, n.id));
}
