// local: a file of my own. My open pull requests by Jira key, for the ticket rows: one GitHub search
// over all repos. A PR belongs to the keys in its branch and title, in either case
// (`feature/MERLIN-679-…`, `feat/merlin-286-…`, "feat(MERLIN-679): …").
import { exec, home } from "herdr";

const QUERY = `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes { ... on PullRequest {
  number title url isDraft headRefName repository { name } } } } }`;

// Jira key -> its PRs, by repo, oldest first.
export function byTicket(nodes) {
  const out = {};
  const sorted = [...nodes].sort((a, b) => a.repository.name.localeCompare(b.repository.name) || a.number - b.number);
  for (const pr of sorted) {
    const keys = `${pr.headRefName} ${pr.title}`.toUpperCase().match(/\b[A-Z][A-Z0-9]*-\d+\b/g) ?? [];
    for (const key of new Set(keys)) {
      (out[key] ??= []).push({ number: pr.number, title: pr.title, url: pr.url, draft: pr.isDraft, repo: pr.repository.name });
    }
  }
  return out;
}

// Rejects when GitHub can't be asked (offline, gh missing or logged out).
export async function openPrs() {
  const r = await exec("gh", ["api", "graphql", "-f", "q=is:pr is:open author:@me", "-f", `query=${QUERY}`], { cwd: home() });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 200));
  return byTicket(JSON.parse(r.stdout).data.search.nodes);
}
