/// <reference path="./native.d.ts" />
import cpp from "JSCPP";
import { engine } from "./session";

engine(({ source, input, debug }, write) => {
  if (import.meta.env.DEV) throw Error("C/C++ 请使用带受限标准库的构建版");
  const run = cpp.run(source, input, { stdio: { write: s => write(String(s)) }, debug: !!debug, maxTimeout: 4000 });
  if (typeof run === "number") return { exit: run };
  const lines = source.split("\n");
  return () => {
    const exit = run.continue();
    if (exit !== false) return { exit: exit.v };
    const n = run.nextNode().sLine;
    const vars = run.variable().filter(v => v.type !== "undefined" && v.type && !["cin", "cout", "endl"].includes(v.name))
      .slice(0, 20).map(v => v.type + " " + v.name + " = " + String(v.value).slice(0, 100));
    return { paused: ["L" + n + "   " + (lines[n - 1] ?? "").trim(), ...vars].join("\n") };
  };
});
