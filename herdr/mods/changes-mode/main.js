// Switches what the layout's Changes panel shows: Default (Herdr's shipped `changes` mod) or
// Improved (the lazygit-style `git` mod). Opened from the palette as a dialog:
// `mod.open {name: "changes-mode"}`. It rewrites the content of the layout block with id
// `changes` and hands the tree to `layout.set`.
//
// The tree comes from layout(), which has the file's shape with the person's clicks (sizes, the
// stack's shown child, what's hidden) merged in. `layout.set` makes the tree it gets the whole
// layout and drops the saved clicks (layouts/.state/<name>.json), so setting the file's own tree
// would undo them; setting layout() keeps them, now written into the file. `layout.set` changes
// only personal layouts: on Herdr's own (main, terminals, win98) this offers to clone the layout
// first and switch the copy.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { layout, layouts, shared, run, props, closeOverlay, theme, nextCommand, checking } from "herdr";
import { find, cloneName } from "./tree.js";

const BLOCK = "changes";
const CHOICES = [
  { id: "default", mod: "changes", title: "Default", about: "Herdr's own Changes panel: changed files and their diff." },
  { id: "improved", mod: "git", title: "Improved", about: "Git In Changes: Files, Branches, Commits, Stash and Pull Requests, lazygit's keys, diffs in a pane beside the terminal." },
];
// Herdr's own layouts and their names in Settings: replaced on every start, so never edited.
const SHIPPED = { main: "Herdr", terminals: "Terminals", win98: "Herdr 98" };

const copy = (tree) => JSON.parse(JSON.stringify(tree));

export default class ChangesMode extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.busy = false;
    this.error = null;
    const now = this.current();
    this.cursor = Math.max(0, CHOICES.findIndex((c) => c.mod === now));
    if (checking()) return;
    this.handle.focus();
    // "changes-mode.default" / "changes-mode.improved" (keys.json, `herdr-app do`) pick while open.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const choice = CHOICES.find((x) => x.id === c);
        if (choice) this.pick(choice, cx);
        cx.notify();
      }
    });
  }

  // Not `close`: that's View's lifecycle hook, which Herdr calls when it tears the dialog down.
  dismiss() { closeOverlay(props()?.overlay); }

  // The mod the shown layout's Changes block has now, or null when there's no such block.
  current() { return find(layout(), BLOCK)?.content?.mod ?? null; }

  pick(choice, cx) {
    if (this.busy) return;
    const name = shared("layout");
    if (SHIPPED[name]) return this.cloneThenSet(name, choice, cx);
    if (choice.mod === this.current()) return this.dismiss();
    this.busy = true;
    this.apply(name, choice, cx);
  }

  // Herdr's own layout: duplicate it (layout.clone shows the copy), then switch the copy.
  cloneThenSet(name, choice, cx) {
    const as = cloneName(name, layouts());
    this.busy = true;
    run("layout.clone", { name, as });
    let tries = 0;
    const wait = (cx) => {
      if (shared("layout") === as && find(layout(), BLOCK)) {
        this.apply(as, choice, cx);
      } else if (++tries < 30) {
        cx.timer.after(100, wait);
      } else {
        this.fail(`The copy “${as}” didn't show. Open it with Duplicate layout in the palette, then pick ${choice.title} again.`, cx);
      }
    };
    cx.timer.after(0, wait);
  }

  apply(name, choice, cx) {
    const tree = copy(layout());
    const node = find(tree, BLOCK);
    if (!node) return this.fail(`“${name}” has no Changes panel to switch.`, cx);
    node.content = { mod: choice.mod };
    run("layout.set", { layout: tree });
    // Commands apply right after run() returns; look once more a moment later before giving up.
    if (this.current() === choice.mod) return this.dismiss();
    cx.timer.after(400, (cx) => {
      if (this.current() === choice.mod) this.dismiss();
      else this.fail("Herdr didn't take the change. `herdr-app status` says why.", cx);
    });
  }

  fail(message, cx) {
    this.busy = false;
    this.error = message;
    cx.notify();
  }

  render(cx) {
    const t = theme();
    const name = shared("layout");
    const now = this.current();
    const shipped = SHIPPED[name];
    const missing = !find(layout(), BLOCK);

    const button = (id, label, solid, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1()
        .border_color(solid ? t.solid : t.input).bg(solid ? t.solid : t.raised)
        .text_color(solid ? t.solid_foreground : t.foreground)
        .cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).child(label);

    const row = (choice, i) => {
      const on = choice.mod === now, at = i === this.cursor;
      return h_flex().id(`choice-${choice.id}`).gap(10).p(10).items_start().rounded(8).border_1()
        .border_color(at ? t.accent : t.border).bg(at ? t.selected : t.surface)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.cursor = i; this.pick(choice, cx); })
        .child(div().mt(3).size(10).flex_none().rounded(5).border_1().border_color(on ? t.accent : t.input).when(on, (d) => d.bg(t.accent)))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().gap(8).items_center()
            .child(div().text_size(13).font_semibold().text_color(t.foreground).child(choice.title))
            .child(div().text_size(12).text_color(t.dim).child(`${i + 1}`))
            .when(on, (d) => d.child(div().text_size(12).text_color(t.accent).child("Current"))))
          .child(div().text_size(12).text_color(t.muted).child(choice.about)));
    };

    let note = null;
    if (missing) note = `This layout has no Changes panel (no block with id “${BLOCK}”), so there's nothing to switch here.`;
    else if (shipped) note = `${shipped} is Herdr's own layout, so its panels can't be changed. Make your own copy (“${cloneName(name, layouts())}”) and the choice applies there.`;
    else if (now && !CHOICES.some((c) => c.mod === now)) note = `The Changes panel shows the “${now}” mod now, which is neither.`;

    return v_flex()
      .id("changes-mode")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") this.dismiss();
        else if (missing) { if (k === "enter") this.dismiss(); else return; }
        else if (k === "down" || k === "j") this.cursor = Math.min(CHOICES.length - 1, this.cursor + 1);
        else if (k === "up" || k === "k") this.cursor = Math.max(0, this.cursor - 1);
        else if (k === "1" || k === "2") { this.cursor = Number(k) - 1; this.pick(CHOICES[this.cursor], cx); }
        else if (k === "enter") this.pick(CHOICES[this.cursor], cx);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .w_full()
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Changes panel"))
        .child(div().text_size(12).text_color(t.dim).child("Esc")))
      .when(!missing, (d) => d.child(v_flex().gap(8).children(CHOICES.map(row))))
      .when(!!note, (d) => d.child(div().text_color(t.muted).child(note)))
      .when(!!this.error, (d) => d.child(div().text_color(t.blocked).child(this.error)))
      .child(h_flex().items_center().gap(8).text_size(12)
        .child(div().flex_1().text_size(12).text_color(t.dim).child(missing ? "" : "↑↓ choose · Enter switch"))
        .child(button("cancel", missing ? "Close" : "Cancel", false, () => this.dismiss()))
        .when(!missing, (d) => d.child(button("apply", shipped ? "Make my copy" : "Switch", true,
          (_e, cx) => this.pick(CHOICES[this.cursor], cx)))));
  }
}
