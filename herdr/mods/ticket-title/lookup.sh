# ticket-title: what one agent works on. main.js runs this text with `sh -c` on the
# agent's machine. Args: <shell folder> <program folder>. Prints one line:
#   key=<text holding the agent's ticket key; may be empty>
#   borrowed=1   when the folder's branch belongs to another agent (keep the old key)
shell=$1 program=$2

# The agent's own folder is where its program runs, unless the shell sits deeper
# inside it: agy runs from the main checkout of the worktree it was started in.
dir=${program:-$shell}
case "$shell" in "$dir"/*) dir=$shell ;; esac

if top=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null); then
  branch=$(git -C "$top" branch --show-current 2>/dev/null)
  case "$top" in
    */.claude/worktrees/*)
      # branch-handover.sh detaches an idle worktree and notes its branch here. The
      # folder is named after the ticket (my-worktree), the last resort.
      [ -n "$branch" ] ||
        branch=$(cat "$(git -C "$top" rev-parse --absolute-git-dir)/handover-branch" 2>/dev/null)
      echo "key=$branch ${top##*/}"
      ;;
    *)
      # The main checkout may hold a branch handed over by an idle worktree: that
      # worktree's ticket, not this agent's.
      common=$(git -C "$top" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
      if [ -n "$branch" ] && cat "$common"/worktrees/*/handover-branch 2>/dev/null | grep -qxF "$branch"; then
        echo "borrowed=1"
      else
        echo "key=$branch"
      fi
      ;;
  esac
fi

exit 0
