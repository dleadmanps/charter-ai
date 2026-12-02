import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { proposeChange } from "./changes.js";
import { idSuffix, nextId, renderFrontmatter, slugify } from "./markdown.js";
import { inScope } from "./scope.js";
import type { BugMeta, IntakeMeta, NewTopic, Vault, VaultDoc } from "./types.js";

/**
 * Intake and bugs (REQ-029-f0w, REQ-035). Charter doesn't connect to email: the
 * user's AI agent loads emails from its own mail connection into `intake/` with
 * `addIntake`, then classifies each one through these functions (no AI in
 * Charter): a change request, a bug, or no action.
 */

/** Longest email body kept in an intake item. */
const MAX_BODY_CHARS = 20_000;

/** `INT-` plus a hash of the email's key, so the same email always gets the same id. */
export function intakeId(key: string): string {
  return `INT-${createHash("sha256").update(key.trim()).digest("hex").slice(0, 10)}`;
}

export interface NewIntake {
  from: string;
  /** When the email was sent. Parseable dates are stored as ISO 8601 (UTC). */
  date: string;
  subject: string;
  /** Plain-text body. */
  body: string;
  messageId?: string;
}

/**
 * Add one email to Intake as a waiting item (REQ-035). The same email is never
 * added twice: matched by Message-ID when given, otherwise by sender + date + subject.
 */
export async function addIntake(vault: Vault, input: NewIntake): Promise<{ id: string; added: boolean; status: IntakeMeta["status"] }> {
  const from = input.from.trim();
  const subject = input.subject.trim() || "(no subject)";
  const parsed = new Date(input.date);
  const date = Number.isNaN(parsed.getTime()) ? input.date.trim() : parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
  const messageId = input.messageId?.trim();
  const id = intakeId(messageId || `${from.toLowerCase()}|${date}|${subject}`);

  const existing = vault.intake.find((i) => i.data.id === id || (messageId && i.data.message_id?.trim() === messageId));
  const dir = join(vault.dir, "intake");
  const path = join(dir, `${id}.md`);
  if (existing) return { id: existing.data.id, added: false, status: existing.data.status };
  if (existsSync(path)) return { id, added: false, status: "waiting" };

  let body = input.body.replace(/\r\n/g, "\n").trim();
  if (body.length > MAX_BODY_CHARS) body = `${body.slice(0, MAX_BODY_CHARS)}\n…`;
  const meta: IntakeMeta = { id, title: subject, from, date, message_id: messageId ?? "", status: "waiting" };
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(path, renderFrontmatter(meta, body), { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return { id, added: false, status: "waiting" };
    throw err;
  }
  vault.intake.push({ path, data: meta, body });
  return { id, added: true, status: "waiting" };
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
  const id = nextId("BUG", [...vault.bugs, ...(await bugIdsOnDisk(dir))], idSuffix());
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

/** One change request an email becomes. */
export interface IntakeRequest {
  title: string;
  /** What the email asks for, written as the change request's rationale. */
  rationale: string;
  affects?: string[];
  topic?: string;
  newTopic?: NewTopic;
}

export type Classification =
  | (IntakeRequest & {
      kind: "change_request";
      /** Further features the same email asks for: each becomes its own change request (REQ-038-dqz). */
      more?: IntakeRequest[];
    })
  | { kind: "bug"; title: string; description: string; requirement: string; quote: string }
  | { kind: "no_action"; reason: string };

/** Classify one waiting intake item, filing what it becomes. */
export async function classifyIntake(
  vault: Vault,
  id: string,
  c: Classification,
  classifiedBy: string,
): Promise<{ id: string; status: IntakeMeta["status"]; result?: string; results?: string[] }> {
  const item = vault.intake.find((i) => i.data.id === id);
  if (!item) throw new Error(`No intake item ${id}.`);
  if (item.data.status !== "waiting") throw new Error(`${id} is already classified (${item.data.status}${item.data.result ? `: ${item.data.result}` : ""}).`);

  let result: string | undefined;
  let results: string[] = [];
  if (c.kind === "change_request") {
    // One change request per feature the email asks for (REQ-038-dqz), each linking back to the email.
    for (const r of [c, ...(c.more ?? [])]) {
      const cr = await proposeChange(vault, {
        title: r.title,
        rationale: `${r.rationale}\n\n> From an email by ${item.data.from} on ${item.data.date}: "${item.data.title}" (${id})`,
        requestedBy: item.data.from,
        affects: r.affects,
        topic: r.topic,
        newTopic: r.newTopic,
        intake: id,
      });
      results.push(cr.id);
    }
    result = results[0];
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
    ...(results.length > 1 ? { results } : {}),
    classified_by: classifiedBy,
    classified_at: new Date().toISOString(),
  };
  const body = c.kind === "no_action" ? `${item.body.trimEnd()}\n\n---\nNo action: ${c.reason}\n` : item.body;
  await writeFile(item.path, renderFrontmatter(data, body));
  item.data = data;
  return { id, status: c.kind, ...(result ? { result } : {}), ...(results.length > 1 ? { results } : {}) };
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
