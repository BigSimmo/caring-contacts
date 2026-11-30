#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(path.join(root, ".git")) || !existsSync(path.join(root, ".githooks"))) {
  process.exit(0);
}
execFileSync("git", ["-C", root, "config", "--local", "core.hooksPath", ".githooks"], {
  stdio: "inherit",
});
