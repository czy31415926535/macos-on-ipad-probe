import type { CompletionSource } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";

// Only the string immediately indexing a named dictionary is eligible. A
// quoted fragment in a comment, ordinary string, or different scope is not.
export const pythonKeys: CompletionSource = ctx => {
  if (ctx.state.readOnly || ctx.view?.composing) return null;
  const state = ctx.state, tree = syntaxTree(state);
  let literal = tree.resolveInner(ctx.pos, -1);
  if (literal.type.isError && literal.parent) literal = literal.parent;
  const sub = literal.parent;
  if (literal.name !== "String" || sub?.name !== "MemberExpression" ||
      literal.prevSibling?.name !== "[" || sub.firstChild?.name !== "VariableName") return null;
  const start = literal.from;
  const typed = state.sliceDoc(start, ctx.pos);
  if (!/^['"][^'"\\\n]{0,80}$/.test(typed) || start >= ctx.pos) return null;
  const owner = state.sliceDoc(sub.firstChild.from, sub.firstChild.to);
  const keys = new Set<string>();
  function addKey(from: number, to: number) {
    if (keys.size >= 200 || to - from > 82) return;
    const raw = state.sliceDoc(from, to);
    if (!/^(['"])[^'"\\\n]+\1$/.test(raw)) return;
    keys.add(raw.slice(1, -1));
  }
  tree.iterate({ from: Math.max(0, start - 32000), to: start, enter(ref) {
    if (ref.from >= start) return false;
    if (ref.name === "FunctionDefinition" && ref.to < start) return false;
    if (ref.name !== "AssignStatement" || ref.to > start) return;
    const node = ref.node, dst = node.firstChild, value = node.lastChild;
    if (!dst || !value) return;
    if (dst.name === "VariableName" && state.sliceDoc(dst.from, dst.to) === owner) {
      keys.clear();
      if (value.name !== "DictionaryExpression") return;
      for (let key = value.firstChild; key; key = key.nextSibling)
        if (key.name === "String" && key.nextSibling?.name === ":") addKey(key.from, key.to);
    } else if (dst.name === "MemberExpression" && dst.firstChild?.name === "VariableName" &&
               state.sliceDoc(dst.firstChild.from, dst.firstChild.to) === owner) {
      const key = dst.getChild("String");
      if (key && dst.getChild("[")) addKey(key.from, key.to);
    }
  } });
  if (!keys.size) return null;
  const quote = typed[0];
  return { from: start + 1, options: Array.from(keys, label => ({
    label, type: "property", detail: owner + " · 字典键", boost: 22,
    apply(view, _choice, from, to) {
      const rest = view.state.sliceDoc(to, to + 2);
      // Preserve CodeMirror's auto-closed string and bracket, if present.
      const insert = label + (rest.startsWith(quote) ? "" : rest.startsWith("]") ? quote : quote + "]");
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent: "input.complete" });
    },
  })), validFor: /^[^"'\n\\]*$/ };
};
