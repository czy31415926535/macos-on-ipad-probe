import DOMPurify from "dompurify";
import type { Job } from "./session";

export type Tool = { title: string; create?: () => Worker; preview?: boolean; input?: boolean; trace?: boolean };
const script = () => new Worker(new URL("./javascript.worker.ts", import.meta.url), { type: "module" });
const cpp = () => new Worker(new URL("./cpp.worker.ts", import.meta.url), { type: "module" });
const sql = () => new Worker(new URL("./sql.worker.ts", import.meta.url), { type: "module" });
const tools = new Map<string, Tool>([
  ["JavaScript", { title: "QuickJS · 单文件", create: script, input: true }],
  ["TypeScript", { title: "去类型 → QuickJS", create: script, input: true }],
  ["Lua", { title: "Lua · 基础库", create: () => new Worker(new URL("./lua.worker.ts", import.meta.url), { type: "module" }), input: true }],
  ["SQL", { title: "SQLite · 临时库", create: sql }],
  ["SQLite", { title: "SQLite · 临时库", create: sql }],
  ["C", { title: "C 教学子集 · JSCPP", create: cpp, input: true, trace: true }],
  ["C++", { title: "C++ 教学子集 · JSCPP", create: cpp, input: true, trace: true }],
  ["HTML", { title: "静态预览 · 禁用脚本", preview: true }],
  ["CSS", { title: "样例页 · 实时样式", preview: true }],
]);
export const toolFor = (name: string) => tools.get(name);

export function preview(frame: HTMLIFrameElement, source: string, css: boolean) {
  // Parse in a template (inert), then allow only formatting content. No frame
  // navigation, remote resources, scripts, form posts, app URLs or host bridge.
  const template = document.createElement("template");
  template.innerHTML = css ? "<main><h1>Terrarium</h1><p>编辑 CSS 查看效果。</p><button>Button</button></main>" : source;
  const body = DOMPurify.sanitize(template.content, {
    USE_PROFILES: { html: true }, ADD_TAGS: ["style"],
    FORBID_TAGS: ["base", "meta", "link", "iframe", "object", "embed", "form", "script", "video", "audio", "source"],
    FORBID_ATTR: ["src", "srcset", "href", "target", "formaction", "action", "ping", "background", "poster"],
  });
  const style = css ? "<style>" + source.replace(/</g, "\\3c ") + "</style>" : "";
  frame.setAttribute("sandbox", "");
  frame.srcdoc = "<!doctype html><meta charset=utf-8><meta http-equiv=\"Content-Security-Policy\" " +
    "content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">" +
    "<style>body{font:16px system-ui;margin:1em;overflow-wrap:anywhere}</style>" + style + body;
}

// Optional user-managed Judge0 CE. No default endpoint, cookies, redirects,
// credentials, filesystem paths or background uploads. Call only after consent.
export function endpoint(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw Error("只接受 HTTPS 服务根地址，不含路径、密钥或参数");
  return url.origin;
}
export async function remote(origin: string, id: number, job: Job, signal: AbortSignal) {
  async function request(path: string, body?: string) {
    const r = await fetch(origin + "/submissions" + path, {
      method: body ? "POST" : "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      signal, headers: body ? { "Content-Type": "application/json" } : undefined, body,
    });
    if (!r.ok) throw Error("HTTP " + r.status);
    const text = await r.text();
    if (text.length > 262144) throw Error("远程响应过大");
    return JSON.parse(text);
  }
  const { token } = await request("", JSON.stringify({ source_code: job.source, language_id: id, stdin: job.input }));
  if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(token)) throw Error("无效任务编号");
  for (let i = 0; i < 24; i++) {
    await new Promise(resolve => setTimeout(resolve, 900));
    if (signal.aborted) throw Error("已取消");
    const result = await request("/" + token);
    if (result.status?.id > 2) return {
      text: [result.stdout, result.stderr, result.compile_output, result.message, result.status.description]
        .filter(Boolean).join("\n").slice(0, 64000), error: result.status.id !== 3,
    };
  }
  throw Error("等待远程结果超时");
}
