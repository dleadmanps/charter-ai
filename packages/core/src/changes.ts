import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { idSuffix, nextId, renderFrontmatter, slugify } from "./markdown.js";
import { isShared } from "./sync.js";
import { loadVault } from "./vault.js";
import type { ChangeRequestMeta, TraceEntry, Vault } from "./types.js";

export interface ProposeChangeInput {
  title: string;
  /** What would change and why it is wanted. */
  rationale: string;
  requestedBy: string;
  affects?: string[];
}

/**
 * Write a new change request with status `proposed`.
 * Only a human, in the app, moves it to approved or rejected.
 */
export async function proposeChange(vault: Vault, input: ProposeChangeInput): Promise<ChangeRequestMeta & { path: string }> {
  const id = nextId("CR", vault.changes, isShared(vault.dir) ? idSuffix() : undefined);
  const meta: ChangeRequestMeta = {
    id,
    title: input.title,
    status: "proposed",
    created: new Date().toISOString(),
    requested_by: input.requestedBy,
    ...(input.affects?.length ? { affects: input.affects } : {}),
  };
  const dir = join(vault.dir, "changes");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}-${slugify(input.title)}.md`);
  if (existsSync(path)) throw new Error(`Change request file already exists: ${path}`);
  await writeFile(path, renderFrontmatter(meta, `# ${input.title}\n\n${input.rationale}`), { flag: "wx" });
  vault.changes.push({ path, data: meta, body: input.rationale });
  return { ...meta, path };
}

/** Append a traceability record linking work to requirement ids. */
export async function linkWork(vault: Vault, entry: Omit<TraceEntry, "at">): Promise<TraceEntry> {
  const known = new Set(vault.requirements.map((r) => r.data.id));
  const unknown = entry.requirements.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`Unknown requirement id(s): ${unknown.join(", ")}`);
  const record: TraceEntry = { at: new Date().toISOString(), ...entry };
  await appendFile(join(vault.dir, "trace.jsonl"), JSON.stringify(record) + "\n");
  return record;
}

export interface ChangeDecision {
  id: string;
  title: string;
  status: ChangeRequestMeta["status"];
  /** Requirement created when the change was approved in the app. */
  requirement?: string;
  decided?: string;
  /** What the assistant should do now. */
  next: string;
}

function decisionOf(meta: ChangeRequestMeta & { requirement?: unknown; decided?: unknown }): ChangeDecision {
  const requirement = typeof meta.requirement === "string" ? meta.requirement : undefined;
  const next =
    meta.status === "approved"
      ? `Approved. Build it now within ${requirement ?? "the approved scope"} (read it with charter_get_requirement), then call charter_link_work.`
      : meta.status === "rejected"
        ? "Rejected. Do not build it; tell the user it was rejected."
        : "Still waiting for the user to decide in the Charter app.";
  return {
    id: meta.id,
    title: meta.title,
    status: meta.status,
    ...(requirement ? { requirement } : {}),
    ...(meta.decided ? { decided: String(meta.decided) } : {}),
    next,
  };
}

export interface WaitOptions {
  /** Give up after this long and return the still-pending decision. Omit to wait forever. */
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onPoll?: (elapsedMs: number) => void;
  /** Runs before each read, e.g. to pull a shared vault so remote decisions arrive. */
  beforePoll?: () => Promise<void>;
}

/**
 * Wait until change request `id` is approved or rejected in the app.
 * Re-reads the vault each poll, so it sees decisions made by any process.
 */
export async function waitForDecision(vaultDir: string, id: string, options: WaitOptions = {}): Promise<ChangeDecision> {
  const { timeoutMs, pollMs = 1000, signal, onPoll, beforePoll } = options;
  const started = Date.now();
  for (;;) {
    await beforePoll?.();
    const vault = await loadVault(vaultDir);
    const cr = vault.changes.find((c) => c.data.id === id);
    if (!cr) throw new Error(`No change request with id ${id}`);
    const decision = decisionOf(cr.data);
    const elapsed = Date.now() - started;
    if (decision.status !== "proposed" || (timeoutMs !== undefined && elapsed >= timeoutMs)) return decision;
    onPoll?.(elapsed);
    await delay(pollMs, undefined, { signal });
  }
}
