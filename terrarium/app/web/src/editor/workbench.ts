import type { EditorState, Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { toggleComment } from "@codemirror/commands";
import { startCompletion } from "@codemirror/autocomplete";
import { openSearchPanel } from "@codemirror/search";
import { basename } from "../host";
import { button, el, notice, type Study } from "./study";
import { extensionsFor, grammar, isCodeFile, isPython, modes, plain, profileFor, saveProfile, suffix, symbols, tabWidth, type Profile } from "./languages";
import { endpoint, preview, remote, toolFor } from "./runners/tools";
import type { Report, Job } from "./runners/session";
import type { Capture, Entry, Library } from "./learning/library";
import "./workbench.css";

type Action = [string, () => void, string?];

export class Workbench {
  private view: EditorView;
  private states: Map<string, EditorState>;
  private study: Study;
  private path = "";
  private language = plain;
  private epoch = 0;
  private bar = el("footer", "wb-bar");
  private label = button("", () => this.choose());
  private position = button("", () => this.outline(), "wb-position");
  private capability = button("", () => this.command("run", this.path), "wb-tool");
  private dock = el("section", "wb-dock");
  private output = el("pre");
  private frame = el("iframe");
  private status = el("strong");
  private input = el("textarea");
  private dialog = el("dialog", "wb-dialog");
  private worker?: Worker;
  private request?: AbortController;
  private timer = 0;
  private refresh = 0;
  private next = button("下一步", () => this.step());
  private halt = button("停止", () => this.stop(), "wb-stop");
  private lastOrigin = "";
  private ids = new Map<string, number>();

  private library?: Library;
  private loading = false;
  private style: Extension;

  constructor(view: EditorView, states: Map<string, EditorState>, study: Study, style: Extension) {
    this.style = style;
    // SwiftUI normally shrinks the web view itself. If WebKit instead
    // shrinks only the visual viewport, use its intersection with the page.
    // Never subtract a keyboard frame from an already resized editor.
    const viewport = window.visualViewport;
    const fitViewport = () => {
      const height = document.documentElement.clientHeight;
      if (!height) return;
      const clipped = viewport && viewport.scale === 1 && viewport.height > 0 && viewport.height < height - 1;
      const start = clipped ? Math.max(0, Math.min(height - viewport.height, viewport.offsetTop)) : 0;
      const end = clipped ? Math.max(0, height - viewport.height - start) : 0;
      document.body.style.setProperty("--wb-start", start + "px");
      document.body.style.setProperty("--wb-end", end + "px");
      document.body.style.setProperty("--wb-visible", (height - start - end) + "px");
    };
    viewport?.addEventListener("resize", fitViewport);
    viewport?.addEventListener("scroll", fitViewport);
    window.addEventListener("resize", fitViewport);
    window.addEventListener("pageshow", fitViewport);
    fitViewport();
    this.view = view;
    this.states = states;
    this.study = study;
    this.label.className = "wb-language";
    this.label.title = "语言模式";
    this.position.title = "文件符号";
    const complete = button("补全", () => this.suggest(), "wb-complete");
    complete.title = "显示补全 · Ctrl+Space";
    // Keep the editor and software keyboard focused during a touch.
    complete.addEventListener("pointerdown", e => e.preventDefault());
    const book = button("知识库", () => void this.learn("library"), "wb-library");
    book.title = "算法知识库 · ⌘⇧K";
    this.bar.append(this.label, this.capability, book, this.position, complete, button("⌘ 命令", () => this.palette()));
    document.addEventListener("terrarium-collect", event => {
      const detail = (event as CustomEvent<Capture & { path: string }>).detail;
      if (detail?.path === this.path && this.path) void this.learn("capture", detail);
    });
    this.bar.hidden = this.dock.hidden = true;
    document.body.append(this.bar, this.dock, this.dialog);
    this.input.placeholder = "标准输入 · 修改后再运行";
    this.input.setAttribute("aria-label", "标准输入");
    this.input.maxLength = 32000;
    this.input.rows = 2;
    this.frame.title = "实时预览";
    this.output.setAttribute("aria-live", "polite");
    this.dialog.addEventListener("click", e => {
      if (e.target === this.dialog) {
        const r = this.dialog.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) this.dialog.close();
      }
    });
    // Capture before CodeMirror: Shift-Mod-K normally deletes a line.
    view.dom.addEventListener("keydown", e => {
      if (e.isComposing || view.composing) return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "k" && this.path) {
        e.preventDefault(); e.stopPropagation(); void this.learn("library"); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "p" && this.path) {
        e.preventDefault(); e.stopPropagation(); this.palette();
      }
    }, true);
    window.addEventListener("storage", e => {
      if (this.path && e.key === "terrarium.mode.v3:" + suffix(this.path)) this.open(this.path);
    });
  }

  open(path: string | null) {
    const generation = ++this.epoch;
    this.loading = false;
    void this.library?.close(true);
    this.library = undefined;
    this.close();
    this.input.value = "";
    this.dialog.close();
    this.path = isCodeFile(path) ? path : "";
    this.bar.hidden = !this.path;
    document.body.classList.toggle("wb-active", !!this.path);
    if (!this.path) return;
    const config = profileFor(this.path);
    this.language = config.name;
    const py = isPython(this.path);
    const tool = toolFor(config.name);
    this.label.textContent = config.name + (py ? "" : " ⌄");
    this.capability.textContent = py ? "本机 · Python" : tool?.create ? tool.trace ? "▷ 教学运行" : "▷ 本机运行"
      : tool?.preview ? "◫ 实时预览" : "仅编辑";
    this.capability.title = tool?.title ?? "命令面板";
    this.positionChanged();
    if (py) { delete this.label.dataset.ready; return; }
    this.label.dataset.ready = "loading";
    void extensionsFor(this.path, this.states, config).then(ext => {
      if (generation !== this.epoch) return;
      this.view.dispatch({ effects: grammar.reconfigure(ext) });
      this.label.dataset.ready = "yes";
    }).catch(e => {
      if (generation !== this.epoch) return;
      this.view.dispatch({ effects: grammar.reconfigure([]) });
      this.label.dataset.ready = "error";
      notice("语言包加载失败，保留文本：" + String(e));
    });
  }
  private suggest() {
    if (this.view.composing || this.view.state.readOnly) return;
    this.view.focus();
    startCompletion(this.view);
  }
  positionChanged() {
    if (!this.path) return;
    const state = this.view.state;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    this.position.textContent = "行 " + line.number + " : " + (pos - line.from + 1);
  }
  changed() {
    if (this.dock.hidden) return;
    if (this.frame.isConnected) {
      clearTimeout(this.refresh);
      this.refresh = window.setTimeout(() => this.paint(), 220);
    } else {
      if (this.worker || this.request) this.stop();
      this.status.textContent = "代码已改动 · 请重新运行";
    }
  }
  private async learn(entry: Entry, capture?: Capture) {
    if (!this.path || this.loading || this.library) return;
    const path = this.path, epoch = this.epoch;
    const { doc, selection } = this.view.state;
    const selected = !selection.main.empty;
    this.loading = true;
    try {
      const { Library } = await import("./learning/library");
      if (this.epoch !== epoch) return;
      const { from, to } = selection.main;
      const data = capture ?? { selected, code: selected ? doc.sliceString(from, to) : doc.toString() };
      const lib: Library = new Library(this.style, path, this.language, data, () => {
        if (this.library === lib) this.library = undefined;
      });
      this.library = lib;
      await lib.open(entry);
    } catch (e) {
      if (this.epoch !== epoch) return;
      void this.library?.close(true);
      notice("知识库打开失败：" + String(e));
    } finally { if (this.epoch === epoch) this.loading = false; }
  }
  learnAction(action: string, path: string) {
    if (!this.library && !this.loading) return false;
    if (this.path === path) this.library?.command(action);
    return true;
  }
  practiceKey(action: string) {
    if (!this.library && !this.loading) return false;
    this.library?.key(action);
    return true;
  }
  command(action: string, path: string) {
    if (!this.path || path !== this.path) return;
    if (action === "stop") { if (this.worker || this.request) this.stop(); return; }
    if (document.querySelector(".study-root, .study-dialog[open]")) return;
    if (this.learnAction(action, path)) return;
    if (action === "library" || action === "capture" || action === "visualize") {
      this.dialog.close();
      void this.learn(action);
      return;
    }
    if (action === "palette") this.palette();
    if (action === "run") {
      this.dialog.close();
      if (toolFor(this.language) && !isPython(this.path)) this.run();
      else this.palette();
    }
  }

  private modal(title: string, ...children: HTMLElement[]) {
    const head = el("header");
    head.append(el("strong", "", title), button("关闭", () => this.dialog.close()));
    this.dialog.replaceChildren(head, ...children);
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.scrollTop = 0;
  }
  private list(title: string, items: Action[]) {
    const search = el("input");
    search.type = "search";
    search.placeholder = "搜索 · ↑ ↓ 选择 · 回车确认";
    const menu = el("div", "wb-list");
    let selected = 0;
    const draw = () => {
      selected = 0;
      menu.replaceChildren();
      for (const [name, fn, hint] of items) {
        if (!(name + " " + (hint ?? "")).toLowerCase().includes(search.value.trim().toLowerCase())) continue;
        const b = button(name, () => { this.dialog.close(); fn(); });
        if (hint) b.append(el("small", "", hint));
        if (!menu.childElementCount) b.classList.add("current");
        menu.append(b);
      }
      if (!menu.childElementCount) menu.textContent = "没有匹配项";
    };
    search.oninput = draw;
    search.onkeydown = e => {
      if (e.isComposing || !menu.childElementCount) return;
      if (e.key === "Enter") { e.preventDefault(); (menu.children[selected] as HTMLButtonElement).click(); }
      if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
      e.preventDefault();
      menu.children[selected].classList.remove("current");
      selected = (selected + (e.key === "ArrowDown" ? 1 : -1) + menu.childElementCount) % menu.childElementCount;
      menu.children[selected].classList.add("current");
      menu.children[selected].scrollIntoView({ block: "nearest" });
    };
    draw(); this.modal(title, search, menu); search.focus();
  }
  private palette() {
    const items: Action[] = [];
    const tool = toolFor(this.language);
    if (tool) items.push([tool.preview ? "打开实时预览" : "在本机运行", () => this.run(), tool.title]);
    if (tool?.input) items.push(["设置标准输入", () => { this.panel(false); this.input.focus(); }]);
    if (tool?.trace) items.push(["开始单步调试", () => this.run(true), "行号与变量"]);
    if (!isPython(this.path)) {
      items.push(["切换语言模式", () => this.choose(), this.language], ["自定义语言与片段", () => this.configure(), suffix(this.path)],
        ["跳转到符号", () => this.outline(), "⌘⇧O"], ["远程运行…", () => this.send(), "自备 Judge0 · 每次确认"]);
    }
    items.push(["算法知识库", () => void this.learn("library"), "⌘⇧K"],
      [this.view.state.selection.main.empty ? "收录当前代码" : "收录选区", () => void this.learn("capture"), "知识库"]);
    if (isPython(this.path)) items.push(["可视化演练", () => void this.learn("visualize"), "使用副本"]);
    items.push(["显示补全", () => this.suggest()],
      ["切换代码注释", () => { this.view.focus(); if (!toggleComment(this.view)) notice("当前模式不支持此注释"); }],
      ["查找与替换", () => openSearchPanel(this.view)],
      ["批注与心得", () => void this.study.command("notes", this.path), "⌘⇧M"],
      ["最近 30 分钟", () => void this.study.command("history", this.path), "⌃⌘H"]);
    this.list("命令  /  " + basename(this.path), items);
  }
  private outline() {
    const rows = symbols(this.view.state);
    if (!rows.length) return notice("未找到常见声明，可用查找跳转");
    this.list("文件符号", rows.map(s => [s.name, () => {
      this.view.dispatch({ selection: { anchor: this.view.state.doc.line(s.line).from }, scrollIntoView: true });
      this.view.focus();
    }, "L" + s.line]));
  }
  private apply(config?: Profile) {
    if (!saveProfile(this.path, config)) notice("本机存储不可用，配置仅在本窗口生效");
    this.open(this.path);
  }
  private choose() {
    if (isPython(this.path)) return this.palette();
    const actions: Action[] = modes.map(m => [m.name, () => this.apply({ ...profileFor(this.path), name: m.name }),
      m.extensions.slice(0, 3).map(s => "." + s).join(" ")]);
    this.list("语言模式  /  " + suffix(this.path), [
      ["按文件名自动识别", () => this.apply(), "重置该类型的配置"],
      [plain, () => this.apply({ name: plain })], ...actions,
    ]);
  }
  private configure() {
    const config = profileFor(this.path);
    const width = el("select");
    for (const n of [2, 4, 8]) width.add(new Option(n + " 空格缩进", String(n)));
    width.value = String(tabWidth(config));
    const words = el("input"), prefix = el("input"), snippet = el("textarea");
    words.placeholder = "自定义补全词 · 空格分隔";
    words.value = config.words ?? ""; words.maxLength = 1000;
    prefix.placeholder = "片段触发词，如 hello";
    prefix.value = config.prefix ?? ""; prefix.maxLength = 40;
    snippet.rows = 4;
    snippet.placeholder = "片段正文 · #{name} 为跳转位置";
    snippet.value = config.snippet ?? ""; snippet.maxLength = 4000;
    this.modal(suffix(this.path) + "  /  " + config.name, el("small", "", "先在语言模式中选择基础语法。以下规则适用于同类型文件。"),
      width, words, prefix, snippet, button("保存规则", () => this.apply({ name: config.name, indent: Number(width.value),
        words: words.value, prefix: prefix.value.trim(), snippet: snippet.value }), "wb-primary"));
  }

  private panel(web: boolean, online = false) {
    this.close();
    this.dialog.close();
    this.dock.hidden = false;
    document.body.classList.add("wb-output");
    const head = el("header");
    const tool = toolFor(this.language);
    this.status.textContent = online ? "远程运行" : tool?.title ?? "";
    head.append(this.status);
    if (!web && !online) {
      head.append(button("运行", () => this.run()));
      if (tool?.trace) head.append(button("调试", () => this.run(true)), this.next);
    }
    head.append(this.halt, button("关闭", () => this.close()));
    this.output.textContent = "";
    this.dock.replaceChildren(head);
    if (!online && tool?.input) this.dock.append(this.input);
    this.dock.append(web ? this.frame : this.output);
    this.view.requestMeasure();
  }
  private paint() {
    if (!this.frame.isConnected) return;
    if (this.view.state.doc.length > 300000) { this.close(); return notice("预览仅支持 30 万字符以内的文件"); }
    preview(this.frame, this.view.state.doc.toString(), this.language === "CSS");
  }
  private job(debug = false): Job {
    return { language: this.language, source: this.view.state.doc.toString(), input: this.input.value, debug };
  }
  private run(debug = false) {
    const tool = toolFor(this.language);
    if (!tool) return;
    if (this.view.state.doc.length > 300000) return notice("本机工具仅支持 30 万字符以内的文件");
    this.panel(!!tool.preview);
    if (tool.preview) return this.paint();
    try {
      const worker = this.worker = tool.create!();
      worker.onmessage = ({ data }: MessageEvent<Report>) => {
        if (worker !== this.worker) return;
        clearTimeout(this.timer);
        if (!data.paused) return this.done(data);
        this.status.textContent = "单步 · " + this.language;
        this.output.textContent = data.paused + "\n\n" + data.text;
        this.next.hidden = false;
        this.timer = window.setTimeout(() => this.stop("调试空闲超时"), 120000);
      };
      worker.onerror = e => { if (worker === this.worker) this.stop(e.message || "运行库加载失败"); };
      this.arm();
      worker.postMessage(this.job(debug));
    } catch (e) { this.stop(String(e)); }
  }
  private step() {
    if (!this.worker) return;
    this.arm();
    this.worker.postMessage("step");
  }
  private arm() {
    this.next.hidden = true;
    this.halt.hidden = false;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.stop("已超时 · 运行已停止"), 8000);
  }
  private done(r: Report) {
    this.stop((r.error ? "运行错误" : "完成") + (r.exit == null ? "" : " · 退出码 " + r.exit));
    this.output.textContent = r.text || "（无输出）";
  }
  private stop(label?: string) {
    clearTimeout(this.timer);
    this.status.textContent = label ?? (this.request ? "已停止等待 · 远程任务可能继续" : "已停止");
    this.next.hidden = this.halt.hidden = true;
    this.worker?.terminate();
    this.worker = undefined;
    this.request?.abort();
    this.request = undefined;
  }
  private close() {
    this.stop();
    clearTimeout(this.refresh);
    this.dock.hidden = true;
    this.dock.replaceChildren();
    this.frame.removeAttribute("srcdoc");
    document.body.classList.remove("wb-output");
    this.view.requestMeasure();
  }

  private send() {
    if (this.view.state.doc.length > 100000) return notice("远程运行仅支持 10 万字符以内的文件");
    const server = el("input"), language = el("input"), input = el("textarea");
    server.type = "url"; server.placeholder = "https://你的 Judge0 服务器"; server.value = this.lastOrigin;
    language.type = "number"; language.placeholder = "该服务器的语言 ID"; language.value = String(this.ids.get(this.language) ?? "");
    input.rows = 2; input.maxLength = 32000; input.placeholder = "标准输入（可选）"; input.value = this.input.value;
    const warning = el("small");
    this.modal("远程运行  /  " + this.language, server, language, input, warning, button("检查发送内容", () => {
      let origin: string;
      try { origin = endpoint(server.value); } catch { warning.textContent = "请输入有效的 HTTPS 根地址"; return; }
      const id = Number(language.value);
      if (!Number.isSafeInteger(id) || id < 1) { warning.textContent = "需要有效的语言 ID"; return; }
      const job = { ...this.job(), input: input.value };
      const detail = el("pre", "", job.source + "\n\n〔标准输入〕\n" + job.input);
      this.modal("确认发送至 " + origin, el("small", "", "语言 ID " + id + " · 当前文件全文与输入将交给此服务器，可能被保存。请先检查敏感信息。"),
        detail, button("仅发送本次", () => {
          if (this.view.state.doc.toString() !== job.source) { this.dialog.close(); return notice("代码已变更，请重新确认"); }
          this.lastOrigin = origin; this.ids.set(this.language, id);
          this.panel(false, true);
          const op = this.request = new AbortController();
          this.halt.hidden = false;
          this.timer = window.setTimeout(() => this.stop("等待超时 · 服务器端可能仍在运行"), 32000);
          void remote(origin, id, job, op.signal).then(result => {
            if (this.request === op) this.done(result);
          }).catch(e => {
            if (this.request === op) this.done({ error: true, text: String(e) + "\n检查服务地址、语言 ID 和跨域设置。" });
          });
        }, "wb-primary"));
    }, "wb-primary"));
  }
}
