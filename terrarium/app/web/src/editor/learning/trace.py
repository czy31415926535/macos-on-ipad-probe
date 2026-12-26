"""In-memory CPython execution for the learning pane (not the IDE's project kernel).

Capture the *effects* of a line, not the state just before it. Each frame owns
its pending line, so nested calls and recursion don't attribute a return to
the caller. Neither user expressions nor comparisons are evaluated twice.
"""
import ast
import bisect
import builtins
import collections
import functools
import heapq
import io
import itertools
import json
import math
import sys
import time
import types
import typing


FILENAME = "<practice>"
LIMIT = 1800
ARRAY = 64
MAX_OUTPUT = 8192


class Limit(BaseException):
    pass


class Unsupported(Exception):
    def __init__(self, node, text):
        self.line = node.lineno
        super().__init__(text)


class Output(io.StringIO):
    def write(self, value):
        if self.tell() + len(value) > MAX_OUTPUT:
            raise Limit("输出超过 8192 字，已停止。请缩小输入。")
        return super().write(value)


# Exercises need small, ordinary algorithm programs, not the application's
# filesystem, package manager or JavaScript bridge. Only expose selected names.
NAMES = """
abs all any ascii bin bool bytearray bytes callable chr complex dict divmod
enumerate filter float format frozenset hash hex input int isinstance issubclass
iter len list map max min next oct ord pow print range repr reversed round
set slice sorted str sum tuple type zip object super property staticmethod
classmethod ArithmeticError AssertionError EOFError Exception IndexError KeyError
LookupError RuntimeError StopIteration TypeError ValueError ZeroDivisionError
""".split()
MODULES = {
    "math": math, "heapq": heapq, "bisect": bisect, "itertools": itertools,
    "typing": types.SimpleNamespace(**{n: getattr(typing, n) for n in
        ("List", "Dict", "Tuple", "Set", "Deque", "Iterable", "Sequence", "Optional", "Union", "Any")}),
    "collections": types.SimpleNamespace(**{n: getattr(collections, n) for n in
        ("Counter", "deque", "defaultdict", "OrderedDict")}),
    "functools": types.SimpleNamespace(cache=functools.cache, lru_cache=functools.lru_cache,
                                      reduce=functools.reduce, cmp_to_key=functools.cmp_to_key),
}


def importer(name, globals=None, locals=None, fromlist=(), level=0):
    if name not in MODULES or level:
        raise ImportError("演练不加载外部模块，请回到编辑器运行")
    return MODULES[name]


def validate(tree):
    # This is a feature boundary, not a general Python security sandbox.
    forbidden = {"eval", "exec", "compile", "open", "globals", "locals", "vars",
                 "getattr", "setattr", "delattr", "breakpoint", "help", "memoryview"}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            modules = [node.module] if isinstance(node, ast.ImportFrom) else [a.name for a in node.names]
            if any(m not in MODULES for m in modules) or getattr(node, "level", 0):
                raise Unsupported(node, "演练仅支持算法常用模块。此程序请回到普通编辑器运行。")
        if isinstance(node, ast.alias) and (node.name.startswith("_") or
                (node.asname or "").startswith("__") or node.name == "*"):
            raise Unsupported(node, "请明确写出要导入的公共名称。")
        if isinstance(node, ast.Name) and (node.id in forbidden or node.id == "_lab_compare_" or node.id.startswith("__")
                                         and node.id != "__name__"):
            raise Unsupported(node, "演练中不可使用 " + node.id + "，请用普通运行。")
        if isinstance(node, ast.Attribute) and (node.attr.startswith("_") or
                node.attr in ("format", "format_map", "gi_frame", "cr_frame", "ag_frame",
                              "tb_frame", "f_builtins", "f_globals", "f_locals", "f_back")):
            raise Unsupported(node, "演练不访问内部属性，请用普通运行。")
        if isinstance(node, (ast.AsyncFunctionDef, ast.Await, ast.AsyncFor, ast.AsyncWith)):
            raise Unsupported(node, "暂不跟踪异步代码，请用普通运行。")


def small(v):
    if v is None or type(v) is bool:
        return str(v)
    if type(v) is int:
        return str(v) if v.bit_length() <= 200 else "大整数"
    if type(v) is float:
        return str(v)
    if type(v) is str:
        return repr(v[:34]) + ("…" if len(v) > 34 else "")
    if type(v) in (dict, set, collections.Counter, collections.defaultdict):
        return type(v).__name__ + "(" + str(len(v)) + ")"
    return None


def element(v):
    if type(v) is int and -2**53 < v < 2**53 or type(v) is float and math.isfinite(v):
        return v
    if type(v) is str:
        return v[:12]
    return small(v) or "…"


def capture(frame):
    data, scalars = {}, {}
    for scope in (frame.f_locals, frame.f_globals) if frame.f_locals is not frame.f_globals else (frame.f_locals,):
        for name, val in itertools.islice(scope.items(), 96):
            if name.startswith("__") or len(name) > 64 or name in data or name in scalars:
                continue
            if type(val) in (list, tuple, collections.deque) and len(data) < 6:
                data[name] = {"items": [element(x) for x in itertools.islice(val, ARRAY)], "size": len(val)}
            elif len(scalars) < 20:
                value = small(val)
                if value is not None:
                    scalars[name] = value
    return data, scalars


def index_value(node, env):
    # Inspect only plain int names/literals and tiny index offsets. Never
    # evaluate a user's subscript, method, overloaded operator, etc. again.
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node.value
    if isinstance(node, ast.Name) and type(env.get(node.id)) is int:
        return env[node.id]
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub)):
        left, right = index_value(node.left, env), index_value(node.right, env)
        if left is not None and right is not None:
            return left + right if isinstance(node.op, ast.Add) else left - right
    return None


def references(node, env, arrays):
    if isinstance(node, (ast.For, ast.While, ast.If)):
        node = node.iter if isinstance(node, ast.For) else node.test
    refs = {}
    for part in ast.walk(node):
        if not isinstance(part, ast.Subscript) or not isinstance(part.value, ast.Name):
            continue
        key = part.value.id
        if key not in arrays:
            continue
        i = index_value(part.slice, env)
        if i is not None:
            length = arrays[key]["size"]
            i = i + length if i < 0 else i
            if 0 <= i < length and i not in refs.get(key, []):
                refs.setdefault(key, []).append(i)
    return refs


class Observe(ast.NodeTransformer):
    def __init__(self):
        self.checks = []

    def visit_Compare(self, node):
        self.generic_visit(node)
        # Only comparisons that actually ran are counted, including in
        # short-circuit expressions. Skip chained comparisons for index
        # highlighting: later operands might not have been evaluated.
        if len(node.ops) != 1 or not any(isinstance(n, ast.Subscript) for n in ast.walk(node)):
            return node
        number = len(self.checks)
        self.checks.append(node)
        call = ast.Call(ast.Name("_lab_compare_", ast.Load()), [node, ast.Constant(number)], [])
        return ast.copy_location(call, node)


class Recorder:
    def __init__(self, tree, out):
        self.out, self.steps, self.pending = out, [], {}
        self.statements = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.stmt) and not isinstance(node, (ast.FunctionDef, ast.ClassDef)):
                self.statements.setdefault(node.lineno, node)
        self.observe = Observe()
        self.last_views = {}
        self.checks = self.swaps = self.cost = 0
        self.until = time.monotonic() + 3.0

    def step(self, frame, line, kind, name="", points=(), note="", sample=None):
        arrays, values = sample or capture(frame)
        prev = self.last_views.get(id(frame), {})
        changed = [n for n in values if values[n] != prev.get(n)]
        self.last_views[id(frame)] = values
        chain = []
        parent = frame
        while parent is not None and parent.f_code.co_filename == FILENAME and len(chain) < 12:
            n = parent.f_code.co_name
            chain.append("主程序" if n == "<module>" else n[:40])
            parent = parent.f_back
        payload = dict(line=max(1, line), kind=kind, name=name, points=list(points)[:8],
                       arrays=arrays, values=values, changed=changed, stack=chain[::-1],
                       checks=self.checks, swaps=self.swaps, out=self.out.tell(), note=note[:130])
        self.cost += len(json.dumps(payload, ensure_ascii=False))
        if len(self.steps) >= LIMIT or self.cost > 2600000:
            raise Limit("已到演练记录上限。已保留前面的步骤，请减小数据量。")
        if time.monotonic() > self.until:
            raise Limit("演练执行超时，请检查循环条件或减小输入。")
        self.steps.append(payload)

    def compare(self, result, key):
        frame = sys._getframe(1)
        node = self.observe.checks[key]
        arrays, values = capture(frame)
        refs = references(node, frame.f_locals, arrays)
        name = next(iter(refs), "")
        self.checks += 1
        label = ast.unparse(node)[:80]
        verdict = ("成立" if result else "不成立") if type(result) is bool else "已比较"
        self.step(frame, node.lineno, "compare", name, refs.get(name, []),
                  label + " · " + verdict, (arrays, values))
        return result

    def flush(self, frame):
        pending = self.pending.pop(id(frame), None)
        if pending is None:
            return
        line, before, cursor, count, prior_swaps = pending
        arrays, values = capture(frame)
        focus, points, kind = "", [], "line"
        for name, now in arrays.items():
            if name not in before:
                if not focus:
                    focus, kind = name, "init"
                continue
            if before[name] == now:
                continue
            focus = name
            a, b = before[name]["items"], now["items"]
            points = [i for i in range(len(b)) if i >= len(a) or a[i] != b[i]]
            kind = "write"
            # A nested call can change the same list visible to its caller.
            # Don't count that same transition again at the call site.
            if (prior_swaps == self.swaps and len(points) == 2 and len(a) == len(b)
                    and len(a) == before[name]["size"] == now["size"]):
                i, j = points
                if a[i] == b[j] and a[j] == b[i]:
                    kind = "swap"
                    self.swaps += 1
            break
        if kind == "line":
            if cursor != self.out.tell():
                kind = "output"
            elif count < self.checks and self.steps and self.steps[-1]["kind"] == "compare" and self.steps[-1]["line"] == line:
                return  # the comparison already recorded this line
            elif line in self.statements:
                refs = references(self.statements[line], frame.f_locals, arrays)
                if refs:
                    focus = next(iter(refs))
                    points = refs[focus]
        self.step(frame, line, kind, focus, points, sample=(arrays, values))

    def trace(self, frame, event, arg):
        if frame.f_code.co_filename != FILENAME or frame.f_code.co_name.startswith("<") and frame.f_code.co_name != "<module>":
            return None
        if event == "call":
            if frame.f_code.co_name != "<module>":
                self.step(frame, frame.f_lineno, "call", note="进入 " + frame.f_code.co_name)
        elif event == "line":
            self.flush(frame)
            self.pending[id(frame)] = (frame.f_lineno, capture(frame)[0], self.out.tell(), self.checks, self.swaps)
        elif event == "return":
            self.flush(frame)
            if frame.f_code.co_name != "<module>":
                self.step(frame, frame.f_lineno, "return", note="返回 " + (small(arg) or type(arg).__name__))
            self.last_views.pop(id(frame), None)
        return self.trace


def run_lab(source, stdin):
    old_in = sys.stdin
    stream = Output()
    rec = None
    problem, line, limited = "", 0, False
    try:
        input_stream = io.TextIOWrapper(io.BytesIO(stdin.encode("utf-8")), encoding="utf-8")
        MODULES["sys"] = types.SimpleNamespace(stdin=input_stream, stdout=stream)
        tree = ast.parse(source, FILENAME, "exec")
        validate(tree)
        rec = Recorder(tree, stream)
        rewritten = ast.fix_missing_locations(rec.observe.visit(tree))
        compiled = compile(rewritten, FILENAME, "exec", dont_inherit=True)
        available = {k: getattr(builtins, k) for k in NAMES}
        available.update(__import__=importer, __build_class__=builtins.__build_class__)
        env = {"__builtins__": available, "__name__": "__main__", "_lab_compare_": rec.compare}
        sys.stdin = MODULES["sys"].stdin
        with __import__("contextlib").redirect_stdout(stream):
            sys.settrace(rec.trace)
            try:
                exec(compiled, env)
            finally:
                sys.settrace(None)
    except Limit as exc:
        limited, problem = True, str(exc)
    except BaseException as exc:
        tb = exc.__traceback__
        line = getattr(exc, "lineno", 0) or getattr(exc, "line", 0) or 0
        while tb:
            if tb.tb_frame.f_code.co_filename == FILENAME:
                line = tb.tb_lineno
            tb = tb.tb_next
        if isinstance(exc, EOFError):
            problem = "标准输入已读完，请补足样例后重试。"
        elif isinstance(exc, Unsupported):
            problem = str(exc)
        else:
            problem = type(exc).__name__ + ": " + str(exc)[:400]
    finally:
        sys.stdin = old_in
    return json.dumps({"steps": rec.steps if rec else [], "stdout": stream.getvalue(),
                       "problem": problem, "line": line, "limited": limited}, ensure_ascii=False)
