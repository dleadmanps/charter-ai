import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { renderFrontmatter, slugify } from "./markdown.js";
import { nextId } from "./vault.js";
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
  const id = nextId("CR", vault.changes);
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
