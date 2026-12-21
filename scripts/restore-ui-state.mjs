#!/usr/bin/env node
/**
 * List or restore `pi-web-ui-state.json` backups.
 *
 *   node scripts/restore-ui-state.mjs            # list backups, newest last
 *   node scripts/restore-ui-state.mjs --restore  # restore the newest backup
 *   node scripts/restore-ui-state.mjs --restore <file>
 *
 * Groups and session flags were wiped by a bad write? This undoes it.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const storePath = join(agentDir, "pi-web-ui-state.json");
const backupDir = join(agentDir, "pi-web-backups");

if (!existsSync(backupDir)) {
  console.error(`No backups yet: ${backupDir}`);
  console.error("Backups start with the next write after this version is installed.");
  process.exit(1);
}

const backups = readdirSync(backupDir).filter((name) => name.endsWith(".json")).sort();

if (process.argv[2] !== "--restore") {
  const current = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) : null;
  const summarize = (state) => state
    ? `${state.projectGroups?.groups?.length ?? 0} groups, ${Object.values(state.projectGroups?.members ?? {}).reduce((total, value) => total + (Array.isArray(value) ? value.length : 1), 0)} tags, ` +
      `${state.sessionFlags?.starred?.length ?? 0} starred, ${state.sessionFlags?.archived?.length ?? 0} archived`
    : "(missing)";
  console.log(`current  ${storePath}  → ${summarize(current)}`);
  if (!backups.length) console.log("no backups yet");
  for (const name of backups) {
    const state = JSON.parse(readFileSync(join(backupDir, name), "utf8"));
    console.log(`backup   ${name}  → ${summarize(state)}`);
  }
  console.log("\nRestore with: node scripts/restore-ui-state.mjs --restore [file]");
  process.exit(0);
}

const target = process.argv[3] ?? backups.at(-1);
if (!target || !backups.includes(target)) {
  console.error(`Unknown backup: ${target ?? "(none)"}`);
  process.exit(1);
}
mkdirSync(agentDir, { recursive: true });
// Keep the state being replaced, so restoring is itself reversible.
if (existsSync(storePath)) {
  renameSync(storePath, `${storePath}.before-restore-${Date.now()}`);
}
copyFileSync(join(backupDir, target), storePath);
console.log(`Restored ${target} → ${storePath}`);
