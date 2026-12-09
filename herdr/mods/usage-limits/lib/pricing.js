// What a session's tokens would cost at API list prices. Pure: no Herdr imports.
//
// Prices are US$ per million tokens, standard tier, taken by hand from
//   Claude: platform.claude.com pricing (as of 2026-11-03)
//   OpenAI: developers.openai.com/api/docs/pricing (as of 2026-12-09)
// Update them here when the lists change; a model not listed is shown as unpriced, never guessed.
//
// in: input, out: output, cr: cache read. Claude cache writes are 1.25× input (5-minute) and
// 2× input (1-hour). long: the rates once a request's prompt passes the long-context step
// (the helper decides per request: Claude 100k, Codex 272k). fast: multiplier for fast mode.

export const PRICES_AS_OF = "2026-12-09";

const CLAUDE = {
  "claude-fable-5-2": { in: 8, out: 40, cr: 0.2, fast: 2 },
  "claude-mythos-5-2": { in: 8, out: 40, cr: 0.2, fast: 2 },
  "claude-fable-5-1": { in: 10, out: 50, cr: 0.25 },
  "claude-mythos-5-1": { in: 10, out: 50, cr: 0.25 },
  "claude-fable-5": { in: 10, out: 50, cr: 1 },
  "claude-mythos-5": { in: 10, out: 50, cr: 1 },
  "claude-opus-5-5": { in: 4, out: 20, cr: 0.2, fast: 2 },
  "claude-opus-5": { in: 5, out: 25, cr: 0.5, fast: 2 },
  "claude-opus-4-8": { in: 5, out: 25, cr: 0.5 },
  "claude-opus-4-7": { in: 5, out: 25, cr: 0.5 },
  "claude-opus-4-6": { in: 5, out: 25, cr: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cr: 0.1 },
  "claude-sonnet-5": { in: 2, out: 10, cr: 0.2 },
  "claude-sonnet-4-6": { in: 3, out: 15, cr: 0.3 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cr: 0.01, long: { in: 0.5, out: 2.5, cr: 0.05 } },
  "claude-haiku-4-5": { in: 1, out: 5, cr: 0.1 },
};

const OPENAI = {
  "gpt-5.6-sol": { in: 5, out: 30, cr: 0.5, long: { in: 10, out: 45, cr: 1 } },
  "gpt-5.6-terra": { in: 2, out: 12, cr: 0.2, long: { in: 4, out: 18, cr: 0.4 } },
  "gpt-5.6-luna": { in: 0.2, out: 1.2, cr: 0.02, long: { in: 0.4, out: 1.8, cr: 0.04 } },
  "gpt-5.5": { in: 5, out: 30, cr: 0.5, long: { in: 10, out: 45, cr: 1 } },
  "gpt-5.4": { in: 2.5, out: 15, cr: 0.25, long: { in: 5, out: 22.5, cr: 0.5 } },
  "gpt-5.4-mini": { in: 0.75, out: 4.5, cr: 0.075 },
  "gpt-5.4-nano": { in: 0.2, out: 1.25, cr: 0.02 },
  "gpt-5.3-codex": { in: 1.75, out: 14, cr: 0.175 },
  "gpt-5.2": { in: 1.75, out: 14, cr: 0.175 },
  "gpt-5.1": { in: 1.25, out: 10, cr: 0.125 },
  "gpt-5": { in: 1.25, out: 10, cr: 0.125 },
  "gpt-5-mini": { in: 0.25, out: 2, cr: 0.025 },
  "gpt-5-nano": { in: 0.05, out: 0.4, cr: 0.005 },
};

const TABLE = { ...CLAUDE, ...OPENAI };

// "claude-opus-5-5[1m]" and "claude-haiku-4-5-20251001" are priced as their base model;
// "gpt-5.2-codex" as "gpt-5.2" when it has no row of its own.
export function priceOf(model) {
  const m = String(model ?? "").toLowerCase().replace(/\[.*\]$/, "").replace(/-\d{8}$/, "");
  return TABLE[m] ?? TABLE[m.replace(/-codex(-.*)?$/, "")] ?? null;
}

// One use line's cost in US$, or null when its model has no price.
export function useCost(u) {
  const p = priceOf(u.model);
  if (!p) return null;
  const r = u.long && p.long ? p.long : p;
  const x = u.speed === "fast" ? p.fast ?? 1 : 1;
  const usd = u.in * r.in + u.cw5 * r.in * 1.25 + u.cw1h * r.in * 2 + u.cr * r.cr + u.out * r.out;
  return (usd * x) / 1e6;
}

// Cost: { usd, unpriced: [model] } for a session's use lines, or null when there are none.
export function sessionCost(uses) {
  if (!uses?.length) return null;
  let usd = 0;
  const unpriced = new Set();
  for (const u of uses) {
    const c = useCost(u);
    if (c == null) unpriced.add(u.model);
    else usd += c;
  }
  return { usd, unpriced: [...unpriced].sort() };
}
