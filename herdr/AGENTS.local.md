# My Herdr setup

## Herdr Roundup mods

Seven mods come from https://github.com/carstenlucke/herdr-roundup, installed one by one into my own
layout `my-main`, not as Roundup's whole layout:

| Mod | Role in `my-main` | Local changes |
|---|---|---|
| `roundup-spaces` | `spaces` block (replaced `my-spaces`) | yes, see below |
| `roundup-tabs` | `tabs` block, `props: {pr: 3}` (replaced `my-tabs`) | yes, see below |
| `roundup-pane` | pane header and root `terminal_menu` (replaced shipped `pane`) | none |
| `roundup-files` | `files` block in `panel-body` (replaced shipped `files`) | none |
| `roundup-preview` | opened by `roundup-files` | yes, see below |
| `roundup-confirm` | close prompt for `roundup-tabs` / `roundup-pane` | none |
| `roundup-menu` | space right-click menu for `roundup-spaces` | none |

Installed from commit `13ff3e96ea3201b290010158db84a4cfc73f158e` (layout version `0.11.0-beta.3`).
This commit is the merge base for the next update.

Left out: Roundup's layout `Herdr-Roundup`, `roundup-workspace-chrome` (its update check), and
`roundup-agents`. The Agents block stays my own `my-agents`. The agent integrations
(`scripts/agent-integrations.sh`) are not switched on. `my-spaces` (with its agent-branches list,
`work.js`) is retired on purpose. It stays on disk, outside the layout.

`keys.json` has a `layout:my-main` section from Roundup: `cmd-w` → `roundup-tabs.close`,
`cmd-shift-w` → `roundup-tabs.close-pane`.

### Local changes

Every local change in a Roundup mod carries a `// local:` comment on the line above it.
`grep -rn "// local:" mods/roundup-*` lists them all. Expect exactly these:

- `roundup-tabs/main.js`, the bar's root `h_flex`: right padding from `props()?.pr ?? 10` instead of
  `.px(10)`, because `my-main` puts the skillshare and claude-context toggles right of the bar.
- `roundup-tabs/main.js`, the Changes panel button: labelled `"Git"` with icon
  `mods/git/icons/branch.svg`, because that panel is Git In Changes (mod `git`, see below).
- `roundup-pane/main.js`, the header: `programInk` copied from Herdr's `sheet-pane`. On a program's
  background (`my-main` sets `program_background` on the header) it draws no fill of its own and
  uses black/white ink. There's no line under the header either.
- `roundup-preview/monospace.js`, a new file of my own: the Monospace syntax palette, copied from
  my old `git-diff/highlight.js`, which is gone now (`git-diff` is Git In Changes' diff pane). The
  palette lives only here.
- `roundup-preview/viewers/text.js`, `codeState`: the editor's `syntax` comes from `editorSyntax()`
  (Monospace) instead of the theme's ANSI colors, so previews look like my old Git diff pane.
- `roundup-preview/viewers/json.js`, the tree's `render`: values and keys in the Monospace palette
  instead of ANSI colors.
- `roundup-menu/main.js`, the `"worktree"` action opens `my-worktree` instead of shipped `worktree`
  (see Worktrees below).
- `roundup-tabs/main.js`, the `+` button opens `my-new-menu` instead of shipped `new-menu` (see
  Worktrees below).
- `roundup-spaces/main.js`, `ordered()` (two markers): a named space in a repo's main checkout goes
  on that repo's card like a worktree, under the card's first space there (`heads`). Upstream gives
  such a space a row of its own. It's for a TraXwise orchestrator per ticket: `scripts/start-task.sh`
  in `~/repos/traxwise` opens a space named after the key (`MERLIN-260`) in the main folder, which
  then sits under `Orchestrator`, as the ticket's worker spaces sit under `merlin-web` and `merlin-api`.
- `roundup-spaces/main.js` (`TICKET`, `subjects`, `subjectKey`, `readSubject`, `subjectLine`, and their
  uses in `checkNew`, `check` and `row`) and `ticketSubject` in `space-text.js`: a space named after a
  Jira key shows the ticket's subject under its name, with the whole text as tooltip, instead of the
  git line, which is the same for every ticket hub. The subject is the heading of
  `tasks/<KEY>/plan.md` in the repo's main checkout, written by the hub's `plan-task` skill. Without a
  plan the row keeps its git line.
- `roundup-spaces/label.js`, a new file of my own, with `shorten`, `labels` and `asked` in `main.js`:
  the row shows the subject as a label of at most 5 words, as short as possible ("Field details
  panel"). Haiku writes it (`claude -p`, no tools or saved session), once per subject; it is kept in
  the mod's `localStorage` (`ticket.labels`). Until it's there, or when Claude can't be asked, the row
  shows the whole subject. To change the style, edit the prompt and rename the storage key.
- `roundup-spaces/prs.js` and `pull-request.svg` (copied from `git`), new files of my own, with
  `refreshPrs` and `prLinks` in `main.js`: after its label a ticket row shows my open PRs for that
  key, in any repo (green, gray for a draft, a click opens it). A PR belongs to the keys in its
  branch and title. One `gh api graphql` search (network) a minute, only while a ticket space exists
  and the window shows.
- `roundup-spaces/main.js` (`crewBadge`, two markers) and `badge()` in `space-text.js` (`dots`, `more`,
  `MAX_DOTS`): the agents badge is always gray, with the robot and a dot per agent in its status color,
  most urgent first, in columns of two, then `+n` past 6. Upstream shows a number and colors the whole
  badge after the most urgent agent, so one done and one working read as "2 done". Keep one form for
  every case: mixing it with upstream's badge looked inconsistent.

Record any new local change here, and mark it with a `// local:` comment in the code.

### Updating

Roundup's own `scripts/sync.sh` and its "update with an agent" brief replace each mod folder
whole (`rsync --delete`), and so would erase the local changes. Update as a three-way merge instead:

1. Clone the new release tag into a new, empty folder in a scratch location.
2. For each mod in the table: diff upstream from the recorded commit to the new tag
   (`git diff <commit> <tag> -- mods/<mod>`), and apply that diff to the live mod.
3. Pairs stay byte-identical: `open-file.js` and `paths.js` in `roundup-files` and
   `roundup-preview`, and `close.js` and `menu.js` in `roundup-tabs` and `roundup-pane`.
4. If the new release makes these mods use another `roundup-*` mod or a new key, add it and record
   it in the table.
5. Done when every `// local:` change listed above is still present and `herdr-app check` passes
   for each `roundup-*` mod. `herdr-app status` must also show no errors.
6. Record the new commit above, then run `~/repos/dotfiles/herdr/sync.sh sync`.

## Worktrees

New worktrees go inside their repo, at `<main checkout>/.claude/worktrees/<folder>`, not in
`~/.herdr/worktrees/<repo>/`. That's where `~/.claude/hooks/branch-handover.sh` looks: it detaches
a worktree's branch while its Claude session is idle so the main folder can check it out, and
skips worktrees anywhere else. The `worktrees.directory` setting can't express this (it's one
folder for all repos), so it's a code change in clones of two shipped mods:

| Mod | Clone of | Change |
|---|---|---|
| `my-worktree` | `worktree` | `create()` puts the checkout in `checkoutsRoot(repo)`, in a folder named after the branch's Jira key (`feature/MERLIN-515-subject` → `MERLIN-515`; `ticket()`, capitals at the start of a segment), or after the whole branch when it has none or that folder is taken (`folderFor()`); it adds `/.claude/worktrees/` to the repo's `.git/info/exclude` when no ignore rule covers it; `worktrees.directory` is no longer read |
| `my-new-menu` | `new-menu` | its New worktree and Open worktree rows open `my-worktree` |

`roundup-menu` and `roundup-tabs` point at the clones (their `// local:` changes above). When Herdr
updates the shipped `worktree` or `new-menu`, diff the shipped mod against the version the clone
was made from and carry the changes over by hand.

## Git In Changes

The `changes` block in `my-main` is `{"mod": "git"}` from https://github.com/arvi/herdr-mod-git-in-changes
(folder `herdr/git-in-changes`): a lazygit-style git panel. It replaced my own `my-changes` panel,
which was deleted together with `git-branch-menu` and my old `git-diff` (they live on in the
dotfiles git history).

| Mod | Role |
|---|---|
| `git` | the panel in `panel-body` > `changes` |
| `git-diff` | diff pane, split right of the terminal |
| `git-open` | `cmd-shift-g` popup that opens and focuses the panel |
| `changes-mode` | palette dialog "Changes: Default or Improved…" (switches the block between `git` and shipped `changes`) |

Installed from commit `33c233c0cd736870bf039bc11b57654f63f54a34`. This commit is the merge base
for the next update.
`keys.json` has `cmd-shift-g` → `mod.open {name: "git-open"}` in `global`.

Runs `git`, `gh pr list` (network) and `sh` (hash copy via `pbcopy`).

### Local changes

Lazygit is removed on purpose; I don't want it.
Each change in code carries a `// local:` comment, so `grep -rn "// local:" mods/git` lists
them. Expect exactly these, all in `git/main.js`:

- `SECTIONS`: no Commits section (I never use it; the Graph covers it), keys `1`–`5` instead of
  `2`–`7`, and each section has an `icon` and a theme `color`: Files `file-diff` `ansi2`, Branches
  `branch` `ansi4`, Stash `archive` `ansi5`, Pull Requests `pull-request` `ansi3`, Graph
  `git-graph` `ansi6`. The icons `file-diff.svg`, `archive.svg` and `git-graph.svg` are mine,
  drawn from Lucide like the rest.
- `sectionHeader`: draws `s.icon` in `t[s.color]` for every section (upstream: only Pull Requests).
- the Branches `enter` action is "Graph" (shows the branch in the Graph) instead of "Log", which
  opened the Commits section. The commits data and the `logRef` code are left in place, unused.
- folding: clicking the open section's header, or pressing its number, closes it (`this.folded`),
  so all sections can be closed. `goSection` opens it again, the move keys unfold first, and while
  folded the action bar shows only Keys and section actions don't run. Spread over `goSection`,
  `key`, `body`, `sectionHeader`'s `on_click` and `strip`.
- `body` is rewritten so sections open and close with a 200ms `ease-out` height transition. A
  transition needs fixed heights, so `body` measures itself (`on_size_change` → `this.bodyH`) and
  the open section's list gets `bodyH − SECTION_HEAD × sections` (`SECTION_HEAD = 30`, also the
  header's `h`). Each section is its header plus a clipped `git-fold-<id>` box animating between
  0 and that height; the section that just closed (`lastOpen`) keeps its rows while it shrinks.
  Headers stay aligned to the top: aligning them to the bottom made the animation jump.
  During a switch the opening section's wrapper also has `flex_grow(1)`, and the opening and
  closing wrappers `flex_shrink(1)`, `min_h(SECTION_HEAD)`, clipped: two transitions drift (start
  a frame apart, a switch mid-animation, the action bar changing height so `bodyH` arrives a frame
  late), and without this the headers below would jump. No grow when unfolding with nothing
  closing (`lastOpen` null), or it would fill at once instead of animating.
- `sectionHeader`'s chevron turns from right to down (and back) in 200ms, in step with the fold.
  Herdr animates opacity, size and position, not rotation, so it steps through my icons
  `icons/chevron-turn-<0|15|…|90>.svg` (the Lucide chevron-right path rotated). `body` calls
  `turnChevrons(open, closed)` when the open section changes; `chevronAngle` picks the frame with
  a cubic ease-out (`TURN_MS = 200`). A 16ms timer redraws only while a turn runs, then stops
  (skipped under `checking()`). The color still snaps: `foreground` open, `dim` closed.
- `helpView`: no Commits group, keys `1–5`, `4` and `5`, Branches `⏎` "Show it in the Graph".
- the `lazygit()` method is gone;
- the `"L"` case in the panel's key handler is gone;
- the Lazygit button in the header's `buttons()` is gone (and `icons/terminal.svg`, which only it used);
- the `["L", "Open lazygit in a pane"]` entry in `helpView`'s Anywhere group is gone.

One change without comments, because it touches too many lines: every `text_size` below 12 is
1px bigger in `git/main.js`, `git-diff/main.js` and `changes-mode/main.js` (10 → 11, 10.5 → 11.5,
11 → 12). After merging an update, redo it on the new upstream lines:
`sed -i '' -E 's/text_size\(11\)/text_size(12)/g; s/text_size\(10\.5\)/text_size(11.5)/g; s/text_size\(10\)/text_size(11)/g'`
on those files, applied once to upstream text only (not to lines already bumped).

The palette `words` in `git/mod.json` and the "lazygit-style" comments still say lazygit; that's
only search words and descriptions.

### Updating

Don't copy the mod folders over the live ones: that brings lazygit back. Clone the new commit into
an empty scratch folder, apply `git diff <recorded commit> <new commit> -- herdr/git-in-changes/mods/<mod>`
to each of the four live mods, and re-remove any new lazygit code and redo the font bump. Done when every `// local:`
change above is still there, `herdr-app check` passes for all four mods and `herdr-app status`
shows no errors. Record the new commit above, then run `~/repos/dotfiles/herdr/sync.sh sync`.

## Usage limits: API cost

`usage-limits` (my own mod, the status bar's limits) also shows what the focused agent's session
would cost at API list prices: an "API price" row under "This session" in the hover panel, and a
`Cost` number on the bar when ticked under ⚙ → This session (off by default). It's an
API-equivalent estimate; my plans aren't billed per token.

- `helpers/session.sh` prints one `use model=… speed=… long=… in=… cw5=… cw1h=… cr=… out=…` line
  per model after its stats line. Claude: every assistant message in the session file and its
  `<session>/subagents/*.jsonl`, the last copy per message id. Codex: growth of
  `total_token_usage` per `token_count`, credited to the latest `turn_context` model.
- `lib/pricing.js` holds the prices by hand (`PRICES_AS_OF`). A model missing there shows as
  "no price" and makes the sum a floor (`≥`); add a row when a new model turns up.
- Antigravity has no cost: agy records no token usage I can read (its conversations are protobuf
  in `~/.gemini/antigravity-cli/conversations/*.db`, without an input/output/cache usage block).

## Ticket title

`ticket-title` (my own mod, a hidden float in `my-main`) names each agent's tab
`<ticket> · <summary>`. `lookup.sh` finds the ticket from the agent's own checkout, not the
shell's folder. It depends on `branch-handover.sh`: in an idle worktree it reads the branch
the hook noted in `<worktree git dir>/handover-branch`, then the worktree's folder name
(`my-worktree` names it after the key). It ignores a main checkout's branch while that
branch is listed in a worktree's `handover-branch`, because it belongs to that worktree's
agent. agy sets no terminal title, so its summary is its status message (`report.msg`, its
conversation title).
