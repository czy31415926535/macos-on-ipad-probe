import { completeAnyWord, snippetCompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { editorCompletions } from "./completionKeys";
import { indentUnit, LanguageDescription, syntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { linter, type Diagnostic } from "@codemirror/lint";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { knowledgeSnippets } from "./learning/snippets";
import { basename, dirname } from "../host";
import { member, prose, scriptHints, typedHints } from "./contextHints";

export const isPython = (path: string | null) => !!path && /\.(pyi?|pyw)$/i.test(path);
export const isCodeFile = (path: string | null): path is string =>
  !!path && !path.startsWith("ext:") && !/\.(md|markdown|ipynb)$/i.test(path);
export const grammar = new Compartment();
export const modes = [...languages].sort((a, b) => a.name.localeCompare(b.name));
export const plain = "纯文本";
export interface Profile { name: string; indent?: number; words?: string; prefix?: string; snippet?: string }
const overrides = new Map<string, Profile>();
export function suffix(path: string) {
  const name = basename(path).toLowerCase();
  return name.includes(".") ? name.slice(name.lastIndexOf(".")) : name;
}
const key = (path: string) => "terrarium.mode.v3:" + suffix(path);
export function saveProfile(path: string, profile?: Profile) {
  if (profile) overrides.set(key(path), profile);
  else overrides.delete(key(path));
  try {
    if (profile) localStorage.setItem(key(path), JSON.stringify(profile));
    else localStorage.removeItem(key(path));
    overrides.delete(key(path));
    return true;
  } catch { return false; }
}
export function profileFor(path: string): Profile {
  if (isPython(path)) return { name: "Python" };
  if (overrides.has(key(path))) return overrides.get(key(path))!;
  try {
    const config = JSON.parse(localStorage.getItem(key(path)) || "null");
    if (config && (config.name === plain || modes.some(m => m.name === config.name))) return config;
  } catch { /* Storage may be unavailable for a custom scheme. */ }
  const name = basename(path);
  const match = LanguageDescription.matchFilename(languages, name)
    ?? LanguageDescription.matchFilename(languages, name.toLowerCase());
  const extra = new Map([[".m", "Objective-C"], [".mts", "TypeScript"], [".cts", "TypeScript"],
    [".zsh", "Shell"], [".jsonc", "JavaScript"], [".svg", "XML"], [".gradle", "Groovy"]]);
  return { name: extra.get(suffix(path)) ?? match?.name ?? plain };
}
export const tabWidth = (p: Profile) => p.indent === 2 || p.indent === 4 || p.indent === 8 ? p.indent :
  /^(JavaScript|JSX|TypeScript|TSX|HTML|CSS|JSON|Vue|Ruby|YAML|XML)$/.test(p.name) ? 2 : 4;

export function commentStyle(state: EditorState) {
  const token = state.languageDataAt<{ line?: string; block?: { open: string; close: string } }>("commentTokens", 0)[0];
  return token?.line ? [token.line, ""] : token?.block ? [token.block.open, " " + token.block.close] : ["▸", ""];
}

type Symbol = { name: string; line: number; kind: "function" | "class"; depth: number };
const declarations = /^(?:(?:export|default|public|internal|open|private|protected|static|async|abstract|pub|override|final|inline|extern)\s+)*(?:(class|struct|enum|interface|trait|type|object)\s+|(?:fn|fun|func|def|function|sub|const|var|let|void|int|float|double|string|bool|char|long)\s+)([\p{L}_$][\p{L}\p{N}_$]*)/u;
const index = new WeakMap<EditorState, Symbol[]>();
export function symbols(state: EditorState) {
  const cached = index.get(state);
  if (cached) return cached;
  const result: Symbol[] = [];
  for (let i = 1; i <= Math.min(state.doc.lines, 6000) && result.length < 400; i++) {
    const line = state.doc.line(i);
    const raw = state.sliceDoc(line.from, Math.min(line.to, line.from + 240));
    const m = declarations.exec(raw.trimStart());
    if (!m || (!m[1] && !/[(=]/.test(raw))) continue;
    result.push({ name: m[2], kind: m[1] ? "class" : "function", line: i, depth: /^\s/.test(raw) ? 1 : 0 });
  }
  index.set(state, result);
  return result;
}

const templates: Record<string, [string, string][]> = {
  JavaScript: [["log", "console.log(#{value});"], ["fn", "function #{name}(#{args}) {\n\t#{}\n}"]],
  TypeScript: [["log", "console.log(#{value});"], ["fn", "function #{name}(x: number): number {\n\treturn #{x};\n}"]],
  "C++": [["cout", "cout << #{value} << endl;"]],
  C: [["printf", 'printf("%d\\n", #{value});']],
  SQL: [["select", "SELECT #{columns} FROM #{table} WHERE #{};"]],
  Rust: [["println", 'println!("{}", #{value});']],
  Go: [["println", "fmt.Println(#{value})"]],
  Swift: [["print", "print(#{value})"]],
  Java: [["sout", "System.out.println(#{value});"]],
  Lua: [["print", "print(#{value})"]],
};
function complete(path: string, states: Map<string, EditorState>, config: Profile): CompletionSource {
  const fixed: Completion[] = (templates[config.name] ?? []).map(([label, body]) =>
    snippetCompletion(body, { label, detail: "片段", type: "text", boost: 6 }));
  for (const label of config.words?.split(/\s+/).filter(Boolean) ?? []) fixed.push({ label, type: "keyword", detail: "自定义" });
  if (config.prefix && config.snippet) fixed.push(snippetCompletion(config.snippet, {
    label: config.prefix, detail: "自定义片段", type: "text", boost: 10,
  }));
  return ctx => {
    const word = ctx.matchBefore(/[\p{L}\p{N}_$]*/u);
    if (!word || (!word.text && !ctx.explicit)) return null;
    const options = [...fixed];
    for (const [file, state] of states) {
      if (options.length >= 500) break;
      if (file === path || dirname(file) !== dirname(path) || profileFor(file).name !== config.name) continue;
      for (const sym of symbols(state)) options.push({ label: sym.name, detail: basename(file), type: sym.kind });
    }
    return { from: word.from, options, validFor: /^[\p{L}\p{N}_$]*$/u };
  };
}

export async function extensionsFor(path: string, states: Map<string, EditorState>, config: Profile): Promise<Extension> {
  const support = await modes.find(m => m.name === config.name)?.load();
  const width = tabWidth(config);
  const suggestions = complete(path, states, config);
  const script = /^(JavaScript|JSX|TypeScript|TSX)$/.test(config.name);
  const typed = /^(SQL|C|C\+\+|Java|Go)$/.test(config.name);
  const contextual = script ? scriptHints(path, states) : typed ? typedHints(config.name) : null;
  // Don't lose word completion in dynamic JS, user-mapped extensions, or
  // unfamiliar types. Show it only if the member provider has no candidates.
  const qualified: CompletionSource = async ctx => {
    const result = await contextual?.(ctx);
    if (result || ctx.aborted || prose(ctx) || !member(ctx)) return result ?? null;
    return completeAnyWord(ctx);
  };
  const general = (source: CompletionSource): CompletionSource => ctx =>
    prose(ctx) || (contextual && member(ctx)) ? null : source(ctx);
  const sources = [general(suggestions), general(completeAnyWord), general(knowledgeSnippets(config.name))];
  if (contextual) sources.unshift(qualified);
  const data = sources.map(autocomplete => ({ autocomplete }));
  const extensions: Extension[] = [
    support ?? [], indentUnit.of(" ".repeat(width)), EditorState.tabSize.of(width),
    editorCompletions({ activateOnTypingDelay: 95, icons: true }),
    EditorState.languageData.of(() => data),
  ];
  if (/^(JavaScript|JSX|TypeScript|TSX|JSON|CSS|Go|Java|Rust|XML|YAML)$/.test(config.name)) {
    extensions.push(linter(view => {
      const issues: Diagnostic[] = [];
      syntaxTree(view.state).iterate({ enter(node) {
        if (issues.length >= 20) return false;
        if (node.type.isError) issues.push({ from: node.from, to: node.to,
          severity: "error", source: config.name, message: "语法不完整，请检查此处及前一行" });
      } });
      return issues;
    }, { delay: 550 }));
  }
  return extensions;
}
