// Opens the git panel (the "changes" child of the "panel" stack) and gives it the keyboard.
// A key or palette entry runs one command, and this takes three, so it's a mod that does them
// and closes itself: `mod.open {name: "git-open"}`. The panel focuses when it sees FOCUS change
// (mods/git/main.js); a mod command like git.focus only reaches a panel that's already shown.

import { View, div } from "gpui-kit";
import { run, setShared, props, closeOverlay, checking } from "herdr";

const FOCUS = "git.focus.v1";

export default class GitOpen extends View {
  init() {
    if (checking()) return;
    run("layout.select", { stack: "panel-body", child: "changes" });
    run("layout.show", { id: "panel" });
    setShared(FOCUS, Date.now());
    closeOverlay(props().overlay);
  }

  render() { return div(); }
}
