import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureIgnored } from "./sessions.js";

/**
 * AI agent presence (REQ-032-ml5): while a Charter MCP server runs for a vault it
 * keeps a file in `.charter/.sessions/agents/` (local, git-ignored), refreshed every
 * 10 seconds. The app shows "AI connected" while a file is fresh.
 */
export const AGENTS_DIR = join(".sessions", "agents");
export const PRESENCE_REFRESH_MS = 10_000;
export const PRESENCE_STALE_MS = 30_000;

export interface Presence {
  name: string;
  started_at: string;
  updated_at: string;
  pid: number;
}

/** Start announcing an agent. `name()` is read on each refresh (the client name arrives after startup). Returns stop. */
export async function startPresence(vaultDir: string, name: () => string): Promise<() => void> {
  await ensureIgnored(vaultDir);
  const dir = join(vaultDir, AGENTS_DIR);
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${process.pid}-${randomBytes(3).toString("hex")}.json`);
  const started_at = new Date().toISOString();
  const write = () =>
    writeFile(file, JSON.stringify({ name: name(), started_at, updated_at: new Date().toISOString(), pid: process.pid } satisfies Presence)).catch(
      () => undefined,
    );
  await write();
  const timer = setInterval(() => void write(), PRESENCE_REFRESH_MS);
  timer.unref();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (existsSync(file)) rmSync(file, { force: true });
  };
  process.once("exit", stop);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      stop();
      process.exit(0);
    });
  }
  return stop;
}

/** Agents with a fresh presence file. */
export async function connectedAgents(vaultDir: string, now = Date.now()): Promise<Presence[]> {
  const dir = join(vaultDir, AGENTS_DIR);
  if (!existsSync(dir)) return [];
  const out: Presence[] = [];
  for (const n of await readdir(dir)) {
    if (!n.endsWith(".json")) continue;
    const path = join(dir, n);
    try {
      if (now - (await stat(path)).mtimeMs > PRESENCE_STALE_MS) continue;
      out.push(JSON.parse(await readFile(path, "utf8")) as Presence);
    } catch {
      // Being rewritten or removed right now: skip it this time.
    }
  }
  return out;
}
