import { el } from "../study";
import { normalize } from "./player";
import { lessons, type Card, type Example } from "./store";
import { action, field, sheet, textInput } from "./ui";

export type Row = { stdout: string; problem: string; line: number; checks: number; swaps: number; count: number };
export const casesOf = (card: Card) => [...(lessons.get(card.id)?.cases ?? []), ...card.cases];

export function editCase(root: HTMLElement, card: Card, done: (t: Example) => void, old?: Example) {
  const inputs = casesOf(card);
  const label = textInput(old?.label ?? "样例 " + (inputs.length + 1), "如：全相等", 36, () => {});
  const input = textInput(old?.stdin ?? card.stdin, "可留空", 12000, () => {}, 3);
  const expected = textInput(old?.expected ?? card.expected, "可选，留空时只观察运行", 8192, () => {}, 2);
  sheet(root, old ? "编辑自定义样例" : "新增对照样例", "保存样例", async () => {
    if (!old && inputs.length >= 12) throw Error("一张卡最多对照 12 组样例。可以在知识卡中修改现有样例。");
    const name = label.value.trim();
    if (!name || name === "自定义") throw Error("请给样例起一个名字");
    if (inputs.some(t => t !== old && t.label === name)) throw Error("这个名字已经用过");
    const t = { label: name, stdin: input.value, expected: expected.value };
    if (old) Object.assign(old, t);
    else card.cases.push(t);
    done(t);
  }, field("样例名", label), field("样例输入", input), field("样例预期输出", expected));
}

export function matrix(cases: Example[], rows: Row[], replay: (t: Example) => void) {
  const panel = el("div", "lab-matrix");
  const correct = (r: Row, i: number) => normalize(r.stdout) === normalize(cases[i].expected);
  const tests = rows.filter((_, i) => !!cases[i].expected).length;
  const count = rows.filter((r, i) => !!cases[i].expected && !r.problem && correct(r, i)).length;
  const header = el("div", "lab-row");
  header.append(el("b", "", "样例对照"), el("span", "lab-caption", tests ? "输出符合预期 " + count + " / " + tests : "已试跑 " + rows.length + " 组"));
  panel.append(header);
  const columns = el("div", "lab-test-row lab-caption");
  for (const key of ["输入", "比较", "交换", "执行记录"]) columns.append(el("span", "", key));
  panel.append(columns);
  const max = Math.max(1, ...rows.map(r => r.checks));
  rows.forEach((row, i) => {
    const test = cases[i];
    const entry = el("div", "lab-test");
    const summary = el("div", "lab-test-row");
    const start = action("演练", () => replay(test), "lab-soft", "play");
    start.title = "用当前代码重新演练这组输入";
    summary.append(el("b", "", test.label), el("span", "", String(row.checks)),
      el("span", "", String(row.swaps)), start);
    const meter = el("div", "lab-count-meter");
    const fill = el("div");
    fill.style.width = row.checks / max * 100 + "%";
    meter.append(fill);
    const status = row.problem ? "中止" : !test.expected ? "未设预期" : correct(row, i) ? "通过" : "不符";
    const result = el("details");
    const label = el("summary");
    label.append(el("span", "", status + " · " + row.count + " 步"), el("code", "", row.problem || row.stdout.trimEnd() || "无输出"));
    label.dataset.status = status;
    result.append(label, el("pre", "", "输入：\n" + (test.stdin || "（空）") + "\n实际：\n" + (row.stdout || "（空）") +
      (test.expected ? "\n预期：\n" + test.expected : "") + (row.problem ? "\nL" + row.line + " · " + row.problem : "")));
    entry.append(summary, meter, result);
    panel.append(entry);
  });
  panel.append(el("small", "", "使用当前代码逐组试跑。蓝条表示含下标的单次比较次数；交换仅统计可见数组中两项互换的变化。点结果看输入和输出。"));
  return panel;
}
