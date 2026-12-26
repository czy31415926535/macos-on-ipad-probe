"""Run with python -B tests/learning_trace.py (standard library only)."""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1] / "src/editor/learning"
spec = importlib.util.spec_from_file_location("labtrace", root / "trace.py")
tracer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tracer)
lessons = json.loads((root / "examples.json").read_text(encoding="utf-8"))
assert len({x["id"] for x in lessons}) == len(lessons) >= 10


def run(code, data="", *, fail=False):
    result = json.loads(tracer.run_lab(code, data))
    assert bool(result["problem"]) == fail, (code, result["problem"])
    assert len(result["steps"]) <= tracer.LIMIT
    for step in result["steps"]:
        assert 0 < step["line"] <= len(code.splitlines())
        assert 0 <= step["out"] <= len(result["stdout"])
        for array in step["arrays"].values():
            assert len(array["items"]) == min(array["size"], tracer.ARRAY)
    return result


for entry in lessons:
    for case in entry["cases"]:
        src, inp = entry["code"], case["stdin"]
        result = run(src, inp)
        # Independently compare against ordinary CPython without a trace.
        expected = subprocess.run([sys.executable, "-B", "-I", "-c", src],
                                  input=inp, capture_output=True, text=True, timeout=5, check=True).stdout
        assert result["stdout"] == expected == case["expected"] + "\n", (entry["id"], case, expected)
        steps = result["steps"]
        final = steps[-1]
        assert final["out"] == len(expected)
        if entry["id"] == "bubble":
            values = [int(n) for n in inp.split()]
            swaps = sum(x > y for i, x in enumerate(values) for y in values[i+1:])
            assert final["swaps"] == swaps
            if values == sorted(values):
                assert final["checks"] == len(values) - 1
            assert final["arrays"]["a"]["items"] == sorted(values)
            for step in steps:
                if step["kind"] == "compare":
                    i, j = step["points"]
                    assert j == i + 1 and step["line"] == 5
                if step["kind"] == "swap":
                    assert step["line"] == 6
        print(entry["id"], case["label"], repr(inp), repr(expected), len(steps), final["checks"], final["swaps"])

src = lessons[0]["code"].replace(" > ", " < ")
reverse = run(src, "5 3 8 4 2")
assert reverse["stdout"] == "8 5 4 3 2\n"
assert run(src, "9")["steps"][-1]["swaps"] == 0
assert run("a = [2, 1]\ndef flip(b):\n    b[0], b[1] = b[1], b[0]\nflip(a)")["steps"][-1]["swaps"] == 1
assert run("from typing import List\nclass Solution:\n    def ok(self, a: List[int]):\n        return a[1] > a[0]\nprint(Solution().ok([2, 3]))")["stdout"] == "True\n"
assert run("import sys\nprint('汉字🍎', sum(map(int, sys.stdin.read().split())))", "1\n2\n3")["stdout"] == "汉字🍎 6\n"
assert run("import sys\nprint(sum(map(int, sys.stdin.buffer.read().split())))", "10 1\n1 3\n0 0")["stdout"] == "15\n"
assert run("print(input())", fail=True)["line"] == 1
assert run("a=[2]\nprint(a[9])", fail=True)["line"] == 2
assert run("x =", fail=True)["line"] == 1
assert run("a=[1]\nif False and a[0] < a[1]: pass")["steps"][-1]["checks"] == 0
assert run("a = [0, 1]\ndef f():\n    print('one')\n    return 0\nif a[f()] < a[1]: print(2)")["stdout"] == "one\n2\n"
assert run("a = list(range(100))\na[88] += 1")["steps"][-1]["arrays"]["a"]["size"] == 100
assert run("while True:\n    pass", fail=True)["limited"]
assert run("print('x'*9000)", fail=True)["limited"]
for restricted in ["import js", "import os", "open('demo')", "import micropip", "eval('1')", "import sys\nsys.stdin.__class__"]:
    assert run(restricted, fail=True)["problem"]
print("PASS", len(lessons), "lessons", sum(len(x["cases"]) for x in lessons), "ordinary CPython comparisons + edited code, limits and error cases")
