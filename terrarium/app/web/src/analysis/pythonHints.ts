import { snippetCompletion, type Completion, type CompletionContext } from "@codemirror/autocomplete";
import { globalCompletion, localCompletionSource } from "@codemirror/lang-python";
import type { EditorState } from "@codemirror/state";
import { dirname } from "../host";

// Bounded fallback for common teaching examples while the native engine warms up.
// It never imports a package or evaluates the user's text.
const members = new Map(Object.entries({
  list: "append clear copy count extend index insert pop remove reverse sort",
  dict: "clear copy fromkeys get items keys pop popitem setdefault update values",
  set: "add clear copy difference discard intersection pop remove union update",
  str: "capitalize casefold count encode endswith find format index isalpha isdigit join lower lstrip replace rsplit rstrip split splitlines startswith strip title upper",
  math: "acos asin atan ceil comb cos degrees dist e exp fabs factorial floor fsum gcd hypot inf isclose isqrt lcm log log10 pi pow radians sin sqrt tan tau",
  random: "choice choices randint random randrange sample seed shuffle uniform",
  os: "environ getcwd listdir makedirs mkdir path remove rename walk",
  "os.path": "abspath basename dirname exists expanduser isdir isfile join normpath split splitext",
  sys: "argv exit path platform stderr stdin stdout version",
  json: "dump dumps load loads",
  re: "compile findall finditer fullmatch match search split sub",
  numpy: "arange array concatenate dot empty linspace mean ndarray ones pi random reshape sqrt std sum zeros",
  pandas: "DataFrame Series concat merge read_csv read_excel read_json",
  "matplotlib.pyplot": "bar figure grid hist legend plot savefig scatter show subplot title xlabel ylabel",
}));
const modules = "math statistics random os sys time pathlib json re datetime csv itertools collections functools typing string heapq bisect numpy pandas matplotlib".split(" ");
const snippets = [
  snippetCompletion("for #{i} in range(#{n}):\n\t#{}", { label: "fori", detail: "循环 · range", type: "keyword", boost: 14 }),
  snippetCompletion('if __name__ == "__main__":\n\t#{}', { label: "ifmain", detail: "程序入口", type: "keyword", boost: 14 }),
  snippetCompletion('with open(#{path}, encoding="utf-8") as #{f}:\n\t#{}', { label: "withopen", detail: "读文件", type: "keyword", boost: 12 }),
];

function ownerOf(receiver: string, prefix: string) {
  const [root, ...parts] = receiver.split(".");
  let name = root;
  for (const m of prefix.matchAll(/^\s*(?:from\s+([\w.]+)\s+)?import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm)) {
    if ((m[3] ?? m[2].split(".")[0]) === root) name = (m[1] ? m[1] + "." : "") + (m[3] ? m[2] : root);
  }
  for (const m of prefix.matchAll(/^[ \t]*([\p{ID_Start}_]\p{ID_Continue}*)\s*(?::[^=\n]+)?=(?!=)[ \t]*(.*)$/gmu)) {
    if (m[1] !== root) continue;
    const value = m[2];
    name = /^\[|^list\s*\(/.test(value) ? "list" : /^(?:input|str)\s*\(|^[rf]?["']/.test(value) ? "str"
      : /^set\s*\(|^\{[^:}]+\}/.test(value) ? "set" : /^\{|^dict\s*\(/.test(value) ? "dict" : "";
  }
  return [name, ...parts].join(".");
}

export async function offline(ctx: CompletionContext, from: number, path: string, states: Map<string, EditorState>) {
  const before = ctx.state.sliceDoc(Math.max(0, from - 48000), from);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const fromImport = line.match(/^\s*from\s+([\w.]+)\s+import\s+$/);
  const receiver = line.match(/([\p{ID_Continue}.]+)\.$/u)?.[1];
  const literal = /\b(?:input|str)\([^()\n]*\)\.$|["']\.$/.test(line) ? "str"
    : /(?:^|[\s(=])\[[^\]\n]*\]\.$/.test(line) ? "list" : "";
  const options = new Map<string, Completion>();
  const add = (item: Completion) => options.set(item.label, item);
  if (receiver || fromImport || literal) {
    const owner = fromImport?.[1] ?? (literal || ownerOf(receiver!, before));
    const names = members.get(owner);
    if (names) for (const label of names.split(" ")) add({ label, detail: owner, type: "property", boost: 4 });
    const dir = dirname(path);
    const other = states.get((dir ? dir + "/" : "") + owner + ".py");
    if (other && !owner.includes(".")) {
      for (const m of other.sliceDoc(0, 60000).matchAll(/^(?:async\s+)?(def|class)\s+([\p{ID_Start}_]\p{ID_Continue}*)/gmu)) {
        add({ label: m[2], type: m[1] === "def" ? "function" : "class", detail: owner + ".py", boost: 14 });
      }
    }
  } else if (/^\s*(?:from|import)\s+/.test(line)) {
    for (const label of modules) add({ label, type: "namespace", detail: "模块" });
  } else if (!line.endsWith(".")) {
    for (const opt of (await globalCompletion(ctx))?.options ?? []) add(opt);
    for (const opt of snippets) add(opt);
    for (const opt of localCompletionSource(ctx)?.options ?? []) add({ ...opt, boost: 12 });
    if (!/^\s*(?:def|class)\s/.test(line) && !/^\s*\(/.test(ctx.state.sliceDoc(ctx.pos, ctx.pos + 8))) {
      for (const label of ["print", "input", "len", "range", "sum", "sorted", "enumerate", "zip", "min", "max", "abs", "round"]) {
        if (!options.get(label)?.boost) add(snippetCompletion(label + "(#{})", { label, type: "function", detail: "(…)", boost: 8 }));
      }
    }
  }
  return options;
}
