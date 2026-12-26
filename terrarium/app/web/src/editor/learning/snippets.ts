import { pickedCompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";

// A deliberate, line-leading prefix keeps long templates out of ordinary
// identifier/member completion. Treat the saved text as literal, not snippet
// syntax (important for f-strings, C++ braces and JavaScript templates).
export const knowledgeSnippets = (language: string): CompletionSource => async ctx => {
  const word = ctx.matchBefore(/kb_[a-z0-9_]*$/i);
  if (!word || ctx.state.readOnly || /Comment|String|TemplateText/.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).name)) return null;
  const line = ctx.state.doc.lineAt(word.from);
  const indent = ctx.state.sliceDoc(line.from, word.from);
  if (indent.trim() || ctx.state.sliceDoc(ctx.pos, line.to).trim()) return null;
  const { snippetsFor } = await import("./store");
  const cards = await snippetsFor(language);
  if (ctx.aborted) return null;
  const options: Completion[] = cards.map(card => ({
    label: "kb_" + card.trigger, detail: "知识库 · " + (card.title || "未命名"), type: "text", boost: 70,
    info: card.code.split("\n").slice(0, 8).join("\n").slice(0, 360),
    apply(view, choice, from, to) {
      if (view.state.readOnly) return;
      const insert = card.code.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").join("\n" + indent);
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length },
        annotations: [pickedCompletion.of(choice), isolateHistory.of("full")], userEvent: "input.complete", scrollIntoView: true });
    },
  }));
  return { from: word.from, options, validFor: /^kb_[a-z0-9_]*$/i };
};
