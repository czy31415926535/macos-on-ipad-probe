import { type Completion, type CompletionContext, type CompletionSource, snippetCompletion } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { basename, dirname } from "../host";
import type { Query } from "./typeHints.worker";

export const validName = /^[\p{ID_Continue}$]*$/u;
export function prose(ctx: CompletionContext) {
  return ctx.state.readOnly || /Comment|String|TemplateText/.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).name);
}
export function member(ctx: CompletionContext) {
  return !!ctx.matchBefore(/(?:\.|::|->)[\p{ID_Continue}$]*$/u);
}

// One service per editor page, created on demand and retired when idle.
let worker: Worker | undefined;
let idle = 0, serial = 0;
const pending = new Map<number, (options: Completion[]) => void>();
function retire() {
  window.clearTimeout(idle);
  worker?.terminate();
  worker = undefined;
  for (const done of pending.values()) done([]);
}

function request(ctx: CompletionContext, query: Query) {
  if (!worker) {
    worker = new Worker(new URL("./typeHints.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = e => pending.get(e.data.id)?.(e.data.options);
    worker.onerror = retire;
  }
  window.clearTimeout(idle);
  idle = window.setTimeout(retire, 60000);
  const instance = worker;
  return new Promise<Completion[]>(resolve => {
    const timer = window.setTimeout(retire, 6000);
    const finish = (result: Completion[]) => {
      pending.delete(query.id);
      window.clearTimeout(timer);
      resolve(result);
    };
    pending.set(query.id, finish);
    ctx.addEventListener("abort", () => finish([]), { onDocChange: true });
    try { instance.postMessage(query); } catch { finish([]); }
  });
}

export function scriptHints(path: string, states: Map<string, EditorState>): CompletionSource {
  return async ctx => {
    const word = ctx.matchBefore(/[\p{ID_Continue}$]*/u);
    if (!word || prose(ctx) || (!ctx.explicit && !member(ctx) && word.text.length < 2)) return null;
    if (ctx.state.doc.length > 250000 || !/\.[mc]?[jt]sx?$/i.test(path)) return null;
    const file = "/work/" + basename(path);
    const files: Query["files"] = [[file, ctx.state.doc.toString()]];
    let budget = 500000 - ctx.state.doc.length;
    for (const [name, state] of states) {
      if (files.length > 16) break;
      if (name === path || dirname(name) !== dirname(path) || !/\.[mc]?[jt]sx?$/i.test(name) || state.doc.length > budget) continue;
      budget -= state.doc.length;
      files.push(["/work/" + basename(name), state.doc.toString()]);
    }
    try {
      const options = await request(ctx, { id: ++serial, file, files, pos: ctx.pos });
      if (ctx.aborted || !options.length) return null;
      return { from: word.from, options };
    } catch { return null; } // Keep the language pack and snippets available.
  };
}

const groups: Record<string, string> = {
  std: "cout cin cerr endl string vector array deque list set map pair queue stack unordered_map unordered_set sort find max min swap reverse accumulate lower_bound upper_bound make_pair",
  vector: "push_back pop_back emplace_back insert erase begin end size empty clear reserve resize front back at data",
  string: "append substr find size length empty clear replace erase insert c_str begin end",
  "System.out": "println print printf format flush",
  "System.err": "println print printf",
  Math: "abs pow sqrt round ceil floor max min random sin cos tan",
  fmt: "Print Printf Println Scan Scanf Scanln Sprintf Errorf",
};
export function typedHints(language: string): CompletionSource {
  return ctx => {
    if (prose(ctx)) return null;
    const word = ctx.matchBefore(/[\p{ID_Continue}_]*/u);
    if (!word) return null;
    const before = ctx.state.sliceDoc(Math.max(0, word.from - 160), word.from);
    const owner = before.match(/([\w.]+)(?:\.|::)$/)?.[1];
    const text = ctx.state.sliceDoc(Math.max(0, word.from - 48000), word.from);
    const options: Completion[] = [];
    if (language === "SQL") {
      // Small local schema only. Restrict a qualified name to its table.
      const tables = new Map<string, string[]>();
      for (const m of text.matchAll(/\bcreate\s+(?:temp(?:orary)?\s+)?table\s+(?:if\s+not\s+exists\s+)?(\w+)\s*\(([^;]{1,4096})\)\s*(?:;|$)/gi)) {
        const fields = m[2].replace(/\([^()]*\)/g, "").split(",").map(col => col.trim().match(/^([\p{L}_][\p{L}\p{N}_]*)/u)?.[1] ?? "")
          .filter(col => col && !/^(primary|unique|constraint|foreign|check)$/i.test(col));
        tables.set(m[1], fields);
      }
      const statement = text.slice(text.lastIndexOf(";") + 1) + ctx.state.sliceDoc(ctx.pos, ctx.pos + 2048).split(";")[0];
      let table = owner;
      for (const alias of statement.matchAll(/\b(?:from|join)\s+(\w+)\s+(?:as\s+)?(\w+)/ig)) {
        if (alias[2].toLowerCase() === owner?.toLowerCase()) table = alias[1];
      }
      for (const [name, fields] of tables) {
        if (!owner) options.push({ label: name, detail: "表", type: "class", boost: 18 });
        if (!table || table.toLowerCase() === name.toLowerCase()) {
          for (const label of fields) options.push({ label, detail: name, type: "property", boost: 25 });
        }
      }
    } else if (owner) {
      let group: string | undefined;
      if (language === "C++") {
        if (before.endsWith("std::")) group = "std";
        for (const m of text.matchAll(/\b(vector|string)\b(?:\s*<[^;{}]{1,100}>)?\s+(\w+)/g)) if (m[2] === owner) group = m[1];
      }
      if (language === "Java" && ["System.out", "System.err", "Math"].includes(owner)) group = owner;
      if (language === "Go" && owner === "fmt") group = owner;
      if (group) for (const label of groups[group].split(" ")) options.push({ label, type: "property", detail: group, boost: 22 });
    } else if (language === "C" || language === "C++") {
      for (const label of ["scanf", "fgets", "puts", "strlen", "strcmp", "malloc", "free", "fopen", "fclose"]) {
        const option = { label, type: "function", detail: "C" };
        options.push(before.endsWith("&") || ctx.state.sliceDoc(ctx.pos, ctx.pos + 1) === "(" ? option : snippetCompletion(label + "(#{})", option));
      }
    }
    if (!options.length || !word.text && !owner && !ctx.explicit) return null;
    return { from: word.from, options, validFor: validName };
  };
}
