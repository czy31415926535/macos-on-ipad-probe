import { language } from "@codemirror/language";
import { commentStyle } from "./languages";
import { Compartment, EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, lineNumbers, WidgetType } from "@codemirror/view";
import { Anchors, blockAt, selection, spanName, type Note, type Span } from "./studyAnchors";
import { ask, button, el, notice, store } from "./study";

export type Draft = { note: Note; original: string };

class Comment extends WidgetType {
  readonly value: string;
  readonly pick: () => void;
  constructor(value: string, pick: () => void) { super(); this.value = value; this.pick = pick; }
  toDOM() {
    const widget = el("div", "study-comment");
    widget.append(button(this.value, this.pick));
    return widget;
  }
}

// A second, read-only view over the original immutable Text. Neither the
// selection, scroll position, diagnostics, breakpoints nor run text are replaced.
export class Review {
  readonly path: string;
  private code: EditorView;
  private anchors: Anchors;
  private root = el("section", "study-root review");
  private list = el("div", "study-list");
  private form = el("div", "study-form");
  private input = el("textarea");
  private query = el("input");
  private target = el("div", "study-target");
  private count = el("strong");
  private saveButton = button("保存", () => void this.save(), "primary");
  private splitButton = button("分栏", () => this.mode(false));
  private inlineButton = button("# 行内", () => this.mode(true));
  private decorations = new Compartment();
  private notes: Note[] = [];
  private hits = new Map<string, Span | null>();
  private span: Span | null = null;
  private chosen = "";
  private editing = "";
  private original = "";
  private clicked = 1;
  private initial: Span | null;
  private busy = false;
  private ready = false;
  private inline = false;

  constructor(path: string, source: EditorView, style: Extension, draft: Draft | undefined, done: () => void) {
    this.path = path;
    this.inlineButton.textContent = commentStyle(source.state)[0] + " 行内";
    this.initial = selection(source.state);
    this.clicked = source.state.doc.lineAt(source.state.selection.main.head).number;
    this.anchors = new Anchors(source.state.doc);
    const head = el("header");
    const modes = el("div", "study-modes");
    modes.append(this.splitButton, this.inlineButton);
    head.append(el("strong", "study-heading", "批注"), el("span", "grow", path.split("/").pop()), modes, button("完成", done, "finish"));
    const columns = el("div", "study-columns");
    const code = el("div", "study-code");
    const side = el("aside", "study-side");
    const tools = el("div", "study-row");
    tools.append(this.count, button("＋ 全文心得", () => this.point(null), "note-add"));
    this.query.type = "search";
    this.query.placeholder = "查找批注或行号";
    this.query.setAttribute("aria-label", this.query.placeholder);
    this.query.oninput = () => this.cards();
    this.input.rows = 3;
    this.input.setAttribute("aria-label", "心得内容");
    this.input.oninput = () => this.syncButton();
    this.input.onkeydown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.isComposing) {
        e.preventDefault(); void this.save();
      }
    };
    const actions = el("div", "study-row");
    actions.append(button("取消", () => this.reset()), this.saveButton);
    this.form.append(this.target, this.input, actions);
    this.form.hidden = true;
    side.append(tools, this.form, this.query, this.list);
    columns.append(code, side);
    this.root.append(head, columns);
    this.root.addEventListener("pointerdown", () => document.querySelector(".study-toast")?.remove());
    document.body.append(this.root);
    this.code = new EditorView({ parent: code, state: EditorState.create({ doc: source.state.doc, extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping, lineNumbers(), source.state.facet(language) ?? [],
      EditorState.tabSize.of(source.state.tabSize), style, this.decorations.of([]), EditorView.contentAttributes.of({ "aria-label": "批注代码预览" }),
      EditorView.domEventHandlers({ click: (e, view) => {
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos == null) return false;
        const line = view.state.doc.lineAt(pos).number;
        this.clicked = line;
        this.point(blockAt(view.state, line));
        return true;
      } }),
    ] }) });
    this.code.scrollDOM.scrollTop = source.scrollDOM.scrollTop;
    this.mode(false);
    this.list.textContent = "正在读取…";
    void this.load(draft);
  }

  destroy(): Draft | undefined {
    const draft = this.input.value.trim() && this.input.value !== this.original ? {
      note: this.note(), original: this.original,
    } : undefined;
    this.code.destroy();
    this.root.remove();
    return draft;
  }

  private async load(draft?: Draft) {
    try {
      const rows = await store<string[][]>("notes", this.path);
      if (!this.root.isConnected) return;
      this.notes = rows.map(row => JSON.parse(row[0]) as Note);
      for (const note of this.notes) this.hits.set(note.id, note.anchor && this.anchors.find(note.anchor));
      this.ready = true;
      if (draft) {
        this.editing = draft.note.id;
        this.original = draft.original;
        this.input.value = draft.note.text;
        const span = draft.note.anchor && this.anchors.find(draft.note.anchor);
        this.point(span);
        if (draft.note.anchor && !span) notice("草稿原位置已变化，请重新点选代码");
      } else if (this.initial) this.point(this.initial);
      this.cards();
      this.paint(true);
    } catch {
      this.list.textContent = "批注读取失败，请退出后重试";
    }
  }

  private mode(inline: boolean) {
    this.inline = inline;
    this.root.classList.toggle("inline", inline);
    this.splitButton.setAttribute("aria-pressed", String(!inline));
    this.inlineButton.setAttribute("aria-pressed", String(inline));
    this.paint(true);
  }

  private syncButton() {
    this.saveButton.disabled = !this.input.value.trim() || !this.ready || this.busy;
    this.saveButton.textContent = this.busy ? "保存中…" : this.editing ? "更新" : "保存";
  }

  private point(span: Span | null) {
    if (this.busy || !this.ready) return;
    this.span = span;
    this.chosen = this.editing;
    this.form.hidden = false;
    this.input.placeholder = span ? "这段代码为什么这样写？" : "写下思路、疑问或复盘…";
    this.target.replaceChildren(el("strong", "", span ? spanName(span) : "全文心得"));
    if (span) {
      const n = this.clicked >= span.start && this.clicked <= span.end ? this.clicked : span.start;
      const single = { start: n, end: n };
      const block = blockAt(this.code.state, n);
      const add = (label: string, range: Span) => {
        if (range.start !== span.start || range.end !== span.end) this.target.append(button(label, () => this.point(range)));
      };
      add("仅此行", single);
      add("代码块", block);
      if (this.initial) add("选区", this.initial);
    } else {
      this.target.append(button("光标处", () => this.point(blockAt(this.code.state, this.clicked))));
    }
    this.syncButton();
    this.mode(false);
    this.cards();
    this.input.focus({ preventScroll: true });
  }

  private reset() {
    if (this.busy) return;
    this.input.blur();
    this.input.value = this.editing = this.original = this.chosen = "";
    this.form.hidden = true;
    this.span = null;
    this.paint();
    this.cards();
  }

  private note(): Note {
    return { id: this.editing, text: this.input.value, anchor: this.span && this.anchors.make(this.span) };
  }

  private async save() {
    if (this.saveButton.disabled || this.busy) return;
    const note = this.note();
    note.text = note.text.trim();
    if (!note.id) {
      const bytes = crypto.getRandomValues(new Uint32Array(4));
      note.id = Array.from(bytes, n => n.toString(16).padStart(8, "0")).join("");
    }
    this.busy = true;
    this.syncButton();
    this.input.readOnly = true;
    try {
      await store("save", this.path, { id: note.id, body: JSON.stringify(note) });
      if (!this.root.isConnected) return;
      this.notes = [note, ...this.notes.filter(n => n.id !== note.id)];
      this.hits.set(note.id, this.span);
      this.query.value = "";
      this.busy = false;
      this.reset();
      this.pick(note);
      this.list.scrollTop = 0;
    } catch { notice("未能写入批注，内容已保留，请重试"); }
    finally { this.busy = false; this.input.readOnly = false; this.syncButton(); }
  }

  private pick(note: Note, edit = false) {
    if (this.busy) return;
    if (this.input.value.trim() && this.input.value !== this.original) return notice("请先保存或取消当前草稿");
    this.reset();
    this.chosen = note.id;
    this.span = this.hits.get(note.id) ?? null;
    if (edit) {
      this.editing = note.id;
      this.input.value = this.original = note.text;
      if (this.span) this.clicked = this.span.start;
      this.point(this.span);
      if (note.anchor && !this.span) notice("点击新位置重新关联，或作为全文心得保存");
    } else {
      this.mode(false);
      this.cards();
      this.list.querySelector(".chosen")?.scrollIntoView({ block: "nearest" });
    }
  }

  private async remove(note: Note) {
    if (this.busy) return;
    this.busy = true;
    try {
      await store("remove", this.path, { id: note.id });
      if (!this.root.isConnected) return;
      this.notes = this.notes.filter(n => n.id !== note.id);
      this.hits.delete(note.id);
      this.busy = false;
      if (this.chosen === note.id) this.reset();
      else { this.cards(); this.paint(); }
    } catch { notice("删除失败，批注已保留"); }
    finally { this.busy = false; this.syncButton(); }
  }

  private cards() {
    const q = this.query.value.trim().toLocaleLowerCase();
    this.count.textContent = "心得 · " + this.notes.length;
    this.query.hidden = this.notes.length < 2 && !q;
    this.list.replaceChildren();
    for (const note of this.notes) {
      const span = this.hits.get(note.id);
      const label = span ? spanName(span) : note.anchor ? "待定位 · 原 " + spanName(note.anchor) : "全文心得";
      if (q && !(note.text + " " + label).toLocaleLowerCase().includes(q)) continue;
      const item = el("article", this.chosen === note.id ? "chosen" : "");
      const bar = el("div", "study-row");
      const remove = () => ask("删除这条批注？", "只移除这条心得，不改动代码。", "删除", () => void this.remove(note));
      bar.append(button(label, () => this.pick(note), "grow anchor"));
      // Detached anchors are fingerprints, not text. Don't silently collect
      // the entire file when an exact block is no longer available.
      if (span || !note.anchor) bar.append(button("收录", () => {
        const doc = this.code.state.doc;
        const code = span ? doc.sliceString(doc.line(span.start).from, doc.line(span.end).to) : doc.toString();
        document.dispatchEvent(new CustomEvent("terrarium-collect", {
          detail: { code, path: this.path, location: label, notes: note.text, selected: !!span },
        }));
      }, "study-collect"));
      bar.append(button(note.anchor && !span ? "重定位" : "编辑", () => this.pick(note, true)),
        button("删除", remove, "remove"));
      item.append(bar, button(note.text, () => this.pick(note), "study-body"));
      this.list.append(item);
    }
    if (!this.list.childElementCount) this.list.append(el("p", "study-muted", q ? "没有找到匹配的批注" :
      "点一下代码，批注所在的代码块。也可以先在编辑器中选中几行，或写一条全文心得。"));
  }

  private paint(reveal = false) {
    const marks: Range<Decoration>[] = [];
    const doc = this.code.state.doc;
    const starts = new Set<number>();
    for (const note of this.notes) {
      const hit = this.hits.get(note.id);
      const line = doc.line(hit?.start ?? 1);
      if (hit) starts.add(line.from);
      if (this.inline && (hit || !note.anchor)) {
        const indent = hit ? line.text.match(/^\s*/)![0] : "";
        const body = (hit ? "" : "全文心得 · ") + note.text;
        const [prefix, suffix] = commentStyle(this.code.state);
        const text = body.split(/\r?\n/).map(s => indent + prefix + " " + s + suffix).join("\n");
        const widget = new Comment(text, () => this.pick(note));
        marks.push(Decoration.widget({ widget, block: true, side: -1 }).range(line.from));
      }
    }
    for (const pos of starts) marks.push(Decoration.line({ class: "study-mark" }).range(pos));
    if (this.span) {
      for (let i = this.span.start; i <= this.span.end; i++) marks.push(Decoration.line({ class: "study-hit" }).range(doc.line(i).from));
    }
    const set = EditorView.decorations.of(Decoration.set(marks, true));
    const effects = [this.decorations.reconfigure(set)];
    if (reveal && this.span) effects.push(EditorView.scrollIntoView(doc.line(this.span.start).from, { y: "center" }));
    this.code.dispatch({ effects });
    this.code.requestMeasure();
  }
}
