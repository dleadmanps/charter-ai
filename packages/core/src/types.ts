/** Lifecycle of a requirement. Only `approved` and `done` count as in scope. */
export type RequirementStatus = "draft" | "approved" | "done" | "dropped";
export type Priority = "must" | "should" | "could" | "wont";
/** `needs_info`: the reviewer asked a question; the requester must answer before review continues. */
export type ChangeStatus = "proposed" | "needs_info" | "approved" | "rejected";

/** One clarifying question on a change request, and its answer once given. */
export interface Question {
  question: string;
  asked_by: string;
  asked_at: string;
  answer?: string;
  answered_by?: string;
  answered_at?: string;
}

export interface VaultConfig {
  name: string;
  /** Vault format version, bumped on breaking changes to the file layout. */
  format: number;
}

/** A markdown file with YAML frontmatter, as stored in the vault. */
export interface VaultDoc<T> {
  /** Absolute path of the file. */
  path: string;
  data: T;
  body: string;
}

export interface RequirementMeta {
  id: string;
  title: string;
  status: RequirementStatus;
  priority?: Priority;
  tags?: string[];
  /** Parent topic id (TOP-xxx). */
  topic?: string;
}

/** A parent grouping of requirements, e.g. "Desktop app". With `parent`, it is a sub-topic (one level deep). */
export interface TopicMeta {
  id: string;
  title: string;
  /** Parent topic id: set only on sub-topics. */
  parent?: string;
}

/** A topic a change request proposes to create when no existing one fits. */
export interface NewTopic {
  title: string;
  description: string;
  /** Existing top-level topic to create this under, as a sub-topic. */
  parent?: string;
}

/** Something the project has explicitly decided NOT to do. */
export interface ExclusionMeta {
  id: string;
  title: string;
  tags?: string[];
}

export interface ChangeRequestMeta {
  id: string;
  title: string;
  status: ChangeStatus;
  created: string;
  requested_by: string;
  /** Requirement or exclusion ids this change touches. */
  affects?: string[];
  /** Clarifying questions from the reviewer, oldest first. */
  questions?: Question[];
  /** Bumped each time the request is revised after a question. Starts at 1. */
  revision?: number;
  /** Existing parent topic for the requirement this would become. */
  topic?: string;
  /** Or a new topic to create on approval, when none fits. */
  new_topic?: NewTopic;
}

export interface Vault {
  /** Absolute path of the `.charter` directory. */
  dir: string;
  config: VaultConfig;
  prd?: VaultDoc<Record<string, unknown>>;
  brd?: VaultDoc<Record<string, unknown>>;
  requirements: VaultDoc<RequirementMeta>[];
  exclusions: VaultDoc<ExclusionMeta>[];
  changes: VaultDoc<ChangeRequestMeta>[];
  topics: VaultDoc<TopicMeta>[];
}

/** One line of `trace.jsonl`: links a piece of work to the requirements it serves. */
export interface TraceEntry {
  at: string;
  requirements: string[];
  summary: string;
  files?: string[];
  commit?: string;
}
