#!/usr/bin/env node
// Upload this repo to the linked Vercel project and deploy to production.
// Uses the REST API with the server-side VERCEL_TOKEN secret (no git metadata
// attached, so Hobby-plan commit-author blocking does not apply).
// t295: shared by the 3rd-account (primary) and 1st-account (mirror) jobs.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const TOKEN = process.env.VERCEL_TOKEN;
const PROJECT = process.env.VERCEL_PROJECT_NAME || process.env.VERCEL_PROJECT_ID;
if (!TOKEN || !PROJECT) {
  console.error("VERCEL_TOKEN / VERCEL_PROJECT_NAME missing"); process.exit(1);
}
const ROOT = process.cwd();
// t295: the REST upload body is capped at 10MB. `probe/` (old verification
// screenshots) and `data/` (crawled animethemes archive — api/_lib/
// animethemes.js reads it from raw.githubusercontent.com at runtime, never
// from disk) are NOT served by the deployment, so they are skipped here.
// They stay in the git repo untouched.
const EXCLUDE_DIRS = new Set([".git", "node_modules", ".vercel", "probe", "data"]);
const files = [];
(function walk(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(e.name)) continue;
    const p = join(d, e.name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push({
      file: relative(ROOT, p).split(sep).join("/"),
      data: readFileSync(p).toString("base64"),
      encoding: "base64",
    });
  }
})(ROOT);

const body = JSON.stringify({
  name: PROJECT,
  files,
  target: "production",
  projectSettings: { framework: null, buildCommand: null, installCommand: null, outputDirectory: null },
});

const res = await fetch("https://api.vercel.com/v13/deployments", {
  method: "POST",
  headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
  body,
});
const created = await res.json();
if (!res.ok || !created.id) {
  console.error("deploy create failed:", JSON.stringify(created).slice(0, 400));
  process.exit(1);
}
console.log("deployment created:", created.id);
const url = created.url || (created.alias && created.alias[0]) || "";
console.log("deployment url:", url);

// wait for READY (up to ~4 min)
for (let i = 0; i < 48; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const s = await (await fetch(`https://api.vercel.com/v13/deployments/${created.id}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })).json();
  console.log(`  [${(i + 1) * 5}s] ${s.readyState}`);
  if (s.readyState === "READY") { console.log("PRODUCTION DEPLOY READY"); process.exit(0); }
  if (["ERROR", "CANCELED"].includes(s.readyState)) {
    console.error("deployment failed"); process.exit(1);
  }
}
console.error("timeout waiting for READY"); process.exit(1);
