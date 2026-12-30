// local: a file of my own. A short label for a ticket's subject, for the narrow sidebar: "Bring the
// field details panel up to the prototype" → "Field details panel". Haiku writes it through the
// `claude` CLI, without tools, settings or a saved session. main.js asks once per subject.
import { exec, home } from "herdr";

export const MAX_WORDS = 5;
const words = (s) => s.split(/\s+/).filter(Boolean).length;

const SYSTEM = `You label tickets for a narrow sidebar. The user sends one ticket title. Reply with the shortest label that reminds a developer what the ticket is about: 2 or 3 words, never more than ${MAX_WORDS}. Name the part of the app that changes, as a natural noun phrase; add what happens to it only when the part alone says too little. Leave out articles, where it sits, how it is done, and words like "designed", "prototype" or "simplified". Keep product names as written. Sentence case, no quotes, no final period. Reply with the label only.

The new Date picker in the booking form => Date picker
Bring the invoice screen up to the design => Invoice screen
Customer list shows no loading or error state => Customer list loading and errors
Remove a user from the team page => Delete user
Ask before closing an unsaved draft => Unsaved draft warning`;

async function ask(prompt) {
  const r = await exec("claude", ["-p", "--model", "haiku", "--safe-mode", "--tools", "", "--no-session-persistence",
    "--system-prompt", SYSTEM, prompt], { cwd: home(), timeout: 60_000 });
  const text = r.stdout.trim();
  if (r.code !== 0 || !text || text.includes("\n")) throw new Error((r.stderr || text || `exit ${r.code}`).slice(0, 200));
  return text;
}

// Rejects when Claude can't be asked or won't keep it short.
export async function shortLabel(subject) {
  if (words(subject) <= 3) return subject;
  let label = await ask(`Title: ${subject}`);
  for (let tries = 0; words(label) > MAX_WORDS && tries < 2; tries++) {
    label = await ask(`Title: ${subject}\n"${label}" has ${words(label)} words, too long. Give a label of at most ${MAX_WORDS - 1} words.`);
  }
  if (words(label) > MAX_WORDS) throw new Error(`still too long: ${label}`);
  return label;
}
