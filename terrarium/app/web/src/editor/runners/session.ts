// A new, disposable worker per execution. No editor or filesystem bridge.
export type Job = { source: string; input: string; language: string; debug?: boolean };
export type Report = { text: string; error?: boolean; paused?: string; exit?: number };
export type Advance = () => Partial<Report>;
export function engine(start: (job: Job, write: (s: string) => void) =>
  Partial<Report> | Advance | Promise<Partial<Report>>) {
  let text = "";
  let step: Advance | undefined;
  const write = (s: string) => {
    if (text.length + s.length > 64000) throw Error("输出超过 64,000 字符");
    text += s;
  };
  self.onmessage = async ({ data }: MessageEvent<Job | "step">) => {
    try {
      if (data !== "step") {
        const result = await start(data, write);
        if (typeof result !== "function") return self.postMessage({ text, ...result });
        step = result;
      }
      if (step) self.postMessage({ ...step(), text });
    } catch (e) {
      self.postMessage({ error: true, text: text + "\n" + String(e).slice(0, 4096) });
    }
  };
}
