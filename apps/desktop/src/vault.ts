import { invoke } from "@tauri-apps/api/core";
import { parse, stringify } from "yaml";
import { FREE_BUILD_LOG, catchUpBody, catchUpGroups, parseFreeBuildLog } from "@charter/core/freebuild";
import {
  CLAUDE_SECTION,
  CLAUDE_SECTION_HEADING,
  idSuffix,
  nextId,
  parseFrontmatter,
  renderFrontmatter,
  slugify,
  vaultTemplates,
} from "@charter/core/markdown";

export type DocKind = "prd" | "brd" | "requirement" | "exclusion" | "change" | "topic" | "intake" | "bug";
export type Meta = Record<string, unknown> & { id?: string; title?: string; status?: string };

export interface Doc {
  /** Path relative to `.charter/`. */
  rel: string;
  kind: DocKind;
  data: Meta;
  body: string;
}

export interface Vault {
  dir: string;
  project: string;
  name: string;
  docs: Doc[];
  /** Who is using the app (git user.name), recorded on decisions. */
  identity: string;
  /** What converting an old `charter` worktree vault did on this open, if anything (REQ-034-bpn). */
  converted: string[];
  /** charter.yaml as read, kept whole so turning Free Build on or off changes nothing else. */
  config: Record<string, unknown>;
  /** Free Build (REQ-040-epe): on, since when, and how many changes are recorded. */
  freeBuild: { on: boolean; since?: string; recorded: number; log: string };
  /** Where the vault goes (REQ-042-3ly): kept on this computer only, or committed with the code. */
  storage: VaultStorage;
}

export type VaultStorage = "local" | "repo";

interface VaultInfo {
  identity: string;
}

interface Snapshot {
  dir: string;
  project: string;
  files: { rel: string; content: string }[];
}

export const REQUIREMENT_STATUSES = ["draft", "approved", "done", "dropped"] as const;
export const PRIORITIES = ["must", "should", "could", "wont"] as const;

const FOLDER_KIND: Record<string, DocKind> = {
  requirements: "requirement",
  exclusions: "exclusion",
  changes: "change",
  topics: "topic",
  intake: "intake",
  bugs: "bug",
};

function kindOf(rel: string): DocKind | undefined {
  if (rel === "prd.md") return "prd";
  if (rel === "brd.md") return "brd";
  return FOLDER_KIND[rel.split("/")[0]];
}

/** Thrown by `openVault` when the folder has no `.charter/charter.yaml`. */
export class NoVaultError extends Error {}

export async function openVault(path: string, opts: { convert?: boolean } = {}): Promise<Vault> {
  let snap: Snapshot;
  let converted: string[] = [];
  try {
    // Opening a project turns a vault still on its own 'charter' worktree into an ordinary folder (REQ-034-bpn).
    if (opts.convert) converted = await invoke<string[]>("convert_vault", { project: path.replace(/[\\/]\.charter[\\/]?$/, "") });
    snap = await invoke<Snapshot>("open_vault", { path });
  } catch (err) {
    if (err === "NO_VAULT") throw new NoVaultError(path);
    throw new Error(String(err));
  }
  let name = snap.project.split("/").pop() ?? "Project";
  let config: Record<string, unknown> = {};
  let log = "";
  const docs: Doc[] = [];
  for (const file of snap.files) {
    if (file.rel === "charter.yaml") {
      config = (parse(file.content) as Record<string, unknown> | null) ?? {};
      if (typeof config.name === "string") name = config.name;
      continue;
    }
    if (file.rel === FREE_BUILD_LOG) {
      log = file.content;
      continue;
    }
    const kind = kindOf(file.rel);
    if (!kind) continue;
    const { data, body } = parseFrontmatter<Meta>(file.content);
    // Folder docs without an id are not vault items (same rule as the MCP server).
    if (kind !== "prd" && kind !== "brd" && typeof data.id !== "string") continue;
    docs.push({ rel: file.rel, kind, data, body: body.replace(/^\n+/, "") });
  }
  const info = await invoke<VaultInfo>("vault_info", { dir: snap.dir });
  const freeBuild = {
    on: config.free_build === true,
    ...(typeof config.free_build_since === "string" ? { since: config.free_build_since } : {}),
    recorded: parseFreeBuildLog(log).length,
    log,
  };
  // A vault without the setting is committed with the code, as before REQ-042-3ly.
  const storage: VaultStorage = config.vault_storage === "local" ? "local" : "repo";
  return { dir: snap.dir, project: snap.project, name, docs, identity: info.identity, converted, config, freeBuild, storage };
}

function write(dir: string, rel: string, content: string, createNew = false) {
  return invoke<void>("write_vault_file", { dir, rel, content, createNew });
}

export function saveDoc(vault: Vault, doc: Doc) {
  return write(vault.dir, doc.rel, renderFrontmatter(doc.data, doc.body));
}

export interface SetupResult {
  steps: string[];
  aiConnected: boolean;
}

/**
 * Set up a project completely (REQ-027-txx, REQ-034-bpn, REQ-042-3ly): git, the vault in
 * `.charter/` kept local or committed with the code, .mcp.json, CLAUDE.md, a first commit.
 * Never pushes.
 */
export async function setupProject(project: string, name: string, storage: VaultStorage, cliPath?: string): Promise<SetupResult> {
  const templates = vaultTemplates(name);
  templates["charter.yaml"] = stringify({ ...(parse(templates["charter.yaml"]) as Record<string, unknown>), vault_storage: storage });
  const r = await invoke<{ steps: string[]; ai_connected: boolean }>("setup_project", {
    project,
    templates,
    cliPath: cliPath ?? null,
    claudeSection: CLAUDE_SECTION,
    claudeHeading: CLAUDE_SECTION_HEADING,
    storage,
  });
  return { steps: r.steps, aiConnected: r.ai_connected };
}

/**
 * Change where the vault goes (REQ-042-3ly). Keep local adds `.charter/` to `.gitignore` and
 * stops tracking it (files stay); Push with the code stages it. Returns what was done.
 */
export async function setVaultStorage(vault: Vault, storage: VaultStorage): Promise<string[]> {
  await write(vault.dir, "charter.yaml", stringify({ ...vault.config, vault_storage: storage }));
  return invoke<string[]>("set_vault_storage", { project: vault.project, storage });
}

/** Whether any commit still contains `.charter/`. */
export function vaultInHistory(project: string): Promise<boolean> {
  return invoke<boolean>("vault_in_history", { project });
}

/** Remove `.charter/` from every commit on the local branches and tags, keeping its files (REQ-042-3ly). */
export function removeVaultHistory(project: string): Promise<string[]> {
  return invoke<string[]>("remove_vault_history", { project });
}

/** Add Charter's MCP server and rules to a project set up without them. */
export function connectAi(project: string, cliPath: string): Promise<string[]> {
  return invoke<string[]>("connect_ai", { project, cliPath, claudeSection: CLAUDE_SECTION, claudeHeading: CLAUDE_SECTION_HEADING });
}

/** Charter's bundled MCP server (installed in the app's data folder) and whether Node.js can run it (REQ-028-vtg). */
export async function aiServer(): Promise<{ path: string; nodeOk: boolean; nodeProblem?: string }> {
  const r = await invoke<{ path: string; node_ok: boolean; node_problem: string | null }>("ai_server");
  return { path: r.path, nodeOk: r.node_ok, nodeProblem: r.node_problem ?? undefined };
}

const NEW_ITEM = {
  requirement: { prefix: "REQ", folder: "requirements", title: "New requirement" },
  exclusion: { prefix: "OOS", folder: "exclusions", title: "New exclusion" },
  bug: { prefix: "BUG", folder: "bugs", title: "New bug" },
} as const;

function itemsOf(vault: Vault, kind: DocKind) {
  return vault.docs.filter((d) => d.kind === kind) as (Doc & { data: { id: string } })[];
}

export async function createItem(vault: Vault, kind: "requirement" | "exclusion" | "bug", fields: Meta = {}, body = "") {
  const spec = NEW_ITEM[kind];
  // A random suffix, so the app and an agent creating an item at once never clash.
  const id = nextId(spec.prefix, itemsOf(vault, kind), idSuffix());
  const data: Meta =
    kind === "requirement"
      ? { id, title: spec.title, status: "draft", priority: "should", ...fields }
      : kind === "bug"
        ? { id, title: spec.title, status: "open", reported_by: vault.identity, created: new Date().toISOString(), ...fields }
        : { id, title: spec.title, ...fields };
  const doc: Doc = { rel: `${spec.folder}/${id}.md`, kind, data, body };
  await write(vault.dir, doc.rel, renderFrontmatter(data, body), true);
  return doc;
}

/** Create a parent topic for requirements. */
export async function createTopic(vault: Vault, title: string, description = "", parent?: string): Promise<Doc> {
  const id = nextId("TOP", itemsOf(vault, "topic"), idSuffix());
  const data: Meta = { id, title, ...(parent ? { parent } : {}) };
  const doc: Doc = { rel: `topics/${id}.md`, kind: "topic", data, body: description };
  await write(vault.dir, doc.rel, renderFrontmatter(data, description), true);
  vault.docs.push(doc);
  return doc;
}

/**
 * Audit trail copied from a change request onto the requirement it becomes (REQ-018-uiy).
 * Fields the request never recorded are left out rather than guessed.
 */
export function auditOf(cr: Doc, approvedBy: string | undefined, approvedAt: string | undefined): Meta {
  const questions = questionsOf(cr);
  return {
    source: cr.data.id,
    ...(cr.data.requested_by ? { requested_by: cr.data.requested_by } : {}),
    ...(cr.data.created ? { requested_at: cr.data.created } : {}),
    ...(approvedBy ? { approved_by: approvedBy } : {}),
    ...(approvedAt ? { approved_at: approvedAt } : {}),
    ...(cr.data.revision ? { revision: cr.data.revision } : {}),
    ...(questions.length ? { questions } : {}),
  };
}

export function topicsOf(vault: Vault): Doc[] {
  return vault.docs.filter((d) => d.kind === "topic");
}

/** "Topic › Sub-topic" for a sub-topic, or the topic title. */
export function topicPath(vault: Vault, topic: Doc): string {
  const parent = typeof topic.data.parent === "string" ? vault.docs.find((d) => d.kind === "topic" && d.data.id === topic.data.parent) : undefined;
  const own = String(topic.data.title ?? topic.data.id);
  return parent ? `${String(parent.data.title ?? parent.data.id)} › ${own}` : own;
}

/** Topics in tree order: each top-level topic followed by its sub-topics. */
export function topicsInOrder(vault: Vault): Doc[] {
  const all = topicsOf(vault);
  return all.filter((t) => !t.data.parent).flatMap((t) => [t, ...all.filter((s) => s.data.parent === t.data.id)]);
}

/**
 * Approving a change request is what widens scope: the CR is marked approved and
 * a new approved requirement is created from it, so the MCP gate now lets it through.
 */
export async function approveChange(vault: Vault, cr: Doc): Promise<Doc> {
  // File the new requirement under the request's topic, creating the topic it proposed if needed.
  const proposedTopic = cr.data.new_topic as { title?: string; description?: string; parent?: string } | undefined;
  const topic =
    typeof cr.data.topic === "string"
      ? cr.data.topic
      : proposedTopic?.title
        ? (await createTopic(vault, proposedTopic.title, proposedTopic.description ?? "", proposedTopic.parent)).data.id
        : undefined;
  const req = await createItem(
    vault,
    "requirement",
    {
      title: cr.data.title ?? cr.data.id,
      status: "approved",
      ...(topic ? { topic } : {}),
      ...auditOf(cr, vault.identity, new Date().toISOString()),
      // The structured view carries over: summary, features and the answered questions (REQ-036-znu).
      ...(typeof cr.data.summary === "string" && cr.data.summary ? { summary: cr.data.summary } : {}),
      ...(featuresOf(cr).length ? { features: featuresOf(cr) } : {}),
      ...(clarifyingOf(cr).some((q) => q.answer) ? { clarifying_questions: clarifyingOf(cr).filter((q) => q.answer) } : {}),
    },
    cr.body.replace(/^#[^\n]*\n+/, ""),
  );
  const updated: Doc = {
    ...cr,
    data: {
      ...cr.data,
      status: "approved",
      decided: today(),
      decided_by: vault.identity,
      requirement: req.data.id,
      ...(topic ? { topic, new_topic: undefined } : {}),
    },
  };
  await saveDoc(vault, updated);
  return req;
}

/**
 * Approve several change requests in turn, each exactly as its own Approve does (REQ-039-upl).
 * Each new requirement is added to the working copy, so the next one gets the next number.
 */
export async function approveAll(vault: Vault, crs: Doc[]): Promise<Doc[]> {
  const working: Vault = { ...vault, docs: [...vault.docs] };
  const created: Doc[] = [];
  for (const cr of crs) {
    const req = await approveChange(working, cr);
    working.docs.push(req);
    created.push(req);
  }
  return created;
}

export interface Question {
  question: string;
  asked_by: string;
  asked_at: string;
  answer?: string;
  answered_by?: string;
  answered_at?: string;
}

/** An included feature or category of a request (REQ-036-znu). */
export interface Feature {
  title: string;
  detail?: string;
}

/** A question the proposing agent raised, answered by the user in the app (REQ-036-znu). */
export interface ClarifyingQuestion {
  question: string;
  answer?: string;
  answered_by?: string;
  answered_at?: string;
}

export function featuresOf(doc: Doc): Feature[] {
  return Array.isArray(doc.data.features)
    ? (doc.data.features as Feature[]).filter((f) => f && typeof f.title === "string")
    : [];
}

export function clarifyingOf(doc: Doc): ClarifyingQuestion[] {
  return Array.isArray(doc.data.clarifying_questions)
    ? (doc.data.clarifying_questions as ClarifyingQuestion[]).filter((q) => q && typeof q.question === "string")
    : [];
}

/** The request has the structured view's fields (summary, features or questions). */
export function isStructured(doc: Doc): boolean {
  return (typeof doc.data.summary === "string" && doc.data.summary.trim() !== "") || featuresOf(doc).length > 0 || clarifyingOf(doc).length > 0;
}

export function questionsOf(doc: Doc): Question[] {
  return Array.isArray(doc.data.questions) ? (doc.data.questions as Question[]) : [];
}

/** Ask the requester a clarifying question. Their agent wakes, gets the answer and revises the request. */
export async function askQuestion(vault: Vault, cr: Doc, question: string) {
  const questions = [...questionsOf(cr), { question, asked_by: vault.identity, asked_at: new Date().toISOString() }];
  await saveDoc(vault, { ...cr, data: { ...cr.data, status: "needs_info", questions } });
}

export async function rejectChange(vault: Vault, cr: Doc) {
  await saveDoc(vault, { ...cr, data: { ...cr.data, status: "rejected", decided: today(), decided_by: vault.identity } });
}

/** Delete a requirement, exclusion or change request. */
export function removeDoc(vault: Vault, doc: Doc) {
  return invoke<void>("remove_vault_file", { dir: vault.dir, rel: doc.rel });
}

/** Turn Free Build on (REQ-040-epe): agents build without change requests and Charter records each change. */
export async function startFreeBuild(vault: Vault) {
  const config = { ...vault.config, free_build: true, free_build_since: new Date().toISOString() };
  await write(vault.dir, "charter.yaml", stringify(config));
}

/**
 * Turn Free Build off and catch the requirements up (REQ-040-epe): every recorded change
 * becomes a change request marked Built in Free Build, one per feature (REQ-038-dqz),
 * then the log is cleared. Returns the new change request ids.
 */
export async function endFreeBuild(vault: Vault): Promise<string[]> {
  const groups = catchUpGroups(parseFreeBuildLog(vault.freeBuild.log));
  const topics = new Set(itemsOf(vault, "topic").map((t) => t.data.id));
  const known = [...itemsOf(vault, "change")];
  const ids: string[] = [];
  for (const g of groups) {
    const id = nextId("CR", known, idSuffix());
    const data: Meta = {
      id,
      title: g.title,
      status: "proposed",
      created: new Date().toISOString(),
      requested_by: "Built in Free Build",
      free_build: true,
      ...(g.topic && topics.has(g.topic) ? { topic: g.topic } : {}),
      ...(g.summaries.length ? { summary: g.summaries.join(" ") } : g.descriptions.length ? { summary: g.descriptions.join(" ") } : {}),
      ...(g.descriptions.length > 1 ? { features: g.descriptions.map((d) => ({ title: d })) } : {}),
      ...(g.files.length ? { files: g.files } : {}),
    };
    const rel = `changes/${id}-${slugify(g.title)}.md`;
    await write(vault.dir, rel, renderFrontmatter(data, `# ${g.title}\n\n${catchUpBody(g, vault.freeBuild.since)}\n`), true);
    known.push({ rel, kind: "change", data: { ...data, id }, body: "" });
    ids.push(id);
  }
  // The log is cleared only once its change requests exist.
  await write(vault.dir, FREE_BUILD_LOG, "");
  const { free_build: _on, free_build_since: _since, ...rest } = vault.config;
  await write(vault.dir, "charter.yaml", stringify(rest));
  return ids;
}

/** One requirement in another's history (REQ-041-8se). */
export interface HistoryEntry {
  req: Doc;
  /** The change request it came from, if any. */
  source?: Doc;
  date: string;
}

/**
 * The history of one requirement (REQ-041-8se), built fresh for that requirement only.
 * Earlier: the requirements its source change request changed (`affects`), and theirs, back to the first.
 * Later: requirements whose change request lists it in `affects`, and their later changes too. Newest first.
 */
export function requirementHistory(vault: Vault, req: Doc): { earlier: HistoryEntry[]; later: HistoryEntry[] } {
  const reqs = vault.docs.filter((d) => d.kind === "requirement");
  const num = (id: unknown) => /^REQ-(\d+)/.exec(String(id ?? ""))?.[1];
  // Affects lists sometimes give only the number part of an id (REQ-002 for REQ-002-mcp-scope-gate).
  const find = (id: string) => reqs.find((r) => r.data.id === id) ?? reqs.find((r) => num(r.data.id) !== undefined && num(r.data.id) === num(id));
  const sourceOf = (r: Doc) => vault.docs.find((d) => d.kind === "change" && d.data.id === r.data.source);
  const affectsOf = (r: Doc): Doc[] => {
    const a = sourceOf(r)?.data.affects;
    return Array.isArray(a) ? a.flatMap((id) => find(String(id)) ?? []).filter((x) => x.rel !== r.rel) : [];
  };
  const walk = (next: (r: Doc) => Doc[]) => {
    const seen = new Set([req.rel]);
    const out: Doc[] = [];
    const queue = [req];
    while (queue.length) {
      for (const n of next(queue.shift()!)) {
        if (seen.has(n.rel)) continue;
        seen.add(n.rel);
        out.push(n);
        queue.push(n);
      }
    }
    return out;
  };
  const entry = (r: Doc): HistoryEntry => {
    const source = sourceOf(r);
    const date = String(r.data.approved_at ?? r.data.requested_at ?? source?.data.created ?? "");
    return { req: r, ...(source ? { source } : {}), date };
  };
  const newest = (a: HistoryEntry, b: HistoryEntry) => b.date.localeCompare(a.date) || String(b.req.data.id).localeCompare(String(a.req.data.id));
  return {
    earlier: walk(affectsOf).map(entry).sort(newest),
    later: walk((r) => reqs.filter((o) => affectsOf(o).some((x) => x.rel === r.rel))).map(entry).sort(newest),
  };
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// ---- Intake (REQ-029-f0w) ----

/** Run the user's AI tool in the project to classify waiting items. Resolves with its exit code. */
export function runClassify(vault: Vault, command: string): Promise<number> {
  return invoke<number>("classify_intake", { project: vault.project, command });
}
