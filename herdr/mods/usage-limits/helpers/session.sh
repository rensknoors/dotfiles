#!/bin/sh
# Prints one line of numbers about the session a process is running, and exits:
#   claude: tokens=N calls=N compactions=N [lastTrigger=auto lastPre=N lastPost=N]
#   codex:  tokens=N window=N calls=N
# then one line per model the session used, its tokens for the whole session (for the cost):
#   use model=M speed=std|fast long=0|1 in=N cw5=N cw1h=N cr=N out=N
# in: input not read from the cache. cw5/cw1h: cache writes (Claude only). cr: cache reads.
# long: the request's prompt went past the long-context price step (Claude 100k, Codex 272k).
#
# Usage: session.sh claude|codex <pid of the agent in the terminal>
#
# Session files hold the whole conversation. Only numbers leave this script.
# Text in them is JSON-escaped, so \"type\" can't match the "type" looked for here.
# Calls are the person's messages: Claude's "last-prompt" marker repeats within a turn.
#
# Exit: 0 = printed, 1 = no session found for that process (never a guess).
# Claude's files follow CLAUDE_CONFIG_DIR, then %USERPROFILE%\.claude, then ~/.claude.

app=$1
pid=$2
case "$pid" in '' | *[!0-9]*) exit 1 ;; esac

# The number after "key": in a line, 0 if there is none.
NUM='function num(s, k,   p) {
  p = "\"" k "\":[0-9]+"
  if (!match(s, p)) return 0
  return substr(s, RSTART + length(k) + 3, RLENGTH - length(k) - 3) + 0
}'

# Adds a request to its model bucket; END prints the buckets as use lines.
USE='function add(key, i, c5, c1, cr, out) {
  keys[key] = 1; I[key] += i; C5[key] += c5; C1[key] += c1; CR[key] += cr; O[key] += out
}
function uses(   k, p) {
  for (k in keys) {
    split(k, p, " ")
    printf "use model=%s speed=%s long=%d in=%d cw5=%d cw1h=%d cr=%d out=%d\n", p[1], p[2], p[3], I[k], C5[k], C1[k], CR[k], O[k]
  }
}'

# Every API call of a Claude session, its subagents' too. Claude Code writes an assistant
# message once per content block, each with the same usage: the last copy of an id counts.
# The top-level usage already adds up a turn's server-tool iterations.
CLAUDE_USE='
/"type":"assistant"/ {
  if (!match($0, /"message":[{]"model":"[^"]*"/)) next
  model = substr($0, RSTART + 20, RLENGTH - 21)
  if (model == "" || model == "<synthetic>" || model ~ /[ =]/) next
  if (!match($0, /"id":"msg_[A-Za-z0-9_]+"/)) next
  id = substr($0, RSTART + 6, RLENGTH - 7)
  u = index($0, "\"usage\":{\"input_tokens\":")
  if (!u) next
  s = substr($0, u)
  it = index(s, "\"iterations\":")
  if (it) s = substr(s, 1, it)
  i = num(s, "input_tokens"); cw = num(s, "cache_creation_input_tokens"); cr = num(s, "cache_read_input_tokens")
  c1 = num(s, "ephemeral_1h_input_tokens"); if (c1 > cw) c1 = cw
  speed = index(s, "\"speed\":\"fast\"") ? "fast" : "std"
  K[id] = model " " speed " " (i + cw + cr > 100000 ? 1 : 0)
  MI[id] = i; M5[id] = cw - c1; M1[id] = c1; MR[id] = cr; MO[id] = num(s, "output_tokens")
}
END {
  for (id in K) add(K[id], MI[id], M5[id], M1[id], MR[id], MO[id])
  uses()
}'

claude() {
  # On Windows, Git sh's $HOME can be a network drive while Claude Code keeps
  # its files under %USERPROFILE%, so that wins when it has a .claude folder.
  home=$HOME
  if [ -n "$USERPROFILE" ]; then
    up=$(cygpath -u "$USERPROFILE" 2>/dev/null || printf '%s' "$USERPROFILE")
    [ -d "$up/.claude" ] && home=$up
  fi
  dir=${CLAUDE_CONFIG_DIR:-$home/.claude}
  [ -f "$dir/sessions/$pid.json" ] || exit 1
  id=$(sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' "$dir/sessions/$pid.json")
  case "$id" in '' | *[!0-9a-zA-Z-]*) exit 1 ;; esac
  for file in "$dir"/projects/*/"$id".jsonl; do
    [ -f "$file" ] || exit 1
    awk "$NUM"'
      /"type":"user"/ && /"isSidechain":false/ && !/"isMeta":true/ && !/"isCompactSummary":true/ && !/"type":"tool_result"/ { calls++ }
      /"subtype":"compact_boundary"/ {
        compactions++
        pre = num($0, "preTokens"); post = num($0, "postTokens"); tokens = post
        trigger = match($0, /"trigger":"[a-z]+"/) ? substr($0, RSTART + 11, RLENGTH - 12) : ""
      }
      /"type":"assistant"/ && /"isSidechain":false/ {
        u = index($0, "\"usage\":{")
        if (u) {
          s = substr($0, u)
          # With server tools, usage adds up every request of the turn: the last one is the context.
          i = index(s, "\"iterations\":[")
          if (i) {
            t = substr(s, i)
            while ((i = index(t, "{\"input_tokens\":")) > 0) { s = substr(t, i); t = substr(t, i + 1) }
          }
          n = num(s, "input_tokens") + num(s, "cache_creation_input_tokens") + num(s, "cache_read_input_tokens")
          if (n > 0) tokens = n
        }
      }
      END {
        if (!tokens) exit 1
        printf "tokens=%d calls=%d compactions=%d", tokens, calls, compactions
        if (compactions) printf " lastTrigger=%s lastPre=%d lastPost=%d", trigger, pre, post
        printf "\n"
      }' "$file" || exit 1
    set -- "$file"
    for sub in "${file%.jsonl}"/subagents/*.jsonl; do
      [ -f "$sub" ] && set -- "$@" "$sub"
    done
    awk "$NUM$USE$CLAUDE_USE" "$@"
    exit 0
  done
}

# One app-server can hold several sessions open: the live one was written last.
newest_rollout() {
  lsof -nP -Fn -p "$1" 2>/dev/null | sed -n 's/^n//p' | grep '/sessions/.*/rollout-.*\.jsonl$' | {
    newest=
    while IFS= read -r f; do
      if [ -z "$newest" ] || [ "$f" -nt "$newest" ]; then newest=$f; fi
    done
    printf '%s' "$newest"
  }
}

# The terminal's codex runs a child app-server, and that holds the session open.
codex() {
  for kid in $(pgrep -P "$pid"); do
    file=$(newest_rollout "$kid")
    [ -n "$file" ] || continue
    awk "$NUM$USE"'
      /"type":"task_started"/ { calls++ }
      /"type":"turn_context"/ {
        if (match($0, /"model":"[^" =]+"/)) model = substr($0, RSTART + 9, RLENGTH - 10)
      }
      /"type":"token_count"/ {
        u = index($0, "\"last_token_usage\":{")
        if (u) { last = substr($0, u); tokens = num(last, "total_tokens"); window = num($0, "model_context_window") }
        # The cost: what the running total grew by since the last count. Codex repeats a count
        # now and then, which grows it by nothing. Input includes the cached input.
        t = index($0, "\"total_token_usage\":{")
        if (!t) next
        s = substr($0, t)
        ti = num(s, "input_tokens"); tc = num(s, "cached_input_tokens"); to = num(s, "output_tokens")
        di = ti - pi; dc = tc - pc; dout = to - po
        pi = ti; pc = tc; po = to
        if (di < 0 || dc < 0 || dout < 0 || di + dout == 0) next
        add((model == "" ? "unknown" : model) " std " (u && num(last, "input_tokens") > 272000 ? 1 : 0), di - dc, 0, 0, dc, dout)
      }
      END {
        if (!tokens) exit 1
        printf "tokens=%d window=%d calls=%d\n", tokens, window, calls
        uses()
      }' "$file"
    exit $?
  done
  exit 1
}

case "$app" in
  claude) claude ;;
  codex) codex ;;
  *) exit 1 ;;
esac
