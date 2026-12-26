import { el } from "../study";
import { lessons, type Card, type Mark } from "./store";
import { action, icon, select } from "./ui";

type Values = { items: (number | string)[]; size: number };
const labels = { line: "执行", init: "初始化", compare: "比较", swap: "交换", write: "更新", output: "输出", call: "调用", return: "返回" };
type Frame = {
  line: number; kind: keyof typeof labels; name: string; points: number[];
  arrays: Record<string, Values>; values: Record<string, string>;
  changed: string[]; stack: string[]; checks: number; swaps: number; out: number; note: string;
};
export type Trace = { steps: Frame[]; stdout: string; problem: string; line: number; limited: boolean };

// Identifies the exact practice input/code pair for step notes. Not a
// security token: a different run should never silently reuse old positions.
export function stamp(card: Card) {
  const data = JSON.stringify([card.language, card.code, card.stdin]);
  let a = 0, b = 77;
  for (let i = 0; i < data.length; ++i) {
    a = Math.imul(a ^ data.charCodeAt(i), 16777619);
    b = Math.imul(b, 31) + data.charCodeAt(i) | 0;
  }
  return [data.length, a, b].join(":");
}
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const tempos = [1750, 950, 540, 260];
export const normalize = (s: string) => s.replace(/\r\n?/g, "\n").replace(/\n$/, "");
export class Player {
  readonly root = el("div", "lab-player");
  private card: Card;
  private trace: Trace;
  private stdout: string[];
  private highlight: (n: number, type: string) => void;
  private bubble: boolean;
  private index = 0;
  private speed = 1;
  private auto = 0;
  private important: number[];
  private full = false;
  private show = "";
  private caption = el("div", "lab-caption lab-step");
  private ruler = el("input", "lab-ruler");
  private controls = el("div", "lab-controls");
  private picker = el("div", "lab-pick");
  private header = el("div", "lab-counts");
  private chart = el("div", "lab-chart");
  private summary = el("div", "lab-summary");
  private variables = el("div", "lab-variables");
  private stack = el("div", "lab-stack");
  private report = el("div", "lab-report");
  private output = el("pre");
  private expected = el("div", "lab-expected");
  private start = action("回到开头", () => this.go(0), "lab-icon", "rewind");
  private back = action("上一步", () => this.step(-1), "lab-icon", "previous");
  private playButton = action("播放", () => this.auto ? this.pause() : this.play(), "lab-primary lab-icon lab-play", "play");
  private next = action("下一步", () => this.step(1), "lab-icon", "next");
  private end = action("跳到结尾", () => this.go(this.last), "lab-icon", "end");
  private predict = false;
  private question = el("div", "lab-predict");
  private answered = false;
  private previousArray = "";
  private markHash: string;
  private get last() { return this.trace.steps.length - 1; }
  private get stepData() { return this.trace.steps[this.index]; }
  private get delay() { return tempos[this.speed]; }

  constructor(card: Card, trace: Trace, highlight: (n: number, type: string) => void) {
    this.trace = trace;
    this.card = card;
    this.stdout = Array.from(trace.stdout);
    this.highlight = highlight;
    this.markHash = stamp(card);
    // Only explain the invariant for the original implementation. For any
    // edit the labels and counts come exclusively from observed events.
    this.bubble = card.code.trimEnd() === lessons.get("bubble")!.code.trimEnd();
    this.important = trace.steps.map((f, i) => i === 0 || i === this.last || f.kind !== "line" ||
      (this.bubble && f.line === 8) ? i : -1).filter(i => i >= 0);
    this.full = this.important.length <= 2 && this.last > 1;
    const tools = el("div", "lab-row lab-transport");
    const mode = select("步进方式", ["关键变化", "逐行"], +this.full, i => { this.full = !!i; this.pause(); this.sync(); });
    const speed = select("播放速度", ["0.5×", "1×", "2×", "4×"], this.speed, i => {
      this.speed = i;
      if (this.auto) this.play();
    });
    tools.append(mode, this.caption, speed);
    const buttons = el("div", "lab-row lab-buttons");
    buttons.append(this.start, this.back, this.playButton, this.next, this.end);
    this.ruler.type = "range";
    this.ruler.min = "0";
    this.ruler.step = "1";
    this.ruler.setAttribute("aria-label", "执行进度");
    this.ruler.oninput = () => {
      this.pause();
      this.render(this.full ? +this.ruler.value : this.important[+this.ruler.value]);
    };
    this.controls.append(buttons, this.ruler, tools);
    const board = el("div", "lab-board"), top = el("div", "lab-row lab-board-top");
    top.append(this.picker, this.header);
    board.append(top, this.chart);
    this.chart.setAttribute("role", "img");
    this.summary.setAttribute("aria-live", "polite");
    const stats = el("div", "lab-counters");
    stats.append(this.stack, this.variables);
    const print = el("div", "lab-console");
    print.append(this.report, this.output, this.expected);
    this.root.append(board, this.summary, this.question, this.controls, stats, print);
    if (this.bubble) {
      const guess = action("预测交换", () => {
        this.predict = !this.predict;
        guess.setAttribute("aria-pressed", String(this.predict));
        this.pause();
        this.answered = false;
        if (this.predict && this.stepData.kind !== "compare") {
          const idx = trace.steps.findIndex((f, i) => f.kind === "compare" && i > this.index);
          const first = trace.steps.findIndex(f => f.kind === "compare");
          if (first >= 0) this.render(idx >= 0 ? idx : first);
        } else this.describe();
      }, "lab-guess");
      guess.setAttribute("aria-pressed", "false");
      if (trace.steps.some(f => f.kind === "compare")) buttons.append(guess);
    }
    this.render(trace.problem ? this.last : 0);
  }

  begin() { if (this.last > 0 && !this.trace.problem && !reduced()) this.play(); }
  pause() {
    window.clearTimeout(this.auto);
    this.auto = 0;
    this.playButton.replaceChildren(icon("play"), el("span", "", "播放"));
    this.playButton.title = "播放";
    this.playButton.setAttribute("aria-label", "播放");
  }
  private play() {
    this.pause();
    if (this.last === 0) return;
    if (this.index === this.last) this.render(0);
    this.playButton.replaceChildren(icon("pause"), el("span", "", "暂停"));
    this.playButton.title = "暂停";
    this.playButton.setAttribute("aria-label", "暂停");
    const loop = () => {
      if (this.index >= this.last || !this.root.isConnected || document.hidden ||
          (this.predict && !this.answered && this.stepData.kind === "compare")) {
        this.pause();
        return;
      }
      this.auto = window.setTimeout(() => { this.step(1, true); loop(); }, this.delay);
    };
    loop();
  }
  private step(direction: 1 | -1, auto = false) {
    if (!auto) this.pause();
    let index = this.index + direction;
    if (!this.full) index = (direction === 1 ? this.important.find(i => i > this.index) :
      this.important.findLast(i => i < this.index)) ?? this.index;
    this.render(index);
  }
  go(index: number) {
    this.pause();
    this.render(index);
  }
  mark(): Mark {
    const f = this.stepData, [key, array] = this.currentArray(f);
    const state = [labels[f.kind], f.note, key && array ? key + " = [" + array.items.slice(0, 12).join(", ") +
      (array.size > 12 ? ", …" : "") + "]" : "", ...Object.entries(f.values).slice(0, 4).map(([k, v]) => k + "=" + v)];
    return { step: this.index, line: f.line, text: "", state: state.filter(Boolean).join(" · ").slice(0, 520), stamp: this.markHash };
  }
  matches(m: Mark) { return this.markHash === m.stamp && this.trace.steps[m.step]?.line === m.line; }
  private sync() {
    const total = this.full ? this.last : this.important.length - 1;
    const pos = this.full ? this.index : Math.max(0, this.important.findLastIndex(n => n <= this.index));
    this.ruler.max = String(total);
    this.ruler.value = String(pos);
    this.ruler.disabled = this.last === 0;
    this.caption.textContent = (pos + 1) + " / " + (total + 1) + " 步";
    this.caption.title = "执行记录 #" + (this.index + 1);
    this.back.disabled = this.start.disabled = !this.index;
    this.next.disabled = this.end.disabled = this.index === this.last;
    this.playButton.disabled = this.last === 0;
  }
  private currentArray(f: Frame): [string, Values | undefined] {
    const keys = Object.keys(f.arrays);
    const key = (keys.includes(this.show) && this.show) || f.name || keys[0] || "";
    return [key, f.arrays[key]];
  }
  private draw(f: Frame, from?: Frame) {
    const [key, array] = this.currentArray(f);
    const keys = Object.keys(f.arrays);
    const moving = key === f.name && key === this.previousArray && f.kind === "swap" &&
      from?.arrays[key]?.items && f.points.every((n, i) => from.arrays[key].items[f.points[1 - i]] === array?.items[n]);
    this.previousArray = key;
    this.picker.replaceChildren();
    const title = key ? key + " [" + array?.size + "]" : "调用栈";
    if (keys.length > 1) {
      const choices = ["跟随 · " + title, ...keys.map(k => k + " [" + f.arrays[k].size + "]")];
      this.picker.append(select("观察数组", choices, keys.indexOf(this.show) + 1, i => {
        this.show = i ? keys[i - 1] : "";
        this.pause();
        this.draw(f);
      }));
    } else this.picker.append(el("b", "", title));
    const counts = el("span", "lab-ops", "比较 " + f.checks + "   交换 " + f.swaps);
    counts.title = "比较：执行到的含下标的单次比较。交换：可见数组中恰好两项互换的变化。";
    const n = array?.size ?? 0;
    const end = Number(f.values.end);
    const round = this.bubble && Number.isFinite(end) ? "第 " + (n - end) + " 轮" : "";
    this.header.replaceChildren();
    if (round) this.header.append(el("span", "lab-round", round));
    if (this.bubble || f.checks || f.swaps) this.header.append(counts);
    this.chart.replaceChildren();
    if (!array || !n) {
      this.chart.setAttribute("aria-label", array ? "空序列" : f.stack.join(" → "));
      const row = el("div", "lab-stack-flow");
      for (const name of array ? ["空序列"] : f.stack) row.append(el("span", "", name));
      this.chart.append(row);
      return;
    }
    const items = array.items, nums = items.every(v => typeof v === "number");
    this.chart.setAttribute("aria-label", key + " = [" + items.join(", ") + "]" + (n > items.length ? "，仅展示前 64 项" : ""));
    const lo = nums ? Math.min(0, ...items as number[]) : 0;
    const hi = nums ? Math.max(0, ...items as number[]) : 1;
    const divisor = Math.max(1, hi, -lo);
    const range = (hi / divisor - lo / divisor) || 1;
    const baseline = 100 * (-lo / divisor) / range;
    const track = el("div", "lab-track");
    track.style.minWidth = (items.length * 36) + "px";
    track.style.setProperty("--zero", baseline + "%");
    const active = f.name === key ? f.points : [];
    const cells: HTMLElement[] = [];
    items.forEach((value, i) => {
      const column = el("div", "lab-column"), box = el("div", "lab-height");
      const bar = el("div", "lab-bar");
      const label = el("span", "lab-number", String(value));
      label.title = key + "[" + i + "] = " + value;
      const v = nums ? Number(value) : .58;
      const size = Math.abs(v / divisor) / range * 100;
      bar.style.height = "max(4px," + size + "%)";
      bar.style.bottom = Math.max(0, baseline - (v < 0 ? size : 0)) + "%";
      if (active.includes(i)) bar.classList.add("is-" + f.kind);
      if (this.bubble && key === "a" && (i > end || (i === end && f.line === 8) || (this.index === this.last && !this.trace.problem)))
        bar.classList.add("is-settled");
      if (v < 0) bar.classList.add("negative");
      bar.append(label);
      box.append(bar);
      column.append(box, el("span", "lab-index", String(i)));
      track.append(column);
      cells.push(bar);
    });
    this.chart.append(track);
    if (n > items.length) this.chart.append(el("small", "lab-overflow", "仅显示前 " + items.length + " 项"));
    if (active.length && active[0] < cells.length && track.clientWidth > this.chart.clientWidth)
      this.chart.scrollLeft = (active[0] + 1) * track.clientWidth / items.length - this.chart.clientWidth / 2;
    if (moving && !reduced()) {
      const [i, j] = f.points;
      if (!cells[i] || !cells[j]) return;
      const dx = cells[j].getBoundingClientRect().left - cells[i].getBoundingClientRect().left;
      for (const [idx, delta, lift] of [[i, dx, 6], [j, -dx, -9]]) {
        cells[idx].animate([
          { transform: "translateX(" + delta + "px)" },
          { transform: "translate(" + (delta / 2) + "px," + lift + "px)" },
          { transform: "translateX(0)" },
        ], { duration: Math.min(470, this.delay * .72), easing: "ease-in-out" });
      }
    }
  }
  private describe() {
    const f = this.stepData, label = labels[f.kind];
    const error = this.trace.problem && this.index === this.last;
    const round = this.bubble && f.line === 8 && f.kind === "line";
    const a = f.arrays[f.name]?.items ?? [];
    const [i, j] = f.points;
    const compare = this.bubble && f.kind === "compare" && a[i] !== undefined && a[j] !== undefined;
    let text = f.note || (this.card.code.split("\n")[f.line - 1] ?? "").trim();
    if (compare) text = a[i] + " > " + a[j] + (Number(a[i]) > Number(a[j]) ? "，下一步交换" : " 不成立，顺序不变");
    if (f.kind === "swap") text = f.name + "[" + i + "] ↔ " + f.name + "[" + j + "]" +
      (this.bubble ? "，" + a[j] + " 向右移动一格" : "");
    if (round) {
      const max = f.arrays.a.items[Number(f.values.end)];
      text = f.values.moved === "False" ? "本轮没有交换，已经有序，可以提前结束" :
        "本轮最大值 " + (max ?? "") + " 已到下标 " + f.values.end;
    }
    this.question.replaceChildren();
    if (compare && this.predict && !this.answered) {
      text = a[i] + " 和 " + a[j] + " 要交换吗？";
      const answer = (yes: boolean) => {
        const swap = Number(a[i]) > Number(a[j]);
        this.answered = true;
        this.describe();
        this.question.append(el("span", "", yes === swap ? "猜对了，继续下一步。" : "再看看比较符号：只在左边更大时交换。"));
      };
      this.question.append(action("交换", () => answer(true), "lab-soft"), action("不换", () => answer(false), "lab-soft"));
    }
    const line = error && this.trace.line ? this.trace.line : f.line;
    this.summary.dataset.event = error ? "error" : f.kind;
    this.summary.replaceChildren(el("b", "", "L" + line + " · " + (error ? "中止" : round ? "轮末" : label)),
      el("span", "", error ? this.trace.problem : text));
    this.highlight(line, error ? "error" : f.kind);
  }
  reportResult() {
    const finished = this.index === this.last && !this.trace.problem;
    const target = this.card.expected;
    const correct = normalize(this.trace.stdout) === normalize(target);
    this.report.textContent = "标准输出";
    delete this.report.dataset.pass;
    if (finished && target) {
      this.report.dataset.pass = String(correct);
      this.report.append(el("b", "", correct ? "符合预期" : "与预期不符"));
    }
    const out = this.stdout.slice(0, this.stepData.out).join("");
    this.output.textContent = out || (finished ? "（没有输出）" : "—");
    this.expected.textContent = finished && target && !correct ? "预期：" + target : "";
    this.output.classList.toggle("dim", !out);
  }
  private render(index: number) {
    if (index < 0 || index > this.last) return;
    const from = this.stepData;
    this.index = index;
    this.answered = false;
    const f = this.stepData;
    this.root.dataset.step = String(index);
    this.root.dataset.line = String(f.line);
    this.root.dataset.kind = f.kind;
    this.sync();
    this.draw(f, from);
    this.describe();
    this.variables.replaceChildren();
    this.stack.textContent = f.stack.length > 1 ? f.stack.join("  ›  ") : "";
    for (const [key, value] of Object.entries(f.values)) {
      const item = el("span", f.changed.includes(key) ? "changed" : "");
      item.append(key + " ", el("b", "", value));
      this.variables.append(item);
    }
    this.reportResult();
  }
}
