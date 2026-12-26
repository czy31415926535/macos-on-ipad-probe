// One explicit run = one short-lived worker, never the live Python session.
// The runtime ships inside the app. No VFS mounts, package installs or native
// handlers are needed. The UI terminates this worker on edit, close or timeout.
import recorder from "./trace.py?raw";
import type { Trace } from "./player";

const scope = self as unknown as {
  onmessage: (e: MessageEvent<{ source: string; stdin: string; inputs?: string[] }>) => void;
  postMessage(value: unknown): void;
};
scope.onmessage = async ({ data }) => {
  try {
    // Same Emscripten growth guard as the main runtime, scoped only to this
    // disposable worker. A guard on JS growth is not an OS memory quota.
    const grow = WebAssembly.Memory.prototype.grow;
    WebAssembly.Memory.prototype.grow = function (pages: number) {
      if (pages > 0 && this.buffer.byteLength + pages * 65536 > 100663296)
        throw new RangeError("请缩小练习数据");
      return grow.call(this, pages);
    };
    const indexURL = new URL("/pyodide/3.14/", location.href).href;
    const url = new URL("pyodide.mjs", indexURL).href;
    const { loadPyodide } = await import(/* @vite-ignore */ url);
    const py = await loadPyodide({ indexURL, packageBaseUrl: indexURL, env: { PYTHONDONTWRITEBYTECODE: "1" } });
    scope.postMessage({ ready: true });
    py.globals.set("_source", data.source);
    const execute = (stdin: string): Trace => {
      py.globals.set("_input", stdin);
      return JSON.parse(py.runPython(recorder + "\nrun_lab(_source, _input)"));
    };
    if (data.inputs?.length) {
      // Each input gets a fresh learner globals dictionary, output and
      // recorder. Send summaries, never keep a full trace per input.
      const rows = [];
      for (const stdin of data.inputs) {
        const { steps, problem, stdout, line } = execute(stdin);
        const last = steps.at(-1);
        rows.push({ stdout, problem, line, checks: last?.checks ?? 0, swaps: last?.swaps ?? 0, count: steps.length });
        py.runPython("import gc; gc.collect()");
        scope.postMessage({ progress: rows.length });
      }
      scope.postMessage({ rows });
    } else {
      scope.postMessage({ result: execute(data.stdin) });
    }
  } catch (e) {
    scope.postMessage({ error: String(e).slice(0, 420) });
  }
};
