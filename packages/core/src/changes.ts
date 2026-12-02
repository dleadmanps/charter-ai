import { FREE_BUILD_LOG, type FreeBuildEntry } from "./freebuild.js";
import { appendFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { idSuffix, nextId, renderFrontmatter, slugify } from "./markdown.js";
import { loadVault } from "./vault.js";
import type { ChangeRequestMeta, Feature, NewTopic, Question, TraceEntry, Vault } from "./types.js";

export interface ProposeChangeInput {
  title: string;
  /** What would change and why it is wanted. */
  rationale: string;
  requestedBy: string;
  affects?: string[];
  /** Existing parent topic id. Exactly one of `topic` and `newTopic` is required. */
  topic?: string;
  /** New topic to create on approval, when no existing topic fits. */
  newTopic?: NewTopic;
  /** Intake item (email) it came from. */
  intake?: string;
  /** Short, general description (REQ-036-znu). */
  summary?: string;
  /** Included features or categories (REQ-036-znu). */
  features?: Feature[];
  /** Clarifying questions about ambiguities, for the user to answer in the app (REQ-036-znu). */
  questions?: string[];
}

// Proposals in one process take turns, so two at once can't pick the same id.
let proposing: Promise<unknown> = Promise.resolve();

/** Ids already on disk in `changes/`, including files written since the vault was loaded. */
async function idsOnDisk(dir: string): Promise<{ data: { id: string } }[]> {
  const names = existsSync(dir) ? await readdir(dir) : [];
  return names.flatMap((n) => {
    const id = /^(CR-\d+(?:-[a-z0-9]{3})?)(?:-|\.md$)/.exec(n)?.[1];
    return id ? [{ data: { id } }] : [];
  });
}

/**
 * Write a new change request with status `proposed`.
 * Only a human, in the app, moves it to approved or rejected.
 */
export function proposeChange(vault: Vault, input: ProposeChangeInput): Promise<ChangeRequestMeta & { path: string }> {
  const next = proposing.then(() => writeProposal(vault, input));
  proposing = next.catch(() => undefined);
  return next;
}

async function writeProposal(vault: Vault, input: ProposeChangeInput): Promise<ChangeRequestMeta & { path: string }> {
  if (Boolean(input.topic) === Boolean(input.newTopic)) {
    const known = vault.topics.map((t) => `${t.data.id} (${t.data.title})`).join(", ") || "none yet";
    throw new Error(`Give exactly one of topic (an existing topic id) or new topic. Existing topics: ${known}.`);
  }
  if (input.topic && !vault.topics.some((t) => t.data.id === input.topic)) {
    throw new Error(`Unknown topic ${input.topic}. Use an existing topic id or propose a new topic.`);
  }
  const parent = input.newTopic?.parent;
  if (parent) {
    const p = vault.topics.find((t) => t.data.id === parent);
    if (!p) throw new Error(`Unknown parent topic ${parent}.`);
    if (p.data.parent) throw new Error(`${parent} is already a sub-topic; sub-topics are one level deep. Use its parent ${p.data.parent}.`);
  }
  const dir = join(vault.dir, "changes");
  const id = nextId("CR", [...vault.changes, ...(await idsOnDisk(dir))], idSuffix());
  const meta: ChangeRequestMeta = {
    id,
    title: input.title,
    status: "proposed",
    created: new Date().toISOString(),
    requested_by: input.requestedBy,
    ...(input.affects?.length ? { affects: input.affects } : {}),
    ...(input.topic ? { topic: input.topic } : {}),
    ...(input.newTopic ? { new_topic: input.newTopic } : {}),
    ...(input.intake ? { intake: input.intake } : {}),
    ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
    ...(input.features?.length
      ? { features: input.features.map((f) => ({ title: f.title.trim(), ...(f.detail?.trim() ? { detail: f.detail.trim() } : {}) })) }
      : {}),
    ...(input.questions?.some((q) => q.trim())
      ? { clarifying_questions: input.questions.filter((q) => q.trim()).map((q) => ({ question: q.trim() })) }
      : {}),
  };
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${id}-${slugify(input.title)}.md`);
  if (existsSync(path)) throw new Error(`Change request file already exists: ${path}`);
  await writeFile(path, renderFrontmatter(meta, `# ${input.title}\n\n${input.rationale}`), { flag: "wx" });
  vault.changes.push({ path, data: meta, body: input.rationale });
  return { ...meta, path };
}

/** Append one change to the Free Build log (REQ-040-epe). */
export async function recordFreeBuild(vault: Vault, entry: Omit<FreeBuildEntry, "at">): Promise<FreeBuildEntry> {
  const record: FreeBuildEntry = { at: new Date().toISOString(), ...entry };
  await appendFile(join(vault.dir, FREE_BUILD_LOG), JSON.stringify(record) + "\n");
  return record;
}

/** Append a traceability record linking work to requirement ids. */
export async function linkWork(vault: Vault, entry: Omit<TraceEntry, "at"> & { feature?: string }): Promise<TraceEntry | FreeBuildEntry> {
  if (entry.requirements.length === 0) {
    // Work built in Free Build has no requirement yet; it is recorded for catch-up (REQ-040-epe).
    if (!vault.config.free_build) throw new Error("Give the requirement id(s) the work implements. Only work built in Free Build has none.");
    return recordFreeBuild(vault, {
      kind: "built",
      summary: entry.summary,
      ...(entry.files?.length ? { files: entry.files } : {}),
      ...(entry.feature?.trim() ? { feature: entry.feature.trim() } : {}),
    });
  }
  const { feature: _feature, ...trace } = entry;
  entry = trace;
  const known = new Set(vault.requirements.map((r) => r.data.id));
  const unknown = entry.requirements.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`Unknown requirement id(s): ${unknown.join(", ")}`);
  const record: TraceEntry = { at: new Date().toISOString(), ...(entry as Omit<TraceEntry, "at">) };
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
  /** The reviewer's open question, when status is `needs_info`. */
  question?: string;
  asked_by?: string;
  /** What the assistant should do now. */
  next: string;
}

function decisionOf(meta: ChangeRequestMeta & { requirement?: unknown; decided?: unknown }): ChangeDecision {
  const requirement = typeof meta.requirement === "string" ? meta.requirement : undefined;
  const open = openQuestion(meta);
  const next =
    meta.status === "approved"
      ? `Approved. Build it now within ${requirement ?? "the approved scope"} (read it with charter_get_requirement), then call charter_link_work.`
      : meta.status === "rejected"
        ? "Rejected. Do not build it; tell the user it was rejected."
        : meta.status === "needs_info"
          ? "The reviewer asked a question. Show it to the user and get THEIR answer; never answer it yourself. " +
            "Then call charter_answer_question with their answer and a revised title and rationale, and wait again."
          : "Still waiting for the user to decide in the Charter app.";
  return {
    id: meta.id,
    title: meta.title,
    status: meta.status,
    ...(requirement ? { requirement } : {}),
    ...(meta.decided ? { decided: String(meta.decided) } : {}),
    ...(meta.status === "needs_info" && open ? { question: open.question, asked_by: open.asked_by } : {}),
    next,
  };
}

/** The latest unanswered question on a change request, if any. */
export function openQuestion(meta: ChangeRequestMeta): Question | undefined {
  const questions = Array.isArray(meta.questions) ? meta.questions : [];
  const last = questions[questions.length - 1];
  return last && !last.answer ? last : undefined;
}

export interface AnswerInput {
  answer: string;
  answeredBy: string;
  /** Revised description of the change, rewritten using the answer. */
  rationale: string;
  title?: string;
}

/**
 * Answer the open question on a change request and revise it. The request goes
 * back to `proposed` for the reviewer, with the revision number bumped.
 */
export async function answerQuestion(vault: Vault, id: string, input: AnswerInput): Promise<ChangeRequestMeta & { path: string }> {
  const cr = vault.changes.find((c) => c.data.id === id);
  if (!cr) throw new Error(`No change request with id ${id}`);
  const open = openQuestion(cr.data);
  if (cr.data.status !== "needs_info" || !open) throw new Error(`${id} has no open question to answer.`);
  const questions = (cr.data.questions ?? []).map((q) =>
    q === open ? { ...q, answer: input.answer, answered_by: input.answeredBy, answered_at: new Date().toISOString() } : q,
  );
  const title = input.title?.trim() || cr.data.title;
  const meta: ChangeRequestMeta = {
    ...cr.data,
    title,
    status: "proposed",
    questions,
    revision: (cr.data.revision ?? 1) + 1,
  };
  await writeFile(cr.path, renderFrontmatter(meta, `# ${title}\n\n${input.rationale.trim()}`));
  cr.data = meta;
  cr.body = input.rationale;
  return { ...meta, path: cr.path };
}

export interface WaitOptions {
  /** Give up after this long and return the still-pending decision. Omit to wait forever. */
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  onPoll?: (elapsedMs: number) => void;
  /** Runs before each read. */
  beforePoll?: () => Promise<void>;
}

/**
 * Wait until change request `id` is approved, rejected, or gets a question (`needs_info`) in the app.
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
