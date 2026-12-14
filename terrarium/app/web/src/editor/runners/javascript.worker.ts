import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { transform } from "sucrase";
import { engine } from "./session";

// Guest expressions run inside QuickJS, never in the host JavaScript realm.
engine(async ({ source, input, language }, write) => {
  const ts = language === "TypeScript";
  if (ts) source = transform(source, { transforms: ["typescript"], disableESTransforms: true }).code;
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const vm = module.newContext();
  try {
    const until = Date.now() + 3500;
    vm.runtime.setInterruptHandler(() => Date.now() > until);
    vm.runtime.setMemoryLimit(32 << 20);
    vm.runtime.setMaxStackSize(512 << 10);
    const output = vm.newFunction("print", line => write(vm.getString(line) + "\n"));
    vm.setProp(vm.global, "__print", output);
    output.dispose();
    const args = vm.newString(input);
    vm.setProp(vm.global, "stdin", args);
    args.dispose();
    function check(result: ReturnType<typeof vm.evalCode>) {
      if (result.error) {
        const e = vm.dump(result.error);
        result.error.dispose();
        throw Error(e?.message ? e.message + "\n" + (e.stack ?? "") : String(e));
      }
      result.value.dispose();
    }
    check(vm.evalCode([
      "globalThis.print = ((send) => (...a) => send(a.map(x => {",
      "  try { return x && typeof x === 'object' ? JSON.stringify(x) : String(x) }",
      "  catch { return String(x) }",
      "}).join(' ')))(__print); delete globalThis.__print;",
      "globalThis.console = { log: print, info: print, warn: print, error: print, debug: print };",
      "globalThis.readline = ((lines) => () => lines.shift())(stdin.split(/\\r?\\n/));",
    ].join("\n")));
    check(vm.evalCode(source, ts ? "main.ts" : "main.js", { type: "global" }));
    while (vm.runtime.hasPendingJob()) {
      const pending = vm.runtime.executePendingJobs(100);
      if (pending.error) {
        const e = vm.dump(pending.error);
        pending.error.dispose();
        throw Error(e?.message || String(e));
      }
      if (Date.now() > until) throw Error("超时");
    }
    return {};
  } finally { vm.dispose(); }
});
