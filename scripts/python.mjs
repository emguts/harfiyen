// Runs a Python script with the right interpreter for this machine:
// the project's .venv when there is one, else `python` on Windows (where
// `python3` is often only the Microsoft Store shortcut), else `python3`.
//
//   node scripts/python.mjs scripts/prepare_models.py [args…]

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const win = process.platform === "win32";
const venv = join(root, ".venv", win ? "Scripts/python.exe" : "bin/python");
const python = existsSync(venv) ? venv : win ? "python" : "python3";

const r = spawnSync(python, process.argv.slice(2), { stdio: "inherit", cwd: root });
if (r.error) {
  console.error(`${python} çalıştırılamadı: ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
