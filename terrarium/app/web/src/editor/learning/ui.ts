import { button, el } from "../study";

// Small line icons share a 24-point grid and inherit the active appearance.
const paths = {
  books: "M3 4h4v16H3z M10 4h3v16h-3z M16 5l3-1 3 15-3 1z",
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  sort: "M4 19V9 M9 19V4 M14 19v-6 M19 19V7",
  find: "M19 19l-4.5-4.5 M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0",
  box: "M3 6h7l2 2h9v12H3z M3 11h18",
  note: "M5 3h10l4 4v14H5z M14 3v5h5 M9 12h6 M9 16h4",
  archive: "M3 4h18v5H3z M5 9v11h14V9 M10 13h4",
  code: "M7 7l-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16",
  tree: "M9 3h6v5H9z M3 16h6v5H3z M15 16h6v5h-6z M12 8v4 M6 16v-4h12v4",
  steps: "M3 20h18 M3 17h5v-5h5V7h5V3h3",
  star: "M12 2.7l2.9 6.1 6.6.9-4.8 4.6 1.2 6.5-5.9-3.1-5.9 3.1 1.2-6.5-4.8-4.6 6.6-.9z",
  plus: "M12 5v14 M5 12h14",
  back: "M15 5l-7 7 7 7",
  forward: "M9 5l7 7-7 7",
  play: "M7 4l12 8-12 8z",
  pause: "M8 5v14M16 5v14",
  stop: "M6 6h12v12H6z",
  rewind: "M4 5v14 M19 5L8 12l11 7z",
  previous: "M5 5v14 M18 5l-9 7 9 7",
  next: "M19 5v14 M6 5l9 7-9 7",
  end: "M20 5v14 M5 5l11 7-11 7z",
  newfile: "M4 3h10l4 4v5 M4 3v18h8 M13 3v5h5 M17 13v8 M13 17h8",
  edit: "M15 6l3 3 M4 20l4.5-1L21 6.5 17.5 3 5 15.5z",
  save: "M5 5h14v16l-7-5-7 5z",
  copy: "M8 8h12v13H8z M4 16V3h12",
  more: "M5 12h.1 M12 12h.1 M19 12h.1",
  check: "M4 12l5 5L20 6",
};
export type Icon = keyof typeof paths;
export function icon(key: Icon) {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[key]);
  svg.append(path);
  return svg;
}
export function action(label: string, run: () => void, cls = "", glyph?: Icon) {
  const target = button("", run, "lab-btn " + cls);
  target.title = label;
  target.setAttribute("aria-label", label);
  if (glyph) target.append(icon(glyph));
  target.append(el("span", "", label));
  return target;
}
export function select(label: string, items: string[], selected: number, run: (i: number) => void, cls = "") {
  const input = el("select", cls);
  input.title = label;
  input.setAttribute("aria-label", label);
  items.forEach(t => input.append(el("option", "", t)));
  input.selectedIndex = selected;
  input.onchange = () => run(input.selectedIndex);
  return input;
}
export function field(label: string, control: HTMLElement, cls = "") {
  const wrapper = el("label", "lab-field " + cls);
  control.setAttribute("aria-label", label);
  wrapper.append(el("span", "lab-caption", label), control);
  return wrapper;
}
export function textInput(value: string, placeholder: string, limit: number, change: (value: string) => void, rows = 1) {
  const input = rows === 1 ? el("input") : el("textarea");
  if (input instanceof HTMLTextAreaElement) input.rows = rows;
  input.value = value;
  input.placeholder = placeholder;
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.maxLength = limit;
  input.oninput = () => change(input.value);
  return input;
}
export function sheet(parent: HTMLElement, title: string, done: string, submit: () => Promise<void>, ...content: HTMLElement[]) {
  const dlg = el("dialog", "lab-sheet");
  const close = action("取消", () => dlg.close());
  const message = el("div", "lab-error");
  message.setAttribute("role", "alert");
  const ok = action(done, async () => {
    if (ok.disabled) return;
    ok.disabled = close.disabled = true;
    try { await submit(); dlg.close(); }
    catch (err) { message.textContent = errorText(err); }
    finally { ok.disabled = close.disabled = false; }
  }, "lab-primary");
  dlg.setAttribute("aria-label", title);
  const bar = el("div", "lab-row");
  bar.append(close, ok);
  dlg.append(el("h3", "", title), ...content, message, bar);
  parent.append(dlg);
  dlg.onclose = () => dlg.remove();
  dlg.oncancel = e => { if (ok.disabled) e.preventDefault(); };
  dlg.showModal();
  return dlg;
}
export const errorText = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);
