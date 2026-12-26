// Bounded, syntax-aware Python fallback and signature help. No user code or
// imports run here. The project type engine still provides precise types.
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { showTooltip, type Tooltip } from "@codemirror/view";
import "./pythonContext.css";

type Node = ReturnType<typeof syntaxTree>["topNode"];
export type Signature = { args: string[]; info: string; result?: string; positional?: number };
const signatures = new Map<string, Signature>();
function define(key: string, params: string, info: string, result?: string, positional = 0) {
  signatures.set(key, { args: params ? params.split(", ") : [], info, result, positional });
}
define("print", "*objects, sep=' ', end='\\n', file=None, flush=False", "输出多个值。sep 分隔，end 收尾。");
define("input", "prompt=''", "读取一行并去掉换行，返回字符串。", "str", 1);
define("len", "obj", "返回元素个数。", "int", 1);
define("range", "start, stop, step=1", "只写一个数时它是 stop；不包含右端点。", "range", 3);
define("enumerate", "iterable, start=0", "依次产生 (下标, 元素)。");
define("zip", "*iterables, strict=False", "并行遍历多个序列。");
define("map", "function, iterable, *others", "把函数应用于每个元素。", undefined, 2);
define("filter", "function, iterable", "仅保留满足条件的元素。", undefined, 2);
define("sum", "iterable, start=0", "从 start 开始累加。", undefined, 1);
define("max", "iterable, key=None, default=...", "取最大值；也可以传入多个位置参数。", undefined, 1);
define("min", "iterable, key=None, default=...", "取最小值；也可以传入多个位置参数。", undefined, 1);
define("sorted", "iterable, key=None, reverse=False", "返回新列表，不改动原序列。", "list", 1);
define("int", "value, base=10", "转换为整数，字符串可指定进制。", "int", 1);
define("list", "iterable=()", "复制或收集为列表。", "list", 1);
define("list.append", "value", "把一个元素加到末尾，返回 None。", undefined, 1);
define("list.extend", "iterable", "逐项加入序列。", undefined, 1);
define("list.insert", "index, value", "插到指定下标之前。", undefined, 2);
define("list.pop", "index=-1", "移除并返回指定元素。", undefined, 1);
define("list.sort", "key=None, reverse=False", "原地排序，返回 None；参数按名称传入。");
define("dict.get", "key, default=None", "键不存在时返回默认值。", undefined, 2);
define("dict.setdefault", "key, default=None", "缺少键时写入默认值，返回该键的值。", undefined, 2);
define("str.split", "sep=None, maxsplit=-1", "默认按连续空白分隔。", "list[str]");
define("str.join", "iterable", "用当前字符串连接各项。", "str", 1);
define("str.replace", "old, new, count=-1", "替换子串，返回新字符串。", "str", 2);
define("str.strip", "chars=None", "去掉两端字符，不改变中间部分。", "str", 1);
define("sys.stdin.read", "size=-1", "不指定长度时一直读到 EOF；运行台可点「结束输入」或按 Ctrl+D。", "str", 1);
define("sys.stdin.readline", "size=-1", "读取一行，保留末尾的换行符。", "str", 1);
define("collections.Counter", "iterable=()", "按元素计数。", "Counter", 1);
define("Counter.most_common", "n=None", "取出现次数最多的 n 项。", "list");
define("collections.defaultdict", "default_factory", "缺失键时调用工厂，例如 list。", "dict", 1);
define("collections.deque", "iterable=(), maxlen=None", "双端队列，两端进出都很快。", "deque", 1);
define("deque.popleft", "", "取出并移除最左端的元素。");
define("deque.appendleft", "value", "在队首加入元素。", undefined, 1);
define("heapq.heappush", "heap, item", "压入小根堆，最小值始终在下标 0。", undefined, 2);
define("heapq.heappop", "heap", "弹出最小元素，空堆会报错。", undefined, 1);
define("heapq.heapify", "x", "原地建小根堆。", undefined, 1);
define("heapq.heapreplace", "heap, item", "先弹出最小值，再加入新元素。", undefined, 2);
define("bisect.bisect_left", "a, x, lo=0, hi=len(a), key=None", "有序序列中，第一个不小于 x 的位置。", "int");
define("bisect.bisect_right", "a, x, lo=0, hi=len(a), key=None", "有序序列中，第一个大于 x 的位置。", "int");
define("math.gcd", "*integers", "求最大公因数。", "int");
define("math.sqrt", "x", "平方根。", "float", 1);
define("functools.lru_cache", "maxsize=128, typed=False", "缓存重复调用的返回值。");

function *children(node?: Node | null) {
  for (let n = node?.firstChild; n; n = n.nextSibling) yield n;
}
const aliases = new Map(Object.entries({
  List: "list", Dict: "dict", Set: "set", Tuple: "tuple", Deque: "deque", DefaultDict: "dict",
  Sequence: "tuple", MutableSequence: "list", Mapping: "dict", Defaultdict: "dict", defaultdict: "dict",
}));
function base(key: string) { return key.split("[", 1)[0]; }
function cleanType(text: string) {
  const key = text.replace(/^:|["'\s]/g, "").replace(/^(?:typing|collections)\./, "").split("|", 1)[0];
  return (aliases.get(base(key)) ?? base(key)) + key.slice(base(key).length);
}
const ident = /^[\p{ID_Start}_]\p{ID_Continue}*$/u;
export class PythonContext {
  private state: EditorState;
  private types = new Map<string, string>();
  private methods = new Map<string, Signature>();
  private members = new Map<string, Set<string>>();
  private classes = new Set<string>();
  readonly imported = new Map<string, string>();
  readonly defined = new Set<string>();
  readonly root: Node;
  constructor(state: EditorState, pos: number) {
    this.state = state;
    const tree = syntaxTree(state);
    this.root = tree.topNode;
    const start = Math.max(0, pos - 48000);
    let budget = 8000;
    tree.iterate({ from: start, to: pos, enter: ref => {
      if (--budget < 0 || ref.from > pos) return false;
      if (!/^(ClassDefinition|FunctionDefinition|AssignStatement|ImportStatement|ForStatement)$/.test(ref.name)) return;
      const node = ref.node;
      let outer = "", scoped = false;
      for (let p = node.parent; p; p = p.parent) {
        if (p.name === "ClassDefinition") outer ||= this.text(p.getChild("VariableName"));
        if (p.name === "FunctionDefinition" && p.to < pos) scoped = true;
      }
      if (node.name === "ClassDefinition") {
        const name = this.text(node.getChild("VariableName"));
        this.classes.add(name);
        this.defined.add(name);
        if (node.to >= pos) { this.types.set("self", name); this.types.set("cls", name); }
      } else if (node.name === "FunctionDefinition") {
        if (scoped) return false;
        const name = this.text(node.getChild("VariableName"));
        const params = node.getChild("ParamList");
        const args: string[] = [];
        let arg = "", positional = 0;
        for (const part of children(params)) {
          if (part.from >= pos) break;
          if (part.name === "Comment" || part.name === "(") continue;
          if (part.name === "," || part.name === ")") {
            if (arg === "/") positional = args.length;
            else if (arg && !(outer && /^(self|cls)(?:\s*:|$)/.test(arg))) {
              args.push(arg);
              const m = arg.match(/^([\p{ID_Start}_]\p{ID_Continue}*)\s*(?::([^=]+))?/u);
              if (m && node.to >= pos) {
                this.defined.add(m[1]);
                this.types.set(m[1], m[2] ? cleanType(m[2]) : "");
              }
            }
            arg = "";
          } else arg += this.text(part);
        }
        const result = cleanType(this.text(node.getChild("TypeDef")));
        const signature = { args, result, positional, info: (outer || "当前文件") + " · 第 " + state.doc.lineAt(node.from).number + " 行" };
        const path = outer ? outer + "." + name : name;
        this.methods.set(path, signature);
        if (outer) {
          if (name === "__init__") this.methods.set(outer, { ...signature, result: outer });
          else if (!name.startsWith("__")) this.add(outer, name);
        } else this.defined.add(name);
      } else if (node.name === "ImportStatement" && node.to <= pos && !scoped) {
        const statement = this.text(node).replace(/#[^\n]*/g, "").replace(/[()\\\n]/g, " ");
        const pair = statement.match(/^(?:from\s+([\w.]+)\s+)?import\s+(.+)/);
        if (pair) for (const part of pair[2].split(",")) {
          const [item, alias] = part.trim().split(/\s+as\s+/);
          if (!item) continue;
          const key = alias || item.split(".")[0];
          const value = pair[1] ? pair[1] + "." + item : alias ? item : key;
          this.defined.add(key);
          this.types.set(key, value);
          this.imported.set(value, key);
        }
      } else if (node.name === "AssignStatement" && node.to <= pos) {
        const lhs = this.text(node.firstChild);
        const value = node.lastChild;
        const type = cleanType(this.text(node.getChild("TypeDef"))) || this.infer(value);
        if (outer && /^(?:self|cls)\.[\p{ID_Continue}]+$/u.test(lhs)) {
          const field = lhs.split(".")[1];
          this.add(outer, field);
          this.types.set(outer + "." + field, type);
        } else if (ident.test(lhs) && !scoped) {
          if (outer && node.parent?.parent?.name === "ClassDefinition") this.add(outer, lhs);
          else { this.defined.add(lhs); this.types.set(lhs, type); }
        }
      } else if (node.name === "ForStatement" && !scoped && node.to >= pos) {
        const variable = node.getChild("VariableName");
        const iterator = node.getChild("in")?.nextSibling;
        if (variable && iterator && iterator.to < pos) {
          const label = this.text(variable);
          this.defined.add(label);
          this.types.set(label, this.element(this.infer(iterator)));
        }
      }
    } });
  }

  private text(node?: Node | null) {
    return node ? this.state.sliceDoc(node.from, Math.min(node.to, node.from + 1600)) : "";
  }
  private add(owner: string, label: string) {
    if (!this.members.has(owner)) this.members.set(owner, new Set());
    this.members.get(owner)!.add(label);
  }
  private element(type: string) {
    if (type === "str") return "str";
    const args = type.match(/^[^\[]+\[(.*)\]$/)?.[1] ?? "";
    return type.startsWith("dict") ? args.slice(args.indexOf(",") + 1) : args;
  }
  private infer(node: Node | null, depth = 0): string {
    if (!node || depth > 10) return "";
    const inner = (child: Node | null) => this.infer(child, depth + 1);
    switch (node.name) {
      case "VariableName": return this.types.get(this.text(node)) ?? this.text(node);
      case "String": case "FormatString": return "str";
      case "ArrayExpression": {
        const first = node.firstChild?.nextSibling;
        const elem = first && first.name !== "]" ? inner(first) : "";
        return elem ? "list[" + elem + "]" : "list";
      }
      case "ArrayComprehensionExpression": return "list";
      case "DictionaryExpression": case "DictionaryComprehensionExpression": return "dict";
      case "SetExpression": case "SetComprehensionExpression": return "set";
      case "TupleExpression": return "tuple";
      case "ParenthesizedExpression": return inner(node.firstChild?.nextSibling ?? null);
      case "MemberExpression": {
        const parent = inner(node.firstChild);
        if (node.getChild("[")) return this.element(parent);
        const key = base(parent) + "." + this.text(node.getChild("PropertyName"));
        return this.types.get(key) ?? key;
      }
      case "CallExpression": {
        const name = inner(node.firstChild);
        const sig = this.signature(name);
        if (sig?.result) return sig.result;
        if (/^(?:list|dict|set|tuple|str|bytes|int|Counter|deque|defaultdict)$/.test(name)) return cleanType(name);
        if (this.classes.has(name)) return name;
        if (/^(?:str\.(?:r?split|splitlines)|sys\.stdin\.readlines)$/.test(name)) return "list[str]";
        if (/^(?:str\.(?:r?strip|lstrip|lower|upper|title|capitalize|casefold|format)|sys\.stdin\.read(?:line)?)$/.test(name)) return "str";
        if (/^(?:list|dict|set)\.copy$/.test(name)) return name.split(".")[0];
        if (name === "sorted") return "list";
        return "";
      }
    }
    return "";
  }
  signature(key: string) { return this.methods.get(key) ?? signatures.get(key); }
  fields(key: string) { return this.members.get(key) ?? []; }
  typeFor(name: string) { return this.types.get(name) ?? name; }
  receiver(from: number) {
    for (let n: Node | null = this.root.resolveInner(from, -1); n; n = n.parent) {
      if (n.name === "MemberExpression" && n.getChild(".")?.to === from) return base(this.infer(n.firstChild));
    }
    return "";
  }
  call(pos: number) {
    const args = enclosingArgs(this.state, pos);
    const target = args?.parent?.firstChild;
    if (!args || !target) return;
    const key = this.infer(target);
    const sig = this.signature(key);
    if (!sig) return;
    let index = 0, parameter = "", at = args.from + 1, previous = "";
    const used = new Set<string>();
    for (const part of children(args)) {
      if (part.from >= pos) break;
      if (part.name === ",") { index++; parameter = ""; at = part.to; }
      if (part.name === "AssignOp") { used.add(previous); parameter = previous; }
      previous = this.text(part);
    }
    const active = parameter ? sig.args.findIndex(a => a.split(/[=:]/, 1)[0] === parameter) : index;
    return { sig, label: this.text(target).slice(-42), active, index, at, used, pos: args.from };
  }
  headerOffset(from: number) {
    // Never split a module docstring, metadata comment or __future__ block.
    if (this.root.to < from || this.state.doc.length > 140000) return null;
    let at = 0, start = true;
    for (const node of children(this.root)) {
      if (node.from >= from) break;
      if (node.name === "Comment" || node.name === "ImportStatement" ||
          (start && node.name === "ExpressionStatement" && node.firstChild?.name === "String")) {
        if (node.name !== "Comment") start = false;
        const end = this.state.doc.lineAt(node.to);
        if (node.to > from || node.type.isError || end.to >= from || node.to - node.from > 12000) return null;
        at = end.to + 1;
      } else break;
    }
    return at <= from ? at : null;
  }
}
function enclosingArgs(state: EditorState, pos: number) {
  for (let n: Node | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (/Comment|String/.test(n.name)) return;
    if (n.name === "ArgList" && n.from < pos && !(n.lastChild?.name === ")" && n.to <= pos)) return n;
  }
}
const cache = new WeakMap<EditorState, { at: number; scope: PythonContext }>();
export function context(state: EditorState, at: number) {
  const hit = cache.get(state);
  if (hit && hit.at === at) return hit.scope;
  const scope = new PythonContext(state, at);
  cache.set(state, { at, scope });
  return scope;
}

// Signature help is a tooltip on the opposite side from the suggestions.
// It follows actual parsed argument boundaries, not commas inside strings or nested calls.
export const pythonSignatures = showTooltip.computeN(["doc", "selection"], state => {
  const cursor = state.selection.main;
  if (state.readOnly || !cursor.empty || !enclosingArgs(state, cursor.head)) return [];
  const call = context(state, cursor.head).call(cursor.head);
  if (!call) return [];
  const tooltip: Tooltip = {
    pos: cursor.head, above: true, arrow: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "py-signature";
      const code = document.createElement("code");
      code.append(call.label + "(");
      call.sig.args.forEach((a, i) => {
        if (i) code.append(", ");
        const span = document.createElement(i === call.active ? "strong" : "span");
        span.textContent = a;
        code.append(span);
      });
      code.append(")" + (call.sig.result ? " → " + call.sig.result : ""));
      const info = document.createElement("small");
      info.textContent = call.sig.info;
      dom.append(code, info);
      // A pending measure can outlive a native tab switch (setState).
      // Never ask the replacement, possibly shorter, document for an old position.
      return { dom, getCoords: pos => view.coordsAtPos(Math.min(pos, view.state.doc.length)) ?? view.contentDOM.getBoundingClientRect() };
    },
  };
  return [tooltip];
});
