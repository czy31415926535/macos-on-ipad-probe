import { isolateHistory } from "@codemirror/commands";
import { context, type PythonContext } from "./pythonContext";
import { pickedCompletion, snippetCompletion, type Completion, type CompletionContext } from "@codemirror/autocomplete";
import { globalCompletion, localCompletionSource } from "@codemirror/lang-python";
import type { EditorState } from "@codemirror/state";
import { dirname } from "../host";

// Bounded fallback for common teaching examples while the native engine warms up.
// It never imports a package or evaluates the user's text.
const members = new Map(Object.entries({
  list: "append clear copy count extend index insert pop remove reverse sort",
  tuple: "count index",
  Counter: "most_common elements subtract update total get items keys values clear copy pop popitem setdefault fromkeys",
  deque: "append appendleft clear copy count extend extendleft index insert maxlen pop popleft remove reverse rotate",
  collections: "Counter defaultdict deque namedtuple OrderedDict ChainMap UserDict UserList",
  "sys.stdin": "read readline readlines buffer encoding isatty",
  "sys.stdout": "write writelines flush buffer encoding isatty",
  "sys.stderr": "write writelines flush buffer encoding isatty",
  "sys.stdin.buffer": "read readline readlines",
  heapq: "heapify heappop heappush heappushpop heapreplace nlargest nsmallest merge heapify_max heappop_max heappush_max",
  bisect: "bisect bisect_left bisect_right insort insort_left insort_right",
  functools: "cache cached_property cmp_to_key lru_cache partial reduce singledispatch wraps",
  itertools: "accumulate batched chain combinations combinations_with_replacement count cycle groupby islice pairwise permutations product repeat starmap zip_longest",
  typing: "Any Callable Counter DefaultDict Deque Dict Iterable Iterator List Literal Mapping NamedTuple Optional Sequence Set Tuple Union",
  statistics: "mean median mode multimode stdev variance",
  string: "ascii_letters ascii_lowercase ascii_uppercase digits punctuation whitespace",
  pathlib: "Path PurePath",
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
  snippetCompletion("for #{i} in range(#{n} - 1, -1, -1):\n\t#{}", { label: "forr", detail: "倒序遍历 · n−1 到 0", type: "keyword", boost: 32 }),
  snippetCompletion("for #{i}, #{value} in enumerate(#{a}):\n\t#{}", { label: "fore", detail: "下标和元素", type: "keyword", boost: 24 }),
  snippetCompletion("#{a} = list(map(int, input().split()))", { label: "readints", detail: "读一行整数", type: "text", boost: 27 }),
  snippetCompletion("#{n}, #{m} = map(int, input().split())", { label: "readpair", detail: "读两个整数", type: "text", boost: 26 }),
  snippetCompletion("#{grid} = [list(map(int, input().split())) for _ in range(#{n})]", { label: "readgrid", detail: "读 n 行矩阵", type: "text", boost: 27 }),
  snippetCompletion("#{a}[#{i}], #{a}[#{j}] = #{a}[#{j}], #{a}[#{i}]", { label: "swap", detail: "交换两个元素", type: "text", boost: 26 }),
  snippetCompletion("def #{solve}():\n\t#{}\n\n#{solve}()", { label: "defsolve", detail: "定义并调用", type: "text", boost: 24 }),
  snippetCompletion("for #{i} in range(#{n}):\n\t#{}", { label: "fori", detail: "循环 · range", type: "keyword", boost: 14 }),
  snippetCompletion('if __name__ == "__main__":\n\t#{}', { label: "ifmain", detail: "程序入口", type: "keyword", boost: 14 }),
  snippetCompletion('with open(#{path}, encoding="utf-8") as #{f}:\n\t#{}', { label: "withopen", detail: "读文件", type: "keyword", boost: 12 }),
];

const common = new Map(Object.entries({
  collections: "Counter defaultdict deque OrderedDict",
  heapq: "heapify heappush heappop heappushpop heapreplace nlargest nsmallest",
  bisect: "bisect_left bisect_right insort_left insort_right",
  math: "gcd lcm isqrt hypot factorial comb ceil floor sqrt",
  functools: "lru_cache cmp_to_key reduce",
  itertools: "accumulate permutations combinations pairwise",
  pathlib: "Path",
}));
const properties = new Set("sys.stdin sys.stderr sys.stdout sys.version sys.path sys.argv sys.platform os.path os.environ stdin.buffer stdin.encoding stdout.buffer stdout.encoding math.pi math.e math.inf math.nan math.tau numpy.pi numpy.random deque.maxlen".split(" "));
function callable(scope: PythonContext, label: string, key: string, invoked: boolean, detail: string, boost = 12) {
  const signature = scope.signature(key);
  const option: Completion = { label, boost, type: "function", detail: signature ? "(" + signature.args.join(", ") + ")" : detail, info: signature?.info };
  return invoked ? option : snippetCompletion(label + (signature?.args.length === 0 ? "()" : "(#{})"), option);
}

function autoImports(ctx: CompletionContext, from: number, scope: PythonContext, add: (item: Completion) => void) {
  // At acceptance recompute the header and scope; the query may have been
  // filtered by more keystrokes or a concurrent edit. Single undo operation.
  const line = ctx.state.doc.lineAt(from);
  const prefix = ctx.state.sliceDoc(line.from, from);
  if (/^\s*(?:class|def|import|from|global|nonlocal|del|for)\b|[.@"']$/.test(prefix) ||
      /^\s*(?:=|:)/.test(ctx.state.sliceDoc(ctx.pos, line.to)) || scope.headerOffset(from) == null) return;
  for (const [module, exports] of common) for (const label of exports.split(" ")) {
    if (scope.defined.has(label)) continue;
    const key = module + "." + label;
    const alias = scope.imported.get(module);
    const imported = scope.imported.get(key);
    const use = imported ?? (alias && scope.typeFor(alias) === module ? alias + "." + label : "");
    const signature = scope.signature(key);
    add({
      label, type: "function", boost: 21,
      detail: use ? "已导入 · " + use : "自动导入 · " + module,
      info: (use || "from " + module + " import " + label) + "\n" + (signature?.info ?? ""),
      apply(view, choice, start, end) {
        if (view.state.readOnly) return;
        const now = context(view.state, end);
        const at = now.headerOffset(start);
        if (at === null || now.defined.has(label)) return;
        const name = use || label;
        const decl = use ? "" : "from " + module + " import " + label + "\n";
        const parens = !/^\s*\(/.test(view.state.sliceDoc(end, end + 12)) && !/\b(?:map|filter|sorted|(?:key|default_factory)\s*=)\s*\(?\s*$/.test(prefix);
        const insert = name + (parens ? "()" : "");
        const changes = !decl || at === start ? [{ from: start, to: end, insert: decl + insert }]
          : [{ from: at, insert: decl }, { from: start, to: end, insert }];
        view.dispatch({ changes, selection: { anchor: start + decl.length + name.length + (parens ? 1 : 0) },
          annotations: [isolateHistory.of("full"), pickedCompletion.of(choice)], scrollIntoView: true, userEvent: "input.complete" });
      },
    });
  }
}

export async function offline(ctx: CompletionContext, from: number, path: string, states: Map<string, EditorState>, allowImports = true) {
  const before = ctx.state.sliceDoc(Math.max(0, from - 48000), from);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const scope = context(ctx.state, ctx.pos);
  const fromImport = line.match(/^\s*from\s+([\w.]+)\s+import\s+(?:[\w ,]+\s*,\s*)?$/);
  const resolved = line.endsWith(".") ? scope.receiver(from) : "";
  const invoked = /^\s*\(/.test(ctx.state.sliceDoc(ctx.pos, ctx.pos + 8)) ||
    /(?:\b(?:key|default_factory)\s*=|\b(?:map|filter|partial|reduce)\s*\()\s*$/.test(line);
  const receiver = line.match(/([\p{ID_Continue}.]+)\.$/u)?.[1];
  const literal = /\b(?:input|str)\([^()\n]*\)\.$|["']\.$/.test(line) ? "str"
    : /(?:^|[\s(=])\[[^\]\n]*\]\.$/.test(line) ? "list" : "";
  const options = new Map<string, Completion>();
  const add = (item: Completion) => options.set(item.label, item);
  if (resolved || receiver || fromImport || literal) {
    const owner = fromImport?.[1] ?? (resolved || literal || scope.typeFor(receiver!));
    const names = members.get(owner);
    if (names) for (const label of names.split(" ")) {
      const key = owner + "." + label;
      if (fromImport || properties.has(key) || properties.has(key.replace(/^sys\./, "")) || owner === "typing" || owner === "string")
        add({ label, detail: owner, type: "property", boost: 9 });
      else add(callable(scope, label, key, invoked, owner));
    }
    for (const label of scope.fields(owner)) {
      const key = owner + "." + label;
      add(scope.signature(key) ? callable(scope, label, key, invoked, owner, 23) : { label, type: "property", detail: owner, boost: 23 });
    }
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
    if (!/^\s*(?:def|class)\s+\w*$/.test(line)) {
      if (allowImports && !/\.ipynb(?:\.py)?$/.test(path)) autoImports(ctx, from, scope, add);
      for (const label of scope.defined) {
        const key = scope.typeFor(label);
        if (scope.signature(key)) add(callable(scope, label, key, invoked, "当前文件", 19));
      }
      const call = scope.call(ctx.pos);
      if (call && !ctx.state.sliceDoc(call.at, from).trim() && ctx.state.sliceDoc(ctx.pos, ctx.pos + 1) !== "=") {
        const variable = call.sig.args.findIndex(a => a.startsWith("*"));
        call.sig.args.forEach((arg, i) => {
          const name = arg.split(/[=:]/, 1)[0].trim();
          if (i < (call.sig.positional ?? 0) || (i < call.index && (variable < 0 || i < variable)) ||
              call.used.has(name) || !/^[\p{ID_Start}_]\p{ID_Continue}*$/u.test(name)) return;
          add({ label: name + "=", type: "property", boost: 30, detail: call.label + " · 命名参数" });
        });
      }
      for (const label of ["print", "input", "len", "range", "sum", "sorted", "enumerate", "zip", "min", "max", "abs", "round"]) {
        if (!scope.defined.has(label)) add(callable(scope, label, label, invoked, "(…)", 8));
      }
    }
  }
  return options;
}
