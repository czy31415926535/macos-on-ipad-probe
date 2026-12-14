// Node 24+, with the same Vite plugins as the app, but no Rust/Python engine.
import path from "node:path";
import { build } from "vite";
import config from "../vite.config.ts";
const root = path.resolve(import.meta.dirname, "..");
if (!process.env.EDITOR_DIST) throw Error("Set EDITOR_DIST to a new temporary output directory");
await build({ ...config, root, configFile: false, logLevel: "warn",
  build: { ...config.build, outDir: process.env.EDITOR_DIST, emptyOutDir: false,
    rollupOptions: { input: { editor: path.join(root, "editor.html") } } } });
