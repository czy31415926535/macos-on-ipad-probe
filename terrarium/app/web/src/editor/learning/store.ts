import { call, isNative } from "../../host";
import examples from "./examples.json";

export type Mark = { step: number; line: number; text: string; state: string; stamp: string };
export type Example = { label: string; stdin: string; expected: string };
export const stages = ["未练习", "练习中", "已掌握"];
export type Card = {
  id: string; title: string; folder: string; tags: string; notes: string; cost: string;
  language: string; ext: string; code: string; stdin: string; expected: string;
  trigger: string; origin: string; marks: Mark[]; favorite: boolean; archived: boolean;
  stage: number; updated: number; cases: Example[];
};
export const lessons = new Map(examples.map(ex => [ex.id, ex]));
export const MAX_CODE = 48000;
const localKey = "terrarium.learning.v1:";
const maxBytes = 262144;
const encoder = new TextEncoder();
const uid = () => "card-" + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join("-");
export const defaultFolder = "我的算法";

export function blank(fields: Partial<Card> = {}): Card {
  return {
    id: uid(), title: "", folder: defaultFolder, tags: "", cost: "", notes: "",
    language: "Python", ext: "py", code: "", stdin: "", expected: "", trigger: "",
    origin: "", marks: [], cases: [], favorite: false, archived: false, updated: 0, stage: 0, ...fields,
  };
}
export function initial(id: string) {
  const ex = lessons.get(id)!;
  const { title, folder, tags, cost, code, cases } = ex;
  return blank({ id, title, folder, tags, cost, code, stdin: cases[0].stdin,
    expected: cases[0].expected, trigger: id });
}
const seeds = () => new Map(examples.map(ex => [ex.id, initial(ex.id)]));
export function duplicate(card: Card, reason = "副本") {
  return blank({ ...card, id: uid(), title: (card.title || "未命名").slice(0, 66) + " · " + reason,
    trigger: "", updated: 0, archived: false, marks: card.marks.map(m => ({ ...m })),
    cases: [...(lessons.get(card.id)?.cases ?? []), ...card.cases].map(t => ({ ...t })) });
}

// Never execute on import. Validate and project known fields only, even for
// browser storage. Reject oversize content rather than truncating a program.
const fields = {
  id: 90, title: 90, folder: 48, tags: 128, cost: 256, notes: 18000, origin: 256, language: 64, ext: 24,
  code: MAX_CODE, stdin: 12000, expected: 8192, trigger: 32,
};
function requireCard(obj: unknown): Card {
  const invalid = () => { throw Error("卡片内容或长度不符合格式，请检查后再试"); };
  if (!obj || typeof obj !== "object") throw Error("无法读取知识卡");
  const data = obj as Card;
  const card = blank();
  for (const [key, max] of Object.entries(fields)) {
    const k = key as keyof typeof fields;
    if (typeof data[k] !== "string" || data[k].length > max) invalid();
    card[k] = data[k];
  }
  if (!/^[a-z0-9_-]+$/i.test(card.id) || !/^[a-z0-9_+-]+$/i.test(card.ext) ||
      !/^[a-z0-9_]*$/i.test(card.trigger) || !Number.isInteger(data.stage) || !stages[data.stage] ||
      !Array.isArray(data.marks) || data.marks.length > 80 || !Number.isSafeInteger(data.updated)) invalid();
  card.stage = data.stage;
  card.updated = data.updated;
  card.favorite = data.favorite === true;
  card.archived = data.archived === true;
  if (data.cases != null && (!Array.isArray(data.cases) || data.cases.length + (lessons.get(card.id)?.cases.length ?? 0) > 12)) invalid();
  card.cases = (data.cases ?? []).map(({ label, stdin, expected }) => {
    if (typeof label !== "string" || !label.trim() || label.length > 36 ||
        typeof stdin !== "string" || stdin.length > 12000 ||
        typeof expected !== "string" || expected.length > 8192) invalid();
    return { label, stdin, expected };
  });
  card.marks = data.marks.map(({ step, line, text, state, stamp }) => {
    if (![step, line].every(n => Number.isSafeInteger(n) && n >= 0) ||
        ![text, state, stamp].every(n => typeof n === "string" && n.length <= 700)) invalid();
    return { step, line, text, state, stamp };
  });
  if (encoder.encode(JSON.stringify(card)).byteLength > maxBytes) throw Error("卡片超过 256 KiB，请拆成更小的片段");
  return card;
}

type Row = [string, number, string];
async function list(): Promise<Row[]> {
  if (isNative) {
    const value = await call<string>("learning", { action: "library.list" });
    if (typeof value !== "string") throw Error("未连接到知识库");
    return JSON.parse(value);
  }
  return Object.keys(localStorage).filter(k => k.startsWith(localKey)).map(k => JSON.parse(localStorage.getItem(k)!));
}
async function write(id: string, revision: number, body: string) {
  if (isNative) {
    const ack = await call<string>("learning", { action: "library.save", id, revision: String(revision), body });
    if (ack === "conflict") return false;
    if (ack !== String(revision + 1)) throw Error("存储没有确认写入");
  } else {
    const raw = localStorage.getItem(localKey + id);
    if ((raw ? JSON.parse(raw)[1] : 0) !== revision) return false;
    localStorage.setItem(localKey + id, JSON.stringify([id, revision + 1, body]));
  }
  return true;
}

export class Shelf {
  cards = seeds();
  private revisions = new Map<string, number>();
  private queue: Promise<void> = Promise.resolve();
  private pending = new Map<string, Card>();
  warning = "";
  async refresh() {
    await this.queue;
    const rows = await list();
    const cards = seeds(), revisions = new Map<string, number>();
    let invalid = 0;
    for (const [id, rev, body] of rows) {
      try {
        const card = requireCard(JSON.parse(body));
        if (card.id !== id || !Number.isSafeInteger(rev) || rev < 1) throw Error("revision");
        cards.set(id, card);
        revisions.set(id, rev);
      } catch { invalid++; }
    }
    // Failed writes kept in this page survive a native tab switch. Restore
    // them as separate drafts rather than overwriting a newer on-disk card.
    for (const draft of this.pending.values()) cards.set(draft.id, draft);
    this.cards = cards;
    this.revisions = revisions;
    this.warning = [
      invalid ? invalid + " 条卡片无法读取，原记录已保留。" : "",
      this.pending.size ? "有未保存的草稿，请打开后重试。" : "",
    ].join("").trim();
  }
  async save(card: Card) {
    // Serialize even rapid switches. Snapshot synchronously to avoid mixing
    // the previous card's revision with a later edit to the same object.
    card.updated = Date.now();
    const snapshot = structuredClone(card);
    this.cards.set(card.id, card);
    const action = this.queue.then(async () => {
      const old = snapshot.id;
      snapshot.id = card.id;
      if (old !== card.id) { snapshot.title = card.title; snapshot.trigger = card.trigger; }
      const rev = this.revisions.get(snapshot.id) ?? 0;
      const body = JSON.stringify(requireCard(snapshot));
      let conflict = false;
      if (!await write(snapshot.id, rev, body)) {
        // Never silently overwrite the edit from the other window.
        const copy = duplicate(snapshot, "冲突副本");
        copy.updated = Date.now();
        if (!await write(copy.id, 0, JSON.stringify(requireCard(copy)))) throw Error("请稍后重试");
        this.cards.delete(snapshot.id);
        this.revisions.delete(snapshot.id);
        Object.assign(card, { id: copy.id, title: copy.title, trigger: "", cases: copy.cases });
        conflict = true;
      }
      this.revisions.set(card.id, conflict ? 1 : rev + 1);
      this.cards.set(card.id, card);
      for (const [id, draft] of this.pending) if (draft === card) this.pending.delete(id);
      return conflict;
    });
    this.queue = action.then(() => {}, () => {
      if (!this.pending.has(card.id) && (this.revisions.has(card.id) || lessons.has(card.id))) {
        const id = card.id;
        const copy = duplicate(card, "待保存");
        this.cards.delete(id);
        this.revisions.delete(id);
        Object.assign(card, { id: copy.id, title: copy.title, trigger: "", cases: copy.cases });
      }
      this.cards.set(card.id, card);
      this.pending.set(card.id, card);
    });
    return action;
  }
  export() {
    const cards = [...this.cards.values()].filter(c => c.updated || !lessons.has(c.id));
    return JSON.stringify({ type: "Terrarium-Library", version: 1, cards });
  }
  async restore(raw: string) {
    if (raw.length > 8_000_000) throw Error("备份过大，请分批导入");
    const data = JSON.parse(raw);
    if (data?.type !== "Terrarium-Library" || data.version !== 1 || !Array.isArray(data.cards) || data.cards.length > 500)
      throw Error("请粘贴本应用导出的知识库备份（每次至多 500 条）");
    const cards: Card[] = data.cards.map(requireCard);
    let count = 0;
    for (const original of cards) {
      const card = duplicate(original, "导入");
      card.archived = original.archived;
      if (original.trigger && ![...this.cards.values()].some(c =>
        c.language === original.language && c.trigger.toLowerCase() === original.trigger.toLowerCase()))
        card.trigger = original.trigger;
      try { await this.save(card); count++; }
      catch { throw Error("已新增 " + count + " 条，存储失败，已停止导入"); }
    }
    return count;
  }
}
export const shelf = new Shelf();

// Called only after an explicit kb_ prefix, not on every keystroke.
export async function snippetsFor(language: string) {
  const book = new Shelf();
  try { await book.refresh(); } catch { /* built-in examples still work offline */ }
  return [...book.cards.values()].filter(c => c.language === language && c.trigger && c.code && !c.archived);
}
