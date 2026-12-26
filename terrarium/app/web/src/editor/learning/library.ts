import type { Extension } from "@codemirror/state";
import { basename } from "../../host";
import { modes, plain, suffix } from "../languages";
import { el } from "../study";
import { Practice } from "./practice";
import { blank, defaultFolder, duplicate, lessons, MAX_CODE, shelf, stages, type Card } from "./store";
import { action, errorText, field, icon, select, sheet, textInput, type Icon } from "./ui";
import "./learning.css";

export type Capture = { code: string; notes?: string; location?: string; selected?: boolean };
export type Entry = "library" | "capture" | "visualize";
const category = (c: Card) => c.folder.trim() || defaultFolder;
const glyphs = new Map<string, Icon>([["排序", "sort"], ["查找与区间", "find"], ["数据结构", "grid"], ["图与递归", "tree"], ["动态规划", "steps"]]);
const folderIcon = (name: string) => glyphs.get(name) ?? "box";
const tagged = (c: Card) => c.tags.split(/[,，、#\s]+/).filter(Boolean);
const extension = (path: string) => {
  const ext = suffix(path).replace(/^\./, "");
  return /^[a-z0-9_+-]{1,24}$/i.test(ext) ? ext : "txt";
};
const stats = (c: Card) => c.marks.length + (c.notes.trim() ? 1 : 0);
const sortOptions = ["最近修改", "按标题", "按分类"];
// An iPad tab switch can tear down the modal without a close gesture.
// Keep the last few edited, unsaved practice copies in this page only.
const drafts = new Map<string, Card>();
export class Library {
  private dialog = el("dialog", "learn-root");
  private path: string;
  private language: string;
  private style: Extension;
  private capture: Capture;
  private ready = false;
  private destroyed = false;
  private navigating = false;
  private current?: Practice;
  private warning = el("div", "lab-warning");
  private filter = "all";
  private folder = "";
  private status = 0;
  private sort = 0;
  private term = "";
  private nav = el("nav", "lab-nav");
  private list = el("div", "lab-list");
  private area = el("div", "lab-main");
  private search = el("input");
  private onclose: () => void;

  constructor(style: Extension, path: string, language: string, capture: Capture, onclose: () => void) {
    this.path = path;
    this.style = style;
    this.language = language;
    this.capture = capture;
    this.onclose = onclose;
    this.dialog.setAttribute("aria-label", "算法知识库");
    this.dialog.oncancel = e => {
      e.preventDefault();
      if (this.current) void this.home();
      else void this.close();
    };
    this.dialog.addEventListener("keydown", e => {
      if (e.isComposing || this.dialog.querySelector("dialog[open]")) return;
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && this.current) {
        e.preventDefault(); e.stopPropagation(); this.current.run();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault(); e.stopPropagation(); if (this.current) void this.home();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && this.current) {
        e.preventDefault(); e.stopPropagation(); void this.current.persist();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !this.current) {
        e.preventDefault(); this.search.focus();
      }
    }, true);
    this.dialog.append(el("div", "lab-busy", "正在打开本机知识库…"));
    document.body.append(this.dialog);
    this.dialog.showModal();
  }
  async open(entry: Entry) {
    await this.reload();
    if (this.destroyed) return;
    this.ready = true;
    this.draw();
    if (entry === "visualize" && drafts.has(this.path)) return;
    if (entry !== "library") this.collect(entry === "visualize");
  }
  private async reload() {
    try {
      await shelf.refresh();
      this.warning.textContent = shelf.warning;
    } catch (e) {
      this.warning.textContent = "本机读取失败，已保留现有内容：" + errorText(e);
    }
  }
  command(action: string) {
    if (!this.ready || this.dialog.querySelector("dialog[open]")) return;
    if (action === "run") this.current?.run();
    else if (action === "library" && this.current) void this.home();
  }
  key(action: string) { this.current?.key(action); }
  private async leave() {
    if (this.destroyed || this.navigating) return false;
    this.navigating = true;
    const current = this.current;
    if (current && !await current.beforeLeave()) { this.navigating = false; return false; }
    if (this.destroyed) return false;
    current?.destroy();
    this.current = undefined;
    this.navigating = false;
    return true;
  }
  async close(force = false) {
    if (force) {
      this.destroyed = true;
      const draft = this.current?.draft();
      if (draft) {
        drafts.set(this.path, draft);
        if (drafts.size > 6) drafts.delete(drafts.keys().next().value!);
      }
      if (this.current) { void this.current.flush(); this.current.destroy(); }
    } else if (!await this.leave()) return;
    this.destroyed = true;
    this.dialog.close();
    this.dialog.remove();
    this.onclose();
  }
  private async home() {
    if (!await this.leave()) return;
    await this.reload();
    if (!this.destroyed) this.draw();
  }
  private async practice(card: Card, preview = false, recovered = false) {
    if (!await this.leave() || this.destroyed) return;
    this.current = new Practice(card, this.style, this.path, {
      back: () => void this.home(), close: () => void this.close(),
      copy: original => void this.practice(duplicate(original)),
    }, preview, recovered);
    this.dialog.replaceChildren(this.current.root);
    this.dialog.focus({ preventScroll: true });
  }
  private collect(transient = false) {
    if (this.capture.code.length > MAX_CODE || (this.capture.notes?.length ?? 0) > 18000) {
      this.warning.textContent = "收录上限为 48,000 个代码字符和 18,000 个心得字符。请先在编辑器选取更短的代码。";
      return;
    }
    const name = basename(this.path);
    const loc = this.capture.location || (this.capture.selected ? "选区" : "");
    const title = [name.replace(/\.[^.]+$/, ""), loc].filter(Boolean).join(" · ");
    const card = blank({ title: title.slice(0, 90), language: this.language, code: this.capture.code, notes: this.capture.notes ?? "",
      ext: extension(this.path), origin: [name, loc].filter(Boolean).join(" · ").slice(0, 256) });
    void this.practice(card, transient);
  }
  private newCard() {
    const names = [...new Set(["Python", this.language, "C++", "JavaScript", "TypeScript", "Java", "C", "Go", "Rust", "SQL", ...modes.map(m => m.name), plain])];
    const language = select("语言", names, 0, () => {});
    const title = textInput("", "例如：离散化模板", 90, () => {});
    const folder = textInput(this.folder || defaultFolder, "分类", 48, () => {});
    sheet(this.dialog, "新建知识卡", "创建", async () => {
      const name = names[language.selectedIndex];
      const ext = name === "Python" ? "py" : name === this.language ? extension(this.path) :
        modes.find(m => m.name === name)?.extensions.find(e => /^[a-z0-9_+-]{1,24}$/i.test(e)) ?? "txt";
      if (!title.value.trim()) throw Error("请输入标题");
      await this.practice(blank({ title: title.value.trim(), folder: folder.value.trim() || defaultFolder, language: name, ext }));
    }, field("标题", title), field("分类", folder), field("语言", language),
    el("small", "", "所有语言都能收录和复用。逐步可视化目前支持 Python。"));
    title.focus();
  }
  private backup() {
    const original = shelf.export();
    const box = textInput(original, "粘贴知识库 JSON", 8_000_000, () => {}, 6);
    const copy = action("选中备份文本", () => { box.focus(); box.select(); }, "lab-soft", "copy");
    sheet(this.dialog, "本机知识库备份", "导入为副本", async () => {
      if (box.value === original) throw Error("请先粘贴另一份备份。当前内容不会被覆盖。");
      const n = await shelf.restore(box.value);
      await this.reload();
      this.resetFilters();
      this.draw();
      this.warning.textContent = "已导入 " + n + " 张副本，未执行任何代码。";
    }, el("p", "", "复制下方 JSON 并自行妥善保存，含已修改的示例、代码和心得。卸载前请先备份。恢复时粘贴备份，每条另存为副本，不覆盖现有卡片。"),
    field("备份文本", box), copy);
  }
  private resetFilters() {
    this.term = this.folder = "";
    this.filter = "all";
    this.status = 0;
    this.search.value = "";
  }
  private draw() {
    const top = el("div", "lab-top");
    const name = el("h2");
    name.append(icon("books"), "算法知识库");
    const collect = this.capture.selected ? "收录选区" : "收录当前代码";
    top.append(name, action(collect, () => this.collect(), "lab-capture lab-soft", "save"),
      action("新建", () => this.newCard(), "lab-primary", "plus"), action("完成", () => void this.close(), "lab-close"));
    const home = el("div", "lab-home");
    const filters = el("div", "lab-filters");
    const search = el("label", "lab-search");
    this.search = el("input");
    this.search.placeholder = "搜索标题、标签、代码与心得";
    this.search.setAttribute("aria-label", this.search.placeholder);
    this.search.type = "search";
    this.search.value = this.term;
    this.search.oninput = () => { this.term = this.search.value; this.results(); };
    search.append(icon("find"), this.search);
    filters.append(search, select("筛选进度", ["全部进度", ...stages], this.status, n => { this.status = n; this.results(); }),
      select("排序方式", sortOptions, this.sort, n => { this.sort = n; this.results(); }, "lab-sort"));
    this.area.replaceChildren(filters, this.list);
    const draft = drafts.get(this.path);
    if (draft) {
      const bar = el("div", "lab-resume");
      bar.append(el("span", "", "切换标签前有未收录的练习"), action("接着练习", () => {
        drafts.delete(this.path);
        void this.practice(draft, true, true);
      }, "lab-soft"), action("用当前代码", () => this.collect(true), "lab-soft"));
      this.area.insertBefore(bar, this.list);
    }
    home.append(this.nav, this.area);
    this.dialog.replaceChildren(top, this.warning, home);
    this.navigation();
    this.results();
    this.dialog.focus({ preventScroll: true });
  }
  private navigation() {
    this.nav.replaceChildren();
    const cards = [...shelf.cards.values()], live = cards.filter(c => !c.archived);
    const item = (key: string, name: string, glyph: Icon, count: number, folder = "") => {
      const b = action(name, () => {
        this.filter = key; this.folder = folder;
        this.navigation();
        this.results();
      }, "lab-nav-item", glyph);
      b.setAttribute("aria-pressed", String(key === this.filter && this.folder === folder));
      b.append(el("small", "", String(count)));
      this.nav.append(b);
    };
    item("all", "全部卡片", "grid", live.length);
    item("stars", "我的收藏", "star", live.filter(c => c.favorite).length);
    item("mine", "个人收录", "note", live.filter(c => !lessons.has(c.id)).length);
    item("marked", "有心得", "edit", live.filter(stats).length);
    this.nav.append(el("div", "lab-caption", "分类"));
    const folders = new Map<string, number>();
    for (const c of live) folders.set(category(c), (folders.get(category(c)) ?? 0) + 1);
    for (const [folder, count] of folders) item("folder", folder, folderIcon(folder), count, folder);
    this.nav.append(el("div", "lab-caption", "本机"));
    item("archive", "已归档", "archive", cards.length - live.length);
    this.nav.append(action("备份与导入", () => this.backup(), "lab-nav-item", "copy"));
  }
  private hero(live: Card[]) {
    const recent = live.filter(c => c.stage === 1 && c.updated).sort((a, b) => b.updated - a.updated)[0];
    const card = recent ?? live.find(c => c.id === "bubble") ?? live[0];
    if (!card) return;
    const hero = action(card.title || "未命名", () => void this.practice(card), "lab-hero");
    const copy = el("div");
    const label = el("span", "lab-eyebrow", recent ? "继续练习" : "推荐起点");
    label.prepend(icon("play"));
    const title = el("strong", "", card.title || "未命名");
    title.append(icon("forward"));
    const hint = card.id === "bubble" ? "看清一次比较、一次交换，以及最大值怎样移到末尾。" :
      category(card) + "   ·   " + card.language + (stats(card) ? "   ·   " + stats(card) + " 条心得" : "");
    copy.append(label, title, el("span", "lab-hero-caption", hint));
    const art = el("div", "lab-art");
    art.setAttribute("aria-hidden", "true");
    const values = card.stdin.trim().split(/\s+/).map(Number);
    const bars = values.length >= 2 && values.length <= 7 && values.every(v => v > 0 && v < 100 && Number.isInteger(v));
    for (const n of bars ? values : []) {
      const bar = el("span", "", String(n));
      bar.style.height = (18 + n * 48 / Math.max(...values)) + "px";
      art.append(bar);
    }
    if (!bars) { art.classList.add("lab-art-glyph"); art.append(icon(folderIcon(category(card)))); }
    hero.replaceChildren(copy, art);
    return hero;
  }
  private results() {
    const words = this.term.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const cards = [...shelf.cards.values()].filter(c => {
      if (c.archived !== (this.filter === "archive") || this.filter === "stars" && !c.favorite ||
          this.filter === "mine" && lessons.has(c.id) || this.filter === "marked" && !stats(c) ||
          this.status && c.stage !== this.status - 1 || this.folder && this.folder !== category(c)) return false;
      if (!words.length) return true;
      const haystack = [c.title, c.folder, c.tags, c.code, c.notes, c.language, c.trigger, c.cost, c.origin,
        lessons.get(c.id)?.idea, ...c.marks.map(m => m.text)].join("\n").toLowerCase();
      return words.every(w => haystack.includes(w));
    });
    cards.sort((a, b) => this.sort === 1 ? a.title.localeCompare(b.title, "zh") :
      this.sort === 2 ? category(a).localeCompare(category(b), "zh") : b.updated - a.updated);
    this.list.replaceChildren();
    if (!words.length && this.filter === "all" && !this.status) {
      const hero = this.hero(cards);
      if (hero) this.list.append(hero);
    }
    const head = el("div", "lab-columns lab-caption");
    head.append(el("span", "", "算法与示例  ·  " + cards.length), el("span", "", "分类"), el("span", "", "进度"));
    this.list.append(head);
    for (const card of cards) {
      const row = el("div", "lab-item");
      const open = action(card.title || "未命名", () => void this.practice(card), "lab-columns lab-entry");
      open.dataset.id = card.id;
      const title = el("span", "lab-entry-title");
      const badge = el("i", "lab-badge " + folderIcon(category(card)));
      badge.append(icon(folderIcon(category(card))));
      const name = el("span");
      name.append(el("b", "", card.title || "未命名"));
      const meta = [card.language, ...tagged(card).slice(0, 3)];
      if (stats(card)) meta.push(stats(card) + " 条心得");
      name.append(el("small", "", meta.join("  ·  ")));
      title.append(badge, name);
      const stage = el("span", "lab-level status-" + card.stage, stages[card.stage]);
      open.replaceChildren(title, el("span", "lab-type", category(card)), stage);
      const toggle = action(card.favorite ? "取消收藏" : "收藏", async () => {
        if (toggle.disabled) return;
        toggle.disabled = true;
        card.favorite = !card.favorite;
        try {
          const conflict = await shelf.save(card);
          if (conflict) { await this.reload(); this.warning.textContent = "其他窗口修改过此卡，当前收藏已另存副本。"; }
        } catch (e) { this.warning.textContent = "收藏未保存：" + errorText(e); }
        if (row.isConnected) { this.navigation(); this.results(); }
      }, "lab-icon lab-star", "star");
      toggle.setAttribute("aria-pressed", String(card.favorite));
      row.append(open, toggle);
      this.list.append(row);
    }
    if (!cards.length) {
      const empty = el("div", "lab-empty");
      empty.append(el("p", "", "没有匹配的知识卡"), action("查看全部", () => { this.resetFilters(); this.draw(); }, "lab-soft"));
      this.list.append(empty);
    }
    this.list.scrollTop = 0;
  }
}
