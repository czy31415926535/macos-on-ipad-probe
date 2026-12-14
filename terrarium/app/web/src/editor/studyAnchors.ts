import { ensureSyntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";

export type Span = { start: number; end: number };
export type Anchor = Span & { content: string; before: string; after: string; file: string };
export type Note = { id: string; text: string; anchor: Anchor | null };
export const spanName = (s: Span) => s.start === s.end ? "第 " + s.start + " 行" : "第 " + s.start + "–" + s.end + " 行";

export function selection(state: EditorState): Span | null {
  const s = state.selection.main;
  return s.empty ? null : { start: state.doc.lineAt(s.from).number, end: state.doc.lineAt(s.to - 1).number };
}

// Prefer the innermost parsed declaration, suite or element.
// Comments, unfinished statements and unparsed regions fall back to one line.
export function blockAt(state: EditorState, n: number): Span {
  const line = state.doc.line(n);
  const pos = line.from + line.text.search(/\S/);
  const fallback = { start: n, end: n };
  if (pos < line.from) return fallback;
  const tree = ensureSyntaxTree(state, state.doc.length, 60);
  for (let node = tree?.resolveInner(pos, 1); node; node = node.parent ?? undefined) {
    if (!/^(FunctionDefinition|ClassDefinition|ForStatement|WhileStatement|IfStatement|TryStatement|WithStatement|MatchStatement|FunctionDeclaration|FunctionExpression|ArrowFunction|MethodDefinition|MethodDeclaration|ClassDeclaration|InterfaceDeclaration|StructDeclaration|FunctionItem|ImplItem|SwitchStatement|ForInStatement|Element|RuleSet|Object|Array)$/.test(node.name)) continue;
    const start = state.doc.lineAt(node.from).number;
    let end = state.doc.lineAt(Math.max(node.from, node.to - 1)).number;
    while (end > start && !state.doc.line(end).text.trim()) end--;
    return start <= n && n <= end ? { start, end } : fallback;
  }
  return fallback;
}

// Store fingerprints, not a second permanent copy of the annotated source.
// Search by content after inserts/moves; repeated blocks require unique context.
function fingerprint(text: string): string {
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ text.charCodeAt(i);
  }
  return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
}

export class Anchors {
  private lines: string[];
  private file: string;
  constructor(doc: Text) {
    this.lines = doc.toString().split("\n").map(s => fingerprint(s.trim()));
    this.file = fingerprint(this.lines.join("/"));
  }
  make(s: Span): Anchor {
    return { ...s, content: this.lines.slice(s.start - 1, s.end).join("/"), file: this.file,
      before: this.lines[s.start - 2] ?? "", after: this.lines[s.end] ?? "" };
  }
  find(a: Anchor): Span | null {
    if (a.file === this.file && this.make(a).content === a.content) return { start: a.start, end: a.end };
    const keys = a.content.split("/");
    const matches: Span[] = [], near: Span[] = [];
    for (let i = 0; i <= this.lines.length - keys.length; i++) {
      if (this.lines[i] !== keys[0] || !keys.every((key, j) => key === this.lines[i + j])) continue;
      const hit = { start: i + 1, end: i + keys.length };
      matches.push(hit);
      if ((this.lines[i - 1] ?? "") === a.before && (this.lines[hit.end] ?? "") === a.after) near.push(hit);
    }
    return matches.length === 1 ? matches[0] : near.length === 1 ? near[0] : null;
  }
}
