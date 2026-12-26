import { acceptCompletion, autocompletion, closeCompletion, selectedCompletion } from "@codemirror/autocomplete";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

// A user pressing Tab on a highlighted item means "accept" even on the
// first frame. CM's global 75 ms guard otherwise falls through to indentation.
// Retain the guard for Enter: typing a line break must not insert a suggestion
// which only just popped up. Never queue a delayed edit against a newer file.
const opened = new WeakMap<EditorView, number>();
const track = EditorView.updateListener.of(({ view, startState, state }) => {
  if (!selectedCompletion(state)) opened.delete(view);
  else if (!selectedCompletion(startState)) opened.set(view, performance.now());
});
const bindings = Prec.highest(keymap.of([
  { key: "Tab", run: view =>
    !view.composing && !view.state.readOnly && view.state.selection.ranges.length === 1 &&
    view.state.selection.main.empty && acceptCompletion(view) },
  { key: "Enter", run(view) {
    const since = opened.get(view);
    if (!view.composing && since != null && performance.now() - since < 75) closeCompletion(view);
    return false; // let the usual newline or completion command handle it
  } },
]));

export function editorCompletions(config: Parameters<typeof autocompletion>[0]): Extension {
  // CM's own Enter command is also Prec.highest. Install this guard first.
  return [bindings, track, autocompletion({ ...config, interactionDelay: 0 })];
}
