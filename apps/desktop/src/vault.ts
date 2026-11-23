import { invoke } from "@tauri-apps/api/core";
import { parse } from "yaml";
import {
  CLAUDE_SECTION,
  CLAUDE_SECTION_HEADING,
  idSuffix,
  nextId,
  parseFrontmatter,
  renderFrontmatter,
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
  /** `.charter/` is its own checkout of the `charter` branch, synced with teammates. */
  shared: boolean;
  /** Who is using the app (git user.name), recorded on decisions. */
  identity: string;
  /** The project is a git repo, so its vault can be shared. */
  canShare: boolean;
  /** The vault branch has been pushed to a remote. */
  published: boolean;
  /** Sender addresses Intake watches, from `intake.yaml` (REQ-029-f0w). */
  watch: string[];
}

interface VaultInfo {
  shared: boolean;
  identity: string;
  can_share: boolean;
  published: boolean;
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

export async function openVault(path: string): Promise<Vault> {
  let snap: Snapshot;
  try {
    snap = await invoke<Snapshot>("open_vault", { path });
  } catch (err) {
    if (err === "NO_VAULT") throw new NoVaultError(path);
    throw new Error(String(err));
  }
  let name = snap.project.split("/").pop() ?? "Project";
  const docs: Doc[] = [];
  let watch: string[] = [];
  for (const file of snap.files) {
    if (file.rel === "intake.yaml") {
      const w = (parse(file.content) as { watch?: unknown } | null)?.watch;
      watch = Array.isArray(w) ? w.map(String) : [];
      continue;
    }
    if (file.rel === "charter.yaml") {
      name = (parse(file.content) as { name?: string } | null)?.name ?? name;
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
  return { dir: snap.dir, project: snap.project, name, docs, shared: info.shared, identity: info.identity, canShare: info.can_share, published: info.published, watch };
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
 * Set up a project completely (REQ-027-txx): git, the vault on its own `charter`
 * branch, .gitignore, .mcp.json, CLAUDE.md, first commits, push when there's a remote.
 */
export async function setupProject(project: string, name: string, cliPath?: string): Promise<SetupResult> {
  const r = await invoke<{ steps: string[]; ai_connected: boolean }>("setup_project", {
    project,
    templates: vaultTemplates(name),
    cliPath: cliPath ?? null,
    claudeSection: CLAUDE_SECTION,
    claudeHeading: CLAUDE_SECTION_HEADING,
  });
  return { steps: r.steps, aiConnected: r.ai_connected };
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

/** Push a vault set up without a remote, once the repo has one. */
export function publishVault(vault: Vault): Promise<string> {
  return invoke<string>("publish_vault", { dir: vault.dir });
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
  // Shared vaults get a random suffix so two devices never create the same id.
  const id = nextId(spec.prefix, itemsOf(vault, kind), vault.shared ? idSuffix() : undefined);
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
  const id = nextId("TOP", itemsOf(vault, "topic"), vault.shared ? idSuffix() : undefined);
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

export interface Question {
  question: string;
  asked_by: string;
  asked_at: string;
  answer?: string;
  answered_by?: string;
  answered_at?: string;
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

export interface SyncResult {
  received: boolean;
  pushed: boolean;
}

/** Commit, pull and push a shared vault. No-op for a local-only vault. */
export function syncVault(vault: Vault) {
  return invoke<SyncResult>("sync_vault", { dir: vault.dir });
}

/** Move the vault onto its own branch and push it. Returns notes about the code branch. */
export function shareVault(vault: Vault) {
  return invoke<string[]>("share_vault", { project: vault.project });
}

/** Clone only the shared vault (no code) into `<project>/.charter`. Returns the project path. */
export function joinVault(url: string, project: string) {
  return invoke<string>("join_vault", { url, project });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// ---- Intake (REQ-029-f0w) ----

/** Save the watched sender addresses, shared with the team in `intake.yaml`. */
export async function saveWatch(vault: Vault, watch: string[]) {
  const clean = [...new Set(watch.map((w) => w.trim().toLowerCase()).filter(Boolean))];
  const body = clean.length ? `watch:\n${clean.map((w) => `  - ${JSON.stringify(w)}`).join("\n")}\n` : "watch: []\n";
  await write(vault.dir, "intake.yaml", `# Sender addresses Charter's Intake watches.\n${body}`);
}

export interface IntakeConnection {
  connected: boolean;
  email?: string;
  storage?: "keychain" | "file";
}

export async function intakeStatus(): Promise<IntakeConnection> {
  const s = await invoke<{ connected: boolean; email: string | null; storage: "keychain" | "file" | null }>("intake_status");
  return { connected: s.connected, email: s.email ?? undefined, storage: s.storage ?? undefined };
}

export async function intakeConnect(email: string, password: string): Promise<IntakeConnection> {
  const s = await invoke<{ connected: boolean; email: string | null; storage: "keychain" | "file" | null }>("intake_connect", { email, password });
  return { connected: s.connected, email: s.email ?? undefined, storage: s.storage ?? undefined };
}

export function intakeDisconnect(): Promise<void> {
  return invoke<void>("intake_disconnect");
}

/** Fetch new emails from watched senders into the vault. */
export async function intakeCheck(vault: Vault): Promise<number> {
  return (await invoke<{ added: number }>("intake_check", { dir: vault.dir, watch: vault.watch })).added;
}

/** Run the user's AI tool in the project to classify waiting items. Resolves with its exit code. */
export function runClassify(vault: Vault, command: string): Promise<number> {
  return invoke<number>("classify_intake", { project: vault.project, command });
}
