// Create the D1 database and the queue that wrangler.jsonc names, when they do not exist yet, so `npm run deploy` works
// on a fresh Cloudflare account from the CLI (briefs/selfhost-test.md row 3: migrations failed on a missing D1, and
// `wrangler deploy` never creates a queue). Non-interactive and idempotent, so the Deploy button (which provisions both
// first) runs it as a no-op. Names come from wrangler.jsonc, so a renamed copy provisions its own names.
//   node scripts/provision.mjs            # from companies/lintwise
//   node scripts/provision.mjs --dry-run  # print the names and the commands, call nothing
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** wrangler.jsonc without its comments (a // inside a string, like "$schema" or a URL, is kept). */
export function jsonc(text) {
  return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (m, str) => str ?? ""));
}

export function names(cfg) {
  return { db: cfg.d1_databases?.[0]?.database_name, queue: cfg.queues?.producers?.[0]?.queue };
}

const cfg = jsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const { db, queue } = names(cfg);
if (!db || !queue) throw new Error(`wrangler.jsonc names no D1 database or queue (got ${db}, ${queue})`);
const dry = process.argv.includes("--dry-run");
const W = "npx wrangler";
const exists = (cmd) => { try { execSync(cmd, { stdio: "ignore" }); return true; } catch { return false; } };
for (const [what, info, create] of [["D1 database", `${W} d1 info ${db}`, `${W} d1 create ${db}`], ["queue", `${W} queues info ${queue}`, `${W} queues create ${queue}`]]) {
  if (dry) { console.log(`${what}: ${info} || ${create}`); continue; }
  if (exists(info)) console.log(`${what} ${what === "queue" ? queue : db}: exists`);
  else execSync(create, { stdio: "inherit" });
}
