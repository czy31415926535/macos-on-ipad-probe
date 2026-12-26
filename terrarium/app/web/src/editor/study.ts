import { selectAll, isolateHistory, undo } from "@codemirror/commands";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { call } from "../host";
import { takeFocus } from "./focus";
import { isCodeFile as eligible } from "./languages";
import { Review, type Draft } from "./studyReview";
import "./study.css";

export async function store<T = unknown>(action: string, path: string, fields: Record<string, string> = {}): Promise<T> {
  const raw = await call<string>("study", { action, path, ...fields });
  if (typeof raw !== "string") throw Error("study unavailable");
  return JSON.parse(raw);
}

export function el<K extends keyof HTMLElementTagNameMap>(name: K, cls = "", text = "") {
  const e = document.createElement(name);
  e.className = cls;
  e.textContent = text;
  return e;
}

export function button(label: string, run: () => void, cls = "") {
  const b = el("button", cls, label);
  b.type = "button";
  b.onclick = run;
  return b;
}

export function notice(text: string, action?: () => void) {
  document.querySelector(".study-toast")?.remove();
  const toast = el("div", "study-toast", text);
  toast.setAttribute("role", "status");
  if (action) toast.append(button("撤销", () => { toast.remove(); action(); }));
  document.body.append(toast);
  setTimeout(() => toast.remove(), action ? 8500 : 3500);
}

export function ask(title: string, hint: string, verb: string, done: () => void) {
  if (document.querySelector(".study-dialog[open]")) return;
  const dlg = el("dialog", "study-dialog");
  const cancel = button("取消", () => dlg.close());
  const ok = button(verb, () => { dlg.close(); done(); }, "danger");
  dlg.append(el("strong", "", title), el("p", "", hint), cancel, ok);
  dlg.onclose = () => dlg.remove();
  document.body.append(dlg);
  dlg.showModal();
  cancel.focus();
}

type Version = [string, number, string];

const ttl = 30 * 60 * 1000;
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

export class Study {
  private view: EditorView;
  private path: () => string | null;
  private flush: () => void;
  private style: Extension;
  private review?: Review;
  private history?: HTMLElement;
  private expiry = 0;
  private epoch = 0;
  private last = 0;
  private changing = false;
  private drafts = new Map<string, Draft>();

  constructor(view: EditorView, path: () => string | null, flush: () => void, style: Extension) {
    this.view = view;
    this.path = path;
    this.flush = flush;
    this.style = style;
    window.setInterval(() => { void store("prune", "").catch(() => {}); }, 60000);
    window.addEventListener("keydown", e => {
      if (document.querySelector(".learn-root[open]")) return;
      if (e.key === "Escape" && !e.isComposing && (this.review || this.history) && !document.querySelector(".study-dialog[open]")) {
        e.preventDefault();
        this.close();
      }
    });
  }

  private snapshot(path: string, state: EditorState, why: string) {
    return store("snapshot", path, { title: why + " · " + state.doc.lines + " 行", body: JSON.stringify(state.doc.toString()) });
  }

  changed(u: ViewUpdate, mirrored: boolean) {
    const path = this.path();
    if (!eligible(path) || this.changing) return;
    if (this.review || this.history || document.querySelector(".study-dialog[open]")) {
      queueMicrotask(() => {
        if (path !== this.path()) return;
        this.close();
        notice("代码已改变，请重新打开。未提交的心得保留在本次会话。");
      });
    }
    if (mirrored || u.startState.readOnly) return;
    let major = false;
    u.changes.iterChangedRanges((a, b) => {
      if (b > a && (b - a >= 64 || b - a >= u.startState.doc.length / 2 || u.startState.doc.lineAt(a).number !== u.startState.doc.lineAt(b).number)) major = true;
    });
    const now = Date.now();
    if (!major && now >= this.last && now - this.last < 15000) return;
    this.last = now;
    void this.snapshot(path, u.startState, major ? "覆盖前" : "编辑前").catch(() => {
      this.last = 0;
      notice("本次历史备份失败，请检查设备空间或文件大小");
    });
  }

  close() {
    this.epoch++;
    clearTimeout(this.expiry);
    document.querySelector<HTMLDialogElement>(".study-dialog[open]")?.close();
    if (this.review) {
      const draft = this.review.destroy();
      if (draft) this.drafts.set(this.review.path, draft);
      else this.drafts.delete(this.review.path);
      this.review = undefined;
    }
    this.history?.remove();
    this.history = undefined;
    this.view.dom.inert = false;
    this.view.requestMeasure();
  }

  switchFile() {
    this.close();
    this.last = 0;
    document.querySelector(".study-toast")?.remove();
  }

  move(from: string, to?: string) {
    const path = this.path();
    if (path === from || path?.startsWith(from + "/")) this.switchFile();
    for (const [p, draft] of [...this.drafts]) {
      if (p !== from && !p.startsWith(from + "/")) continue;
      this.drafts.delete(p);
      if (to) this.drafts.set(to + p.slice(from.length), draft);
    }
  }

  command(action: string, path: string) {
    if (document.querySelector(".learn-root[open]")) return;
    if (!eligible(path) || path !== this.path() || this.changing || document.querySelector(".study-dialog[open]")) return;
    const toggle = (action === "notes" && this.review) || (action === "history" && this.history);
    if (action === "clear" && (this.review || this.history)) return notice("先退出浏览，再清空代码");
    this.close();
    if (toggle) return;
    if (action === "select") {
      selectAll(this.view);
      takeFocus(this.view);
      return;
    }
    const state = this.view.state;
    if (action === "clear") {
      if (state.readOnly || !state.doc.length) return notice(state.readOnly ? "当前只读" : "文件已是空白");
      ask("清空 " + path.split("/").pop() + "？", "先保留当前代码，30 分钟内可找回。不会删除文件或批注。", "清空代码",
        () => void this.replace(path, state, "", "清空前"));
      return;
    }
    document.querySelector(".study-toast")?.remove();
    this.view.contentDOM.blur();
    this.view.dom.inert = true;
    if (action === "notes") {
      this.review = new Review(path, this.view, this.style, this.drafts.get(path), () => this.close());
    } else {
      void this.showHistory(path);
    }
  }

  private async replace(path: string, state: EditorState, text: string, why: string, expires = Infinity) {
    if (this.changing || path !== this.path() || this.view.state.readOnly || state.doc !== this.view.state.doc) return;
    if (text === state.doc.toString()) return notice("与当前代码一致");
    const epoch = this.epoch;
    this.changing = true;
    try {
      try { await this.snapshot(path, state, why); }
      catch { return notice("未能保存安全副本，原文件未改动"); }
      if (Date.now() >= expires || epoch !== this.epoch || path !== this.path() || state.doc !== this.view.state.doc || this.view.state.readOnly) {
        return notice("文件或版本已变化，未替换");
      }
      this.close();
      this.view.dispatch({ changes: { from: 0, to: state.doc.length, insert: text }, selection: { anchor: 0 },
        annotations: isolateHistory.of("full"), userEvent: "input.study", scrollIntoView: true });
      this.flush();
      const result = this.view.state.doc;
      this.last = 0;
      notice(why === "清空前" ? "已清空 · 可从历史找回" : "已恢复 · 替换前已备份", () => {
        if (this.path() === path && result === this.view.state.doc && !this.view.state.readOnly) { undo(this.view); this.flush(); }
        else notice("文件已变化，请从历史恢复");
      });
    } finally { this.changing = false; }
  }

  private async showHistory(path: string) {
    const root = this.history = el("section", "study-root history");
    const head = el("header");
    head.append(el("strong", "", "最近 30 分钟"), el("span", "grow", path.split("/").pop()), button("完成", () => this.close()));
    const columns = el("div", "study-columns");
    const list = el("aside", "study-list", "读取中…");
    const detail = el("div", "study-detail");
    columns.append(list, detail);
    root.append(head, columns);
    document.body.append(root);
    let ticket = 0;
    let versions: Version[];
    const draw = () => {
      if (this.history !== root) return;
      document.querySelector<HTMLDialogElement>(".study-dialog[open]")?.close();
      const now = Date.now();
      versions = versions.filter(([, time]) => time + ttl > now);
      ticket++;
      list.replaceChildren();
      detail.replaceChildren();
      if (!versions.length) {
        list.append(el("p", "study-muted", "暂无可恢复的版本。编辑、覆盖或清空前会自动留存。"));
        return;
      }
      this.expiry = window.setTimeout(draw, Math.max(5, versions[versions.length - 1][1] + ttl - now + 1));
      for (const [id, time, title] of versions) {
        const pick = button(clock(time) + "   " + title, () => {
          const n = ++ticket;
          for (const item of list.children) item.classList.toggle("chosen", item === pick);
          detail.textContent = "读取中…";
          void store<string[][]>("read", path, { id }).then(rows => {
            if (this.history !== root || ticket !== n) return;
            if (!rows.length) { detail.textContent = "此版本已过期"; return; }
            const text = JSON.parse(rows[0][0]) as string;
            const state = this.view.state;
            const bar = el("div", "study-row");
            const restore = button("恢复此版", () => {
              ask("恢复至 " + clock(time) + "？", "将先备份当前内容，再替换代码。", "确认恢复",
                () => void this.replace(path, state, text, "恢复前", time + ttl));
            }, "primary");
            restore.disabled = state.readOnly || text === state.doc.toString();
            bar.append(el("span", "grow", text === state.doc.toString() ? "与当前代码一致" : "只读预览 · " + text.length + " 字符"), restore);
            detail.replaceChildren(bar, el("pre", "", text || "（空文件）"));
          }).catch(() => { if (ticket === n) detail.textContent = "版本读取失败"; });
        });
        list.append(pick);
      }
      (list.firstElementChild as HTMLButtonElement).click();
    };
    try { versions = await store<Version[]>("history", path); draw(); }
    catch { list.textContent = "历史读取失败，请稍后重试"; }
  }
}
