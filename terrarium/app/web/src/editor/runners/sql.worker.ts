/// <reference path="./native.d.ts" />
import init from "sql.js/dist/sql-asm.js";
import { engine } from "./session";

engine(async ({ source }, write) => {
  const sql = await init();
  const db = new sql.Database();
  const row = (values: unknown[]) => write(values.map(x =>
    x === null ? "NULL" : x instanceof Uint8Array ? "[BLOB " + x.length + "]" : String(x)).join("  │  ") + "\n");
  try {
    for (const stmt of db.iterateStatements(source)) {
      const names = stmt.getColumnNames();
      if (names.length) row(names);
      let count = 0;
      while (stmt.step()) {
        if (++count > 500) throw Error("结果超过 500 行，请使用 LIMIT");
        row(stmt.get());
      }
      if (names.length) write("· " + count + " 行\n\n");
    }
    return {};
  } finally { db.close(); }
});
