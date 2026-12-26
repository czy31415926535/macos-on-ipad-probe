import { closeBrackets, closeBracketsKeymap, completionKeymap, startCompletion } from "@codemirror/autocomplete";
import { editorCompletions } from "../completionKeys";
import { cursorCharLeft, cursorCharRight, cursorLineUp, cursorLineDown, defaultKeymap, deleteCharBackward,
  history, historyKeymap, indentLess, indentMore, indentWithTab, redo, toggleComment, undo } from "@codemirror/commands";
import { python } from "@codemirror/lang-python";
import { bracketMatching, indentOnInput, indentUnit, syntaxTree } from "@codemirror/language";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers } from "@codemirror/view";
import { pythonSignatures } from "../../analysis/pythonContext";
import { pythonKeys } from "../../analysis/keyHints";
import { offline } from "../../analysis/pythonHints";
import { call, isNative } from "../../host";
import { extensionsFor } from "../languages";
import { el } from "../study";
import { casesOf, editCase, matrix, type Row } from "./matrix";
import { Player, type Trace } from "./player";
import { knowledgeSnippets } from "./snippets";
import { initial, lessons, MAX_CODE, shelf, stages, type Card, type Mark, type Example } from "./store";
import { action, errorText, field, icon, select, sheet, textInput } from "./ui";

interface Navigation {
  back(): void;
  close(): void;
  copy(card: Card): void;
}
const pyTools = () => [
  python(), pythonSignatures, indentUnit.of("    "), EditorState.tabSize.of(4),
  editorCompletions({ activateOnTypingDelay: 85, override: [async ctx => {
    const word = ctx.matchBefore(/[\p{ID_Continue}]*/u);
    if (!word || ctx.state.readOnly || /Comment|String/.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).name)) return null;
    if (!ctx.explicit && !ctx.matchBefore(/\.[\p{ID_Continue}]*$/u) && (word.text.length < 2 || /^\d/.test(word.text))) return null;
    const options = await offline(ctx, word.from, "practice.py", new Map());
    return !ctx.aborted && options.size ? { from: word.from, options: [...options.values()], validFor: /^\p{ID_Continue}*$/u } : null;
  }, pythonKeys, knowledgeSnippets("Python")] }),
];

export class Practice {
  readonly root = el("div", "lab-practice");
  private readonly card: Card;
  private readonly path: string;
  private readonly nav: Navigation;
  private code: EditorView;
  private transient: boolean;
  private readonly python: boolean;
  private runButton = action("运行演练", () => this.run(), "lab-primary lab-run", "play");
  private storage = action("已存本机", () => void this.persist(), "lab-stored");
  private title = el("strong", "lab-name");
  private warning = el("div", "lab-warning");
  private codeBox = el("div", "lab-editor");
  private input!: HTMLTextAreaElement;
  private expected?: HTMLInputElement | HTMLTextAreaElement;
  private samples?: HTMLSelectElement;
  private testList = el("div", "lab-test-list");
  private suite = action("对照试跑", () => this.run(true), "lab-soft lab-suite");
  private sourceLine = el("button", "lab-current-code");
  private right = el("div", "lab-side");
  private display = el("div", "lab-display");
  private meta = el("div", "lab-meta");
  private tabCode = action("代码", () => this.section("code"), "lab-compact");
  private tabTrace = action("执行过程", () => this.section("trace"), "lab-tab-trace");
  private tabNotes = action("知识卡", () => this.section("meta"), "lab-tab-meta");
  private jot = action("记一笔", () => this.writeMark(), "lab-jot", "edit");
  private language = new Compartment();
  private highlight = new Compartment();
  private worker?: Worker;
  private timer = 0;
  private player?: Player;
  private debounce = 0;
  private dirty = false;
  private edited = false;
  private writing?: Promise<boolean>;
  private destroyed = false;
  private fit?: ResizeObserver;
  private frame = 0;
  private markList = el("div", "lab-mark-list");
  private stage?: HTMLSelectElement;
  private star = action("收藏", () => this.toggleStar(), "lab-icon lab-star", "star");

  constructor(card: Card, style: Extension, path: string, nav: Navigation, transient = false, recovered = false) {
    this.card = card;
    this.transient = transient;
    this.edited = recovered;
    if (recovered) this.warning.textContent = "已恢复此窗口内尚未收录的练习副本。";
    this.nav = nav;
    this.path = path;
    this.python = card.language === "Python";
    this.title.textContent = card.title || "未命名算法";
    this.star.setAttribute("aria-pressed", String(card.favorite));
    const top = el("div", "lab-top");
    const create = action(isNative ? "另存新文件" : "下载代码", () => this.newFile(), "lab-soft lab-file", "newfile");
    top.append(action("知识库", nav.back, "lab-back", "back"), this.title, this.star, this.storage, create, action("完成", nav.close, "lab-close"));
    this.warning.setAttribute("role", "alert");
    const panes = el("div", "lab-panes"), left = el("div", "lab-left"), bar = el("div", "lab-code-tools");
    bar.append(el("b", "", card.language), el("span", "lab-safe", "练习副本"));
    const suggest = action("补全", () => { this.code.focus(); startCompletion(this.code); }, "lab-suggest");
    suggest.onpointerdown = e => e.preventDefault();
    this.runButton.title = "运行演练 · ⌘ / Ctrl + Enter";
    bar.append(suggest);
    if (this.python) bar.append(this.runButton);
    else bar.append(action("另存运行", () => this.newFile(), "lab-soft", "newfile"));
    const tabs = el("div", "lab-tabs");
    tabs.append(this.tabCode);
    if (this.python) tabs.append(this.tabTrace);
    tabs.append(this.tabNotes, this.jot);
    left.append(bar, this.codeBox);
    if (this.python) left.append(this.inputBox());
    this.sourceLine.type = "button";
    this.sourceLine.title = "查看所在代码行";
    this.sourceLine.onclick = () => this.section("code");
    this.sourceLine.hidden = true;
    this.right.append(this.sourceLine, this.display, this.meta);
    panes.append(left, tabs, this.right);
    this.root.append(top, this.warning, panes);
    this.code = new EditorView({
      parent: this.codeBox,
      state: EditorState.create({
        doc: card.code,
        extensions: [
          lineNumbers(), history(), closeBrackets(), indentOnInput(), bracketMatching(),
          this.language.of(this.python ? pyTools() : []), this.highlight.of([]),
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          EditorView.lineWrapping, style,
          EditorView.contentAttributes.of({ autocapitalize: "off", autocorrect: "off", spellcheck: "false", "aria-label": "练习代码" }),
          EditorState.transactionFilter.of(tr => {
            if (tr.docChanged && tr.newDoc.length > MAX_CODE) {
              this.warning.textContent = "练习代码不超过 48,000 字符，请选取较小的片段。";
              return [];
            }
            return tr;
          }),
          EditorView.updateListener.of(u => {
            if (!u.docChanged) return;
            card.code = u.state.doc.toString();
            this.invalidate("代码已修改，运行后重新生成步骤。");
            this.changed();
          }),
        ],
      }),
    });
    if (!this.python) {
      void extensionsFor("practice." + card.ext, new Map(), { name: card.language }).then(ext => {
        if (!this.destroyed) this.code.dispatch({ effects: this.language.reconfigure(ext) });
      }).catch(() => { this.warning.textContent = "语法包未加载，代码仍可编辑。"; });
    }
    this.buildMeta();
    this.idle();
    this.section(this.python && (transient || !card.origin) ? "trace" : "meta");
    if (this.transient) this.status("收录副本");
    else if (!card.updated && !lessons.has(card.id)) this.changed();
    else if (!card.updated) this.status("内置示例");
    else this.status("已存本机");
    if (matchMedia("(max-width: 700px)").matches && (transient || !card.origin)) this.section("code");
    // WebKit can shrink just the visual viewport. Preserve the caret and
    // usable lines even when max-height media queries haven't changed.
    this.fit = new ResizeObserver(() => {
      const height = this.root.clientHeight;
      if (this.destroyed || !height) return;
      this.root.classList.toggle("lab-tight", height < 435);
      this.root.classList.toggle("lab-tiny", height < 320);
      const size = this.codeBox.clientHeight;
      if (size > 0 && this.code.hasFocus) {
        cancelAnimationFrame(this.frame);
        this.code.requestMeasure();
        this.frame = requestAnimationFrame(() => { this.frame = requestAnimationFrame(() => {
          if (!this.destroyed && this.code.hasFocus && !this.code.composing)
            this.code.dispatch({ effects: EditorView.scrollIntoView(this.code.state.selection.main.head, { y: "nearest", yMargin: 12 }) });
        }); });
      }
    });
    this.fit.observe(this.root);
    this.fit.observe(this.codeBox);
    document.addEventListener("visibilitychange", this.visibility);
  }
  private visibility = () => {
    if (document.hidden) {
      this.player?.pause();
      if (this.dirty && !this.transient) void this.persist();
    }
  };
  private inputBox() {
    const card = this.card;
    const holder = el("div", "lab-input"), top = el("div", "lab-row");
    this.samples = select("切换样例", [], 0, index => {
      const test = casesOf(card)[index];
      if (!test) { this.input.focus(); return; }
      this.pickSample(test);
    }, "lab-cases");
    const add = action("新增样例", () => this.editSample(), "lab-icon lab-add", "plus");
    top.append(el("b", "", "标准输入"), this.samples, add, this.suite, el("span", "lab-eof", "末尾自动 EOF"));
    this.input = textInput(card.stdin, "每行一组数据，可留空", 12000, value => {
      const tests = casesOf(card);
      const old = tests.find(c => c.stdin === card.stdin);
      const test = tests.find(c => c.stdin === value);
      if (!card.expected || old?.expected === card.expected) {
        card.expected = test?.expected ?? "";
        if (this.expected) this.expected.value = card.expected;
      }
      card.stdin = value;
      this.updateSamples();
      this.invalidate("输入已修改，请重新运行。");
      this.changed();
    }, 3) as HTMLTextAreaElement;
    this.input.setAttribute("aria-label", "演练标准输入");
    this.updateSamples();
    holder.append(top, this.input);
    return holder;
  }
  private editSample(test?: Example) {
    this.player?.pause();
    editCase(this.root, this.card, t => {
      this.pickSample(t);
      if (this.transient) void this.persist();
    }, test);
  }
  private pickSample(test: Example) {
    this.input.value = this.card.stdin = test.stdin;
    this.card.expected = test.expected;
    if (this.expected) this.expected.value = test.expected;
    this.updateSamples();
    this.invalidate("已切换样例，请重新运行。");
    this.changed();
  }
  private updateSamples() {
    if (!this.samples) return;
    const tests = casesOf(this.card);
    this.samples.hidden = !tests.length;
    this.suite.hidden = !tests.length;
    this.samples.replaceChildren(...[...tests.map(t => t.label), "自定义"].map(t => el("option", "", t)));
    const idx = tests.findIndex(t => t.stdin === this.card.stdin && t.expected === this.card.expected);
    this.samples.selectedIndex = idx === -1 ? tests.length : idx;
    this.testList.replaceChildren();
    if (this.card.cases.length) {
      this.testList.append(el("div", "lab-caption", "自定义样例 · 点名称编辑"));
      for (const test of this.card.cases) {
        this.testList.append(action(test.label, () => this.editSample(test), "lab-soft", "edit"));
      }
    }
  }
  private section(target: "meta" | "trace" | "code") {
    if (target !== "trace") this.player?.pause();
    this.root.dataset.panel = target;
    this.tabCode.setAttribute("aria-pressed", String(target === "code"));
    this.tabTrace.setAttribute("aria-pressed", String(target === "trace"));
    this.tabNotes.setAttribute("aria-pressed", String(target === "meta"));
    this.jot.hidden = !this.player || target === "code";
    this.meta.hidden = target !== "meta" && (target !== "code" || this.python);
    this.display.hidden = !this.meta.hidden;
    this.code.requestMeasure();
  }
  private idle(message = "") {
    this.jot.hidden = true;
    const ex = lessons.get(this.card.id);
    const container = el("div", "lab-idle");
    const eyebrow = el("div", "lab-eyebrow");
    eyebrow.append(icon("sort"), ex ? ex.folder + "   /   " + this.card.tags : "Python · 本机演练");
    container.append(eyebrow, el("h2", "", this.card.title || "观察代码怎样运行"));
    if (message) container.append(el("div", "lab-tip", message));
    if (ex) {
      container.append(el("p", "", ex.idea));
      const question = el("div", "lab-think");
      question.append(el("b", "", "带着问题运行"), el("p", "", ex.question));
      container.append(question);
    } else {
      container.append(el("p", "", "点「运行演练」后，按行查看变量、列表和调用栈。代码和输入只在这份副本里改动。"));
    }
    container.append(el("small", "", "本机 Python 3.14 · 适合可信的小型算法。支持标准输入与常用算法模块，不载入项目文件。"));
    this.display.replaceChildren(container);
  }
  private buildMeta() {
    const c = this.card;
    const ex = lessons.get(c.id);
    const set = (k: "title" | "folder" | "tags" | "cost" | "notes" | "expected" | "trigger", value: string) => {
      c[k] = value;
      if (k === "title") this.title.textContent = value || "未命名算法";
      if (k === "expected") { this.player?.reportResult(); this.updateSamples(); }
      this.changed();
    };
    this.stage = select("练习进度", stages, c.stage, i => { c.stage = i; this.changed(); }, "lab-stage");
    const line = el("div", "lab-meta-row");
    line.append(field("标题", textInput(c.title, "给这张卡命名", 90, v => set("title", v))), field("进度", this.stage));
    this.meta.append(line);
    if (c.origin) this.meta.append(el("div", "lab-origin", "收录自  " + c.origin + "  ·  不与原文件联动"));
    const folder = textInput(c.folder, "我的算法", 48, v => set("folder", v));
    const folders = el("datalist");
    folders.id = "lab-folders";
    folder.setAttribute("list", folders.id);
    for (const name of new Set([...shelf.cards.values()].map(x => x.folder).filter(Boolean))) folders.append(el("option", "", name));
    const group = el("div", "lab-meta-row lab-two");
    group.append(field("分类", folder), field("标签", textInput(c.tags, "空格分隔", 128, v => set("tags", v))));
    this.meta.append(group, folders);
    if (ex) {
      const guide = el("details", "lab-guide");
      guide.append(el("summary", "", "算法思路与练习问题"), el("p", "", ex.idea), el("p", "", ex.question));
      this.meta.append(guide);
    }
    this.meta.append(field("我的心得", textInput(c.notes, "哪一步最关键？能写出反例吗？", 18000, v => set("notes", v), 4), "lab-notes"));
    this.meta.append(this.markList);
    this.marks();
    this.meta.append(field("时间与空间复杂度", textInput(c.cost, "如 O(n log n)", 256, v => set("cost", v))));
    if (this.python) {
      this.expected = textInput(c.expected, "可选，结束时核对输出", 8192, v => set("expected", v), 2);
      this.meta.append(field("预期输出", this.expected), this.testList);
    }
    const trigger = textInput(c.trigger, "例如 mysort", 32, () => {});
    trigger.oninput = () => {
      trigger.value = trigger.value.replace(/[^A-Za-z0-9_]/g, "");
      set("trigger", trigger.value);
    };
    this.meta.append(field("补全短名 · 在同语言空行输入 kb_ 加短名", trigger, "lab-trigger"));
    const actions = el("div", "lab-meta-ops");
    actions.append(action("另存一份", () => this.nav.copy(c), "lab-soft", "copy"));
    if (ex) actions.append(action("取原例副本", () => this.nav.copy(initial(c.id)), "lab-soft"));
    if (!this.transient) actions.append(action(c.archived ? "恢复到列表" : "归档", () => {
      c.archived = !c.archived;
      this.changed();
      this.nav.back();
    }, "lab-soft", "archive"));
    this.meta.append(actions);
  }
  private writeMark(original?: Mark) {
    const player = this.player;
    if (!original && !player) return;
    player?.pause();
    const m = original ?? player!.mark();
    const body = textInput(m.text, "记下这一刻的疑问或发现…", 700, () => {}, 4);
    body.setAttribute("aria-label", "步骤心得");
    sheet(this.root, "记录执行瞬间 · L" + m.line, "保存心得", async () => {
      if (!body.value.trim()) throw Error("请写下心得");
      const isNew = !this.card.marks.includes(m);
      if (isNew && this.card.marks.length >= 80) throw Error("每张卡最多 80 条步骤心得");
      m.text = body.value;
      if (isNew) this.card.marks.unshift(m);
      this.marks();
      this.changed();
      if (!await this.persist()) throw Error("未存入本机，请保留草稿后再试");
    }, el("p", "lab-origin", m.state), body);
    body.focus();
  }
  private marks() {
    this.markList.replaceChildren();
    for (const m of this.card.marks) {
      const row = el("div", "lab-mark");
      const ready = this.player?.matches(m);
      const go = action("L" + m.line + " · " + (ready ? "回到这一步" : "步骤快照"), () => {
        if (!this.player?.matches(m)) return;
        this.section("trace");
        this.player.go(m.step);
      }, "lab-jump");
      go.disabled = !ready;
      const top = el("div", "lab-row");
      top.append(go, action("编辑心得", () => this.writeMark(m), "lab-icon", "edit"));
      row.append(top, el("span", "", m.text), el("small", "", m.state));
      if (!ready) row.append(el("small", "", "用同一代码与输入重新演练后可跳转。"));
      this.markList.append(row);
    }
  }
  private toggleStar() {
    this.card.favorite = !this.card.favorite;
    this.star.setAttribute("aria-pressed", String(this.card.favorite));
    this.changed();
    if (this.transient) void this.persist();
  }
  private status(text: string) {
    this.storage.classList.toggle("lab-save-copy", this.transient);
    this.storage.textContent = text;
    this.storage.title = text;
    this.storage.setAttribute("aria-label", text);
  }
  private changed(userEdit = true) {
    if (userEdit) this.edited = true;
    this.dirty = true;
    window.clearTimeout(this.debounce);
    this.status(this.transient ? "收录副本" : "待保存");
    if (!this.transient) this.debounce = window.setTimeout(() => void this.persist(), 320);
  }
  async persist() {
    window.clearTimeout(this.debounce);
    if (this.transient) { this.transient = false; this.dirty = true; }
    if (this.writing) await this.writing;
    if (!this.dirty) return true;
    this.dirty = false;
    this.status("保存中");
    const job = shelf.save(this.card).then(conflict => {
      if (conflict) {
        this.warning.textContent = "另一窗口已修改这张卡，当前内容已另存为冲突副本。";
        this.title.textContent = this.card.title;
      } else if (this.warning.textContent?.startsWith("没有保存成功")) {
        this.warning.textContent = "";
      }
      this.status(this.dirty ? "待保存" : "已存本机");
      return true;
    }).catch(e => {
      this.dirty = true;
      this.status("重试保存");
      this.warning.textContent = "没有保存成功：" + errorText(e);
      return false;
    });
    this.writing = job;
    const ok = await job;
    if (job === this.writing) this.writing = undefined;
    return ok;
  }
  async flush() {
    if (this.transient) return true;
    if (this.writing) await this.writing;
    return !this.dirty || await this.persist();
  }
  draft() { return this.transient && this.edited ? this.card : undefined; }
  // A quick visualization is deliberately not a new library entry. If
  // the learner edited the temporary copy, ask before dropping that work.
  async beforeLeave() {
    if (!this.transient || !this.edited) return this.flush();
    if (this.root.querySelector("dialog[open]")) return false;
    return new Promise<boolean>(resolve => {
      const skip = action("不保留副本", () => { resolve(true); dlg.close(); }, "lab-discard");
      const dlg = sheet(this.root, "收录这次练习吗？", "收录并退出", async () => {
        if (!await this.persist()) throw Error("保存失败，请返回练习后重试");
        resolve(true);
      }, el("p", "", "这份副本有修改。收录后可以继续练习，原来的源文件不会改变。"), skip);
      dlg.addEventListener("close", () => resolve(false), { once: true });
    });
  }
  private newFile() {
    this.player?.pause();
    const card = this.card;
    const name = (card.trigger || card.title || "practice").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/^\.+/, "").slice(0, 64) + "." + card.ext;
    const box = textInput(name, "新文件名", 110, () => {});
    sheet(this.root, isNative ? "另存为新文件" : "下载代码", isNative ? "创建" : "下载", async () => {
      const file = box.value.trim();
      if (!file || file.startsWith(".") || /[\\/:*?"<>|\x00-\x1f]/.test(file) || !/\.[\w+-]+$/.test(file)) throw Error("请输入带扩展名的有效文件名");
      if (!await this.flush()) throw Error("请先保存卡片");
      if (isNative) {
        const path = await call<string>("learning.newFile", { path: this.path, name: file, code: card.code });
        if (!path) throw Error("创建失败，请检查目录或更换文件名");
        if (!this.destroyed) this.nav.close();
      } else {
        const anchor = el("a");
        anchor.href = URL.createObjectURL(new Blob([card.code], { type: "text/plain" }));
        anchor.download = file;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(anchor.href), 5000);
      }
    }, el("p", "", isNative ? "创建在当前文件旁，不覆盖已有文件。" : "只保存练习代码，不含输入与笔记。"), field("文件名", box));
  }
  private point = (n: number, kind: string) => {
    if (this.destroyed) return;
    const doc = this.code.state.doc;
    const at = n > 0 && n <= doc.lines ? doc.line(n).from : -1;
    this.sourceLine.hidden = at < 0;
    this.sourceLine.textContent = at < 0 ? "" : "L" + n + "  " + doc.line(n).text.trim();
    const deco = at < 0 ? [] : EditorView.decorations.of(Decoration.set([
      Decoration.line({ class: "lab-line is-" + kind }).range(at),
    ]));
    this.code.dispatch({ effects: [
      this.highlight.reconfigure(deco), ...(at < 0 ? [] : [EditorView.scrollIntoView(at, { y: "nearest", yMargin: 22 })]),
    ] });
  };
  private invalidate(message: string) {
    this.stop();
    this.idle(message);
    this.marks();
    // Never dispatch to CodeMirror while it's in an update listener.
    queueMicrotask(() => this.point(0, ""));
  }
  private stop() {
    this.player?.pause();
    this.player = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    clearTimeout(this.timer);
    this.runButton.replaceChildren(icon("play"), el("span", "", "运行演练"));
    this.suite.disabled = false;
    this.runButton.classList.remove("busy");
    this.runButton.setAttribute("aria-label", "运行演练");
  }
  private failure(text: string, line = 0) {
    this.stop();
    this.point(line, "error");
    this.display.replaceChildren(el("div", "lab-error lab-failure", text));
    this.jot.hidden = true;
  }
  run(batch = false) {
    if (!this.python || this.destroyed || this.root.querySelector("dialog[open]")) return;
    if (this.worker) { this.invalidate("已停止，可以修改后重试。"); return; }
    this.stop();
    this.point(0, "");
    this.section("trace");
    this.display.scrollTop = 0;
    this.marks();
    if (!this.card.code.trim()) { this.failure("先在练习区写几行 Python。"); return; }
    const tests = batch ? casesOf(this.card) : [];
    this.suite.disabled = true;
    const busy = el("div", "lab-busy", "加载本机 Python 3.14…");
    this.display.replaceChildren(busy);
    this.runButton.replaceChildren(icon("stop"), el("span", "", "停止"));
    this.runButton.setAttribute("aria-label", "停止");
    this.runButton.classList.add("busy");
    try {
      const worker = this.worker = new Worker(new URL("./trace.worker.ts", import.meta.url), { type: "module" });
      this.timer = window.setTimeout(() => this.failure("本机解释器启动超时，请重试。"), 20000);
      worker.onerror = e => {
        if (this.worker !== worker) return;
        e.preventDefault();
        this.failure("演练加载失败：" + e.message);
      };
      worker.onmessage = ({ data }: MessageEvent<{ ready?: boolean; progress?: number; rows?: Row[]; result?: Trace; error?: string }>) => {
        if (this.worker !== worker || this.destroyed) return;
        if (data.ready || data.progress) {
          busy.textContent = batch ? "正在对照样例 " + (data.progress ?? 0) + " / " + tests.length : "正在执行并记录变化…";
          window.clearTimeout(this.timer);
          this.timer = window.setTimeout(() => this.failure("已停止：运行过久。请缩小输入或检查循环。"), 6000);
          return;
        }
        this.stop();
        if (data.rows) {
          this.display.replaceChildren(matrix(tests, data.rows, test => {
            this.pickSample(test);
            this.run();
          }));
          if (data.rows.some(row => !row.problem)) this.practiced();
          return;
        }
        const result = data.result;
        if (!result?.steps.length) {
          this.failure(data.error || result?.problem || "没有可执行的语句。", result?.line);
          return;
        }
        if (!result.problem) this.practiced();
        const player = this.player = new Player(this.card, result, this.point);
        this.display.replaceChildren(player.root);
        this.marks();
        this.jot.hidden = false;
        if (!this.display.hidden) player.begin();
      };
      worker.postMessage({ source: this.card.code, stdin: this.card.stdin, inputs: tests.map(t => t.stdin) });
    } catch (e) { this.failure(errorText(e)); }
  }
  private practiced() {
    if (this.card.stage !== 0) return;
    this.card.stage = 1;
    if (this.stage) this.stage.selectedIndex = 1;
    this.changed(false);
  }
  key(action: string) {
    if (action === "dismiss") { (document.activeElement as HTMLElement | null)?.blur(); return; }
    if (!this.code.hasFocus) return;
    const match = action.match(/^insert:([\s\S]+?)(?::(\d+))?$/);
    if (match) {
      const range = this.code.state.selection.main;
      this.code.dispatch({ changes: { from: range.from, to: range.to, insert: match[1] },
        selection: { anchor: range.from + Number(match[2] ?? match[1].length) }, userEvent: "input.type" });
      return;
    }
    const actions = new Map(Object.entries({ undo, redo, indent: indentMore, dedent: indentLess, comment: toggleComment,
      left: cursorCharLeft, right: cursorCharRight, up: cursorLineUp, down: cursorLineDown, backspace: deleteCharBackward }));
    actions.get(action)?.(this.code);
  }
  destroy() {
    this.destroyed = true;
    this.fit?.disconnect();
    cancelAnimationFrame(this.frame);
    window.clearTimeout(this.debounce);
    this.stop();
    document.removeEventListener("visibilitychange", this.visibility);
    this.code.destroy();
    this.root.remove();
  }
}
