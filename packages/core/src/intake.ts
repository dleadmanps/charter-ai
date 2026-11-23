import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { proposeChange } from "./changes.js";
import { idSuffix, nextId, renderFrontmatter, slugify } from "./markdown.js";
import { inScope } from "./scope.js";
import { isShared } from "./sync.js";
import type { BugMeta, IntakeConfig, IntakeMeta, NewTopic, Vault, VaultDoc } from "./types.js";

/**
 * Intake and bugs (REQ-029-f0w). The desktop app fetches emails from watched
 * senders into `intake/`; the user's AI tool classifies each one through these
 * functions (no AI in Charter): a change request, a bug, or no action.
 */

export async function readIntakeConfig(vaultDir: string): Promise<IntakeConfig> {
  const path = join(vaultDir, "intake.yaml");
  if (!existsSync(path)) return { watch: [] };
  const data = (parse(await readFile(path, "utf8")) ?? {}) as Partial<IntakeConfig>;
  return { watch: Array.isArray(data.watch) ? data.watch.map(String) : [] };
}

export function waitingIntake(vault: Vault): VaultDoc<IntakeMeta>[] {
  return vault.intake.filter((i) => i.data.status === "waiting");
}

export function openBugs(vault: Vault): VaultDoc<BugMeta>[] {
  return vault.bugs.filter((b) => b.data.status === "open");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

async function bugIdsOnDisk(dir: string): Promise<{ data: { id: string } }[]> {
  const names = existsSync(dir) ? await readdir(dir) : [];
  return names.flatMap((n) => {
    const id = /^(BUG-\d+(?:-[a-z0-9]{3})?)(?:-|\.md$)/.exec(n)?.[1];
    return id ? [{ data: { id } }] : [];
  });
}

export interface NewBug {
  title: string;
  description: string;
  /** Approved requirement the bug breaks, and the exact sentence of it that isn't met. */
  requirement: string;
  quote: string;
  reportedBy: string;
  intake?: string;
}

/** Add a bug. It must cite an approved requirement and quote it: a bug is a requirement not being met. */
export async function addBug(vault: Vault, input: NewBug): Promise<BugMeta & { path: string }> {
  const req = inScope(vault).find((r) => r.data.id === input.requirement);
  if (!req) throw new Error(`${input.requirement} is not an approved requirement. If no approved requirement states it, it's a change request, not a bug.`);
  if (!normalize(req.body).includes(normalize(input.quote)) || normalize(input.quote).split(" ").length < 4) {
    throw new Error(`The quote must be a sentence (4+ words) copied exactly from ${input.requirement}.`);
  }
  const dir = join(vault.dir, "bugs");
  await mkdir(dir, { recursive: true });
  const id = nextId("BUG", [...vault.bugs, ...(await bugIdsOnDisk(dir))], isShared(vault.dir) ? idSuffix() : undefined);
  const meta: BugMeta = {
    id,
    title: input.title,
    status: "open",
    requirement: input.requirement,
    quote: input.quote,
    ...(input.intake ? { intake: input.intake } : {}),
    reported_by: input.reportedBy,
    created: new Date().toISOString(),
  };
  const path = join(dir, `${id}-${slugify(input.title)}.md`);
  await writeFile(path, renderFrontmatter(meta, input.description), { flag: "wx" });
  vault.bugs.push({ path, data: meta, body: input.description });
  return { ...meta, path };
}

export type Classification =
  | {
      kind: "change_request";
      title: string;
      /** What the email asks for, written as the change request's rationale. */
      rationale: string;
      affects?: string[];
      topic?: string;
      newTopic?: NewTopic;
    }
  | { kind: "bug"; title: string; description: string; requirement: string; quote: string }
  | { kind: "no_action"; reason: string };

/** Classify one waiting intake item, filing what it becomes. */
export async function classifyIntake(
  vault: Vault,
  id: string,
  c: Classification,
  classifiedBy: string,
): Promise<{ id: string; status: IntakeMeta["status"]; result?: string }> {
  const item = vault.intake.find((i) => i.data.id === id);
  if (!item) throw new Error(`No intake item ${id}.`);
  if (item.data.status !== "waiting") throw new Error(`${id} is already classified (${item.data.status}${item.data.result ? `: ${item.data.result}` : ""}).`);

  let result: string | undefined;
  if (c.kind === "change_request") {
    const cr = await proposeChange(vault, {
      title: c.title,
      rationale: `${c.rationale}\n\n> From an email by ${item.data.from} on ${item.data.date}: "${item.data.title}" (${id})`,
      requestedBy: item.data.from,
      affects: c.affects,
      topic: c.topic,
      newTopic: c.newTopic,
      intake: id,
    });
    result = cr.id;
  } else if (c.kind === "bug") {
    const bug = await addBug(vault, {
      title: c.title,
      description: `${c.description}\n\n> From an email by ${item.data.from} on ${item.data.date}: "${item.data.title}" (${id})`,
      requirement: c.requirement,
      quote: c.quote,
      reportedBy: item.data.from,
      intake: id,
    });
    result = bug.id;
  }
  const data: IntakeMeta = {
    ...item.data,
    status: c.kind,
    ...(result ? { result } : {}),
    classified_by: classifiedBy,
    classified_at: new Date().toISOString(),
  };
  const body = c.kind === "no_action" ? `${item.body.trimEnd()}\n\n---\nNo action: ${c.reason}\n` : item.body;
  await writeFile(item.path, renderFrontmatter(data, body));
  item.data = data;
  return { id, status: c.kind, ...(result ? { result } : {}) };
}

/** Mark a bug fixed. */
export async function resolveBug(
  vault: Vault,
  id: string,
  input: { summary: string; fixedBy: string; commit?: string },
): Promise<BugMeta> {
  const bug = vault.bugs.find((b) => b.data.id === id);
  if (!bug) throw new Error(`No bug ${id}.`);
  if (bug.data.status === "fixed") throw new Error(`${id} is already fixed.`);
  const data: BugMeta = {
    ...bug.data,
    status: "fixed",
    fixed_by: input.fixedBy,
    fixed_at: new Date().toISOString(),
    fix_summary: input.summary,
    ...(input.commit ? { commit: input.commit } : {}),
  };
  await writeFile(bug.path, renderFrontmatter(data, bug.body));
  bug.data = data;
  return data;
}
