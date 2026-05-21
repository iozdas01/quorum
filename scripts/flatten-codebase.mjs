#!/usr/bin/env node
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const out = process.argv[3] ?? "codebase.xml";

const skipExact = new Set([
  "package-lock.json",
  "data/.gitkeep",
  "codebase.xml",
  "codebase-no-docs.xml",
]);
const skipPrefix = process.argv.includes("--no-docs") ? ["docs/"] : [];

const tracked = execSync("git ls-files", { cwd: root, encoding: "utf8" });
const untracked = execSync("git ls-files --others --exclude-standard", { cwd: root, encoding: "utf8" });
const files = [...new Set((tracked + "\n" + untracked).split("\n").map((s) => s.trim()).filter(Boolean))]
  .filter((p) => !skipExact.has(p))
  .filter((p) => !skipPrefix.some((pre) => p.startsWith(pre)))
  .filter((p) => existsSync(resolve(root, p)))
  .sort();

const escapeCdata = (s) => s.replace(/]]>/g, "]]]]><![CDATA[>");

const parts = ["<codebase>"];
let totalBytes = 0;

for (const path of files) {
  const abs = resolve(root, path);
  const size = statSync(abs).size;
  totalBytes += size;
  const content = readFileSync(abs, "utf8");
  parts.push(`<file path="${path}">`);
  parts.push(`<![CDATA[${escapeCdata(content)}]]>`);
  parts.push(`</file>`);
}

parts.push("</codebase>");
writeFileSync(resolve(root, out), parts.join("\n"));

console.log(`wrote ${out}`);
console.log(`files: ${files.length}`);
console.log(`bytes: ${totalBytes.toLocaleString()}`);
console.log(`approx tokens: ~${Math.round(totalBytes / 4).toLocaleString()}`);
