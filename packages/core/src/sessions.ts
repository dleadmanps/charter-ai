import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { inScope } from "./scope.js";
import { topicPath } from "./vault.js";
import type { RequirementMeta, Vault, VaultDoc } from "./types.js";

const run = promisify(execFile);

/**
 * Work sessions (REQ-021-9d3): while an agent works on a task, Charter remembers
 * a snapshot of the requirements involved, so changes made meanwhile (in the app
 * or by another agent) can be reported and the developer asked whether to change direction.
 * Sessions are local to this machine: `.charter/.sessions/` is git-ignored.
 */
const SESSIONS_DIR = ".sessions";

/** What the session remembers of a requirement, so changes can be described (REQ-023-02n). */
interface RequirementState {
  title: string;
  status: string;
  topic?: string;
  text: string;
}

interface Snapshot {
  /** State per requirement id, for the task's requirements and those in the same topics. (Older sessions stored a fingerprint string.) */
  requirements: Record<string, RequirementState | string>;
  exclusions: string[];
}

export interface WorkSession {
  id: string;
  started_at: string;
  summary: string;
  /** Requirement ids the task implements. */
  requirements: string[];
  /** Topic or sub-topic ids of those requirements. */
  topics: string[];
  snapshot: Snapshot;
  acknowledgements: { at: string; decision: string; note?: string; changes: RequirementChange[] }[];
}

export interface RequirementChange {
  requirement: string;
  change: string;
  by: string;
}

function fingerprint(doc: VaultDoc<RequirementMeta>): string {
  const { status, title } = doc.data;
  return createHash("sha1").update(JSON.stringify([status, title, doc.body.trim()])).digest("hex").slice(0, 12);
}

function stateOf(doc: VaultDoc<RequirementMeta>): RequirementState {
  return {
    title: String(doc.data.title ?? ""),
    status: String(doc.data.status ?? ""),
    ...(typeof doc.data.topic === "string" ? { topic: doc.data.topic } : {}),
    text: doc.body.trim(),
  };
}

const MAX_WORDS = 12;
const CONTEXT_AFTER = 2;

/** The words that differ between two texts, with a little context: `"blue and cream" → "green and cream"`. */
export function textChange(before: string, after: string): string {
  const a = before.split(/\s+/).filter(Boolean);
  const b = after.split(/\s+/).filter(Boolean);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const side = (words: string[], end: number) => {
    const shown = words.slice(start, Math.min(words.length, end + CONTEXT_AFTER));
    const cut = shown.length > MAX_WORDS;
    const text = (cut ? shown.slice(0, MAX_WORDS) : shown).join(" ");
    return `"${text}${cut ? " …" : ""}"`;
  };
  return `${side(a, endA)} → ${side(b, endB)}`;
}

/** What changed in a requirement, parts joined with "; ". */
function describe(before: RequirementState, now: RequirementState): string[] {
  const parts: string[] = [];
  if (before.title !== now.title) parts.push(`Title: "${before.title}" → "${now.title}"`);
  if (before.status !== now.status) parts.push(`Status: ${before.status} → ${now.status}`);
  if (before.text !== now.text) parts.push(`Text: ${textChange(before.text, now.text)}`);
  return parts;
}

/** Requirements the session watches: its own, plus every requirement in the same topics. */
function watched(vault: Vault, requirementIds: string[], topics: string[]): VaultDoc<RequirementMeta>[] {
  return vault.requirements.filter(
    (r) => requirementIds.includes(r.data.id) || (typeof r.data.topic === "string" && topics.includes(r.data.topic)),
  );
}

function takeSnapshot(vault: Vault, requirementIds: string[], topics: string[]): Snapshot {
  return {
    requirements: Object.fromEntries(watched(vault, requirementIds, topics).map((r) => [r.data.id, stateOf(r)])),
    exclusions: vault.exclusions.map((e) => e.data.id),
  };
}

function sessionPath(vaultDir: string, id: string): string {
  return join(vaultDir, SESSIONS_DIR, `${id}.json`);
}

export async function ensureIgnored(vaultDir: string) {
  const ignore = join(vaultDir, ".gitignore");
  const current = existsSync(ignore) ? await readFile(ignore, "utf8") : "";
  if (!current.split("\n").some((l) => l.trim() === `${SESSIONS_DIR}/`)) {
    await writeFile(ignore, `${current}${current && !current.endsWith("\n") ? "\n" : ""}# Local work sessions (this computer only)\n${SESSIONS_DIR}/\n`);
  }
}

export async function saveSession(vaultDir: string, session: WorkSession): Promise<void> {
  await mkdir(join(vaultDir, SESSIONS_DIR), { recursive: true });
  await writeFile(sessionPath(vaultDir, session.id), JSON.stringify(session, null, 2));
}

export async function loadSession(vaultDir: string, id: string): Promise<WorkSession> {
  const path = sessionPath(vaultDir, id);
  if (!existsSync(path)) throw new Error(`No active work session ${id}.`);
  return JSON.parse(await readFile(path, "utf8")) as WorkSession;
}

/**
 * Start a work session for a task implementing the given approved requirements,
 * and/or for whole topics the developer is working in (REQ-022-kgr). A topic
 * includes its sub-topics.
 */
export async function startWork(
  vault: Vault,
  requirementIds: string[],
  summary: string,
  watchTopics: string[] = [],
): Promise<WorkSession> {
  if (!requirementIds.length && !watchTopics.length) throw new Error("Give requirement ids, topics, or both.");
  const approved = new Set(inScope(vault).map((r) => r.data.id));
  const notApproved = requirementIds.filter((id) => !approved.has(id));
  if (notApproved.length) {
    throw new Error(`Not approved requirement(s): ${notApproved.join(", ")}. Work must implement approved requirements.`);
  }
  const unknownTopics = watchTopics.filter((id) => !vault.topics.some((t) => t.data.id === id));
  if (unknownTopics.length) throw new Error(`Unknown topic(s): ${unknownTopics.join(", ")}.`);
  const topics = [
    ...new Set([
      ...vault.requirements
        .filter((r) => requirementIds.includes(r.data.id) && typeof r.data.topic === "string")
        .map((r) => r.data.topic as string),
      ...watchTopics,
      ...vault.topics.filter((t) => typeof t.data.parent === "string" && watchTopics.includes(t.data.parent)).map((t) => t.data.id),
    ]),
  ];
  const session: WorkSession = {
    id: `WS-${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`,
    started_at: new Date().toISOString(),
    summary,
    requirements: requirementIds,
    topics,
    snapshot: takeSnapshot(vault, requirementIds, topics),
    acknowledgements: [],
  };
  await ensureIgnored(vault.dir);
  await saveSession(vault.dir, session);
  return session;
}

/** Last git author of a vault file, when the vault is in git. */
async function lastAuthor(vaultDir: string, path: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["log", "-1", "--format=%an", "--", path], { windowsHide: true, cwd: vaultDir });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Changes since the session's snapshot, as table rows. */
export async function sessionChanges(vault: Vault, session: WorkSession): Promise<RequirementChange[]> {
  const before = session.snapshot.requirements;
  const now = watched(vault, session.requirements, session.topics);
  const byId = new Map(now.map((r) => [r.data.id, r]));
  const changes: RequirementChange[] = [];
  const name = (r: VaultDoc<RequirementMeta>) => `${r.data.id} ${r.data.title}`;
  const where = (r: VaultDoc<RequirementMeta>) => {
    if (session.requirements.includes(r.data.id)) return "a requirement this task implements";
    const path = typeof r.data.topic === "string" ? topicPath(vault, r.data.topic) : undefined;
    return path ? `same topic: ${path}` : "same topic";
  };
  const author = async (r: VaultDoc<RequirementMeta>, approval: boolean) => {
    const approvedBy = (r.data as { approved_by?: unknown }).approved_by;
    if (approval && typeof approvedBy === "string") return approvedBy;
    return (await lastAuthor(vault.dir, r.path)) ?? "unknown";
  };

  for (const r of now) {
    const was = before[r.data.id];
    const live = r.data.status === "approved" || r.data.status === "done";
    if (was === undefined) {
      // New to the watched set: only reported once it is approved.
      if (live) changes.push({ requirement: name(r), change: `Approved (${where(r)})`, by: await author(r, true) });
      continue;
    }
    if (typeof was === "string") {
      // Session from before REQ-023-02n: only a fingerprint to compare with.
      if (was !== fingerprint(r)) {
        changes.push({ requirement: name(r), change: `Edited or re-statused, now ${r.data.status} (${where(r)})`, by: await author(r, false) });
      }
      continue;
    }
    const now = stateOf(r);
    const parts = describe(was, now);
    if (was.topic !== now.topic) parts.push("Moved to another topic");
    if (parts.length) changes.push({ requirement: name(r), change: parts.join("; "), by: await author(r, false) });
  }
  for (const id of Object.keys(before)) {
    if (!byId.has(id)) {
      const gone = vault.requirements.find((r) => r.data.id === id);
      changes.push({
        requirement: gone ? `${id} ${gone.data.title}` : id,
        change: gone ? "Moved to another topic" : "Removed",
        by: gone ? await author(gone, false) : "unknown",
      });
    }
  }
  const knownExclusions = new Set(session.snapshot.exclusions);
  for (const e of vault.exclusions) {
    if (!knownExclusions.has(e.data.id)) {
      changes.push({ requirement: `${e.data.id} ${e.data.title}`, change: "New exclusion", by: (await lastAuthor(vault.dir, e.path)) ?? "unknown" });
    }
  }
  return changes;
}

/** The only thing the agent shows the developer when requirements change mid-task. */
export function changeTable(changes: RequirementChange[]): string {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
  return [
    "| Requirement | What changed | By |",
    "|---|---|---|",
    ...changes.map((c) => `| ${cell(c.requirement)} | ${cell(c.change)} | ${cell(c.by)} |`),
  ].join("\n");
}

/** Record the developer's decision and re-snapshot, so the same changes aren't reported again. */
export async function acknowledgeChanges(
  vault: Vault,
  session: WorkSession,
  decision: string,
  note?: string,
): Promise<WorkSession> {
  const changes = await sessionChanges(vault, session);
  const updated: WorkSession = {
    ...session,
    snapshot: takeSnapshot(vault, session.requirements, session.topics),
    acknowledgements: [...session.acknowledgements, { at: new Date().toISOString(), decision, ...(note ? { note } : {}), changes }],
  };
  await saveSession(vault.dir, updated);
  return updated;
}

export async function endWork(vaultDir: string, id: string): Promise<void> {
  await rm(sessionPath(vaultDir, id), { force: true });
}
