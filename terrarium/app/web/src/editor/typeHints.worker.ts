// Lazy, in-memory language service, independent of the JS runtime. No eval,
// filesystem, automatic type acquisition or network-backed module resolution.
import ts from "ts-browser";
import type { Completion } from "@codemirror/autocomplete";

export type Query = { id: number; file: string; pos: number; files: [string, string][] };
const libs = import.meta.glob<string>([
  "../../node_modules/ts-browser/lib/lib.es5.d.ts",
  "../../node_modules/ts-browser/lib/lib.es2015.*.d.ts",
  "../../node_modules/ts-browser/lib/lib.es201[6789].*.d.ts",
  "../../node_modules/ts-browser/lib/lib.es202[012].*.d.ts",
], { eager: true, query: "?raw", import: "default" });
const globals = Object.values(libs).join("\n") + "\n" +
  "declare const console: { log(...args: any[]): void; error(...args: any[]): void;" +
  " warn(...args: any[]): void; table(data: any): void; info(...args: any[]): void; };";
let version = 0;
const docs = new Map<string, { text: string; version: number; snapshot: ts.IScriptSnapshot }>();
function setFile(name: string, text: string) {
  if (docs.get(name)?.text !== text) docs.set(name, { text, version: ++version, snapshot: ts.ScriptSnapshot.fromString(text) });
}
setFile("/lib.d.ts", globals);
const service = ts.createLanguageService({
  getCompilationSettings: () => ({
    allowJs: true, checkJs: true, noLib: true, types: [], target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
  }),
  getCurrentDirectory: () => "/work",
  getDefaultLibFileName: () => "/lib.d.ts",
  getScriptFileNames: () => Array.from(docs.keys()),
  getScriptVersion: name => String(docs.get(name)?.version ?? 0),
  getScriptSnapshot: name => docs.get(name)?.snapshot,
  fileExists: name => docs.has(name),
  readFile: name => docs.get(name)?.text,
  useCaseSensitiveFileNames: () => true,
});

function suggest({ file, files, pos }: Query): Completion[] {
  const live = new Set(files.map(([name]) => name));
  for (const name of docs.keys()) if (name !== "/lib.d.ts" && !live.has(name)) docs.delete(name);
  for (const [name, text] of files) setFile(name, text);
  const info = service.getCompletionsAtPosition(file, pos, { includeCompletionsForModuleExports: false });
  if (!info) return [];
  const prefix = docs.get(file)!.text.slice(Math.max(0, pos - 200), pos).match(/[\p{ID_Continue}$]+$/u)?.[0].toLowerCase();
  const entries = info.entries.filter(e => !prefix || e.name.toLowerCase().startsWith(prefix));
  return entries.slice(0, 120).map((e, index) => {
    const option: Completion = { label: e.name, type: e.kind, detail: "TS · " + e.kind,
      boost: (info.isMemberCompletion ? 25 : 5) - index / 500 };
    if (index < 5 && prefix) {
      const data = service.getCompletionEntryDetails(file, pos, e.name, {}, e.source, {}, e.data);
      if (data?.displayParts) {
        const signature = ts.displayPartsToString(data.displayParts);
        option.detail = signature.length > 54 ? signature.slice(0, 53) + "…" : signature;
      }
    }
    return option;
  });
}

self.onmessage = ({ data }: MessageEvent<Query>) => {
  try { self.postMessage({ id: data.id, options: suggest(data) }); }
  catch { self.postMessage({ id: data.id, options: [] }); }
};
