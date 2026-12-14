declare module "JSCPP" {
  interface Stepper {
    continue(): false | { v: number };
    nextNode(): { sLine: number };
    variable(): Array<{ name: string; type: string; value: string }>;
  }
  const cpp: { run(code: string, input: string, config: {
    stdio: { write: (s: string) => void }; debug: boolean; maxTimeout: number;
  }): number | Stepper };
  export default cpp;
}
declare module "fengari";
declare module "sql.js/dist/sql-asm.js";
