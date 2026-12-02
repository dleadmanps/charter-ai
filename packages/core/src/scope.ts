import type { ExclusionMeta, RequirementMeta, Vault, VaultDoc } from "./types.js";

const STOPWORDS = new Set(
  "a an and are as at be by can for from has have in into is it its of on or should so that the this to was we will with add adds adding make support user users when".split(
    " ",
  ),
);

/** Lowercased content words, lightly stemmed, used for overlap scoring. */
export function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    out.add(raw.replace(/(ing|ed|es|s)$/, ""));
  }
  return out;
}

/** Requirements that are currently in scope: approved, or already done. */
export function inScope(vault: Vault): VaultDoc<RequirementMeta>[] {
  return vault.requirements.filter((r) => r.data.status === "approved" || r.data.status === "done");
}

export interface ScopeMatch {
  id: string;
  title: string;
  /** Share of the change's terms found in this item, 0..1. */
  score: number;
  shared: string[];
  /** Parent topic id, for requirements. */
  topic?: string;
}

/**
 * `in_scope` only when an approved requirement was cited and the quoted text was
 * found in it. Charter never infers coverage (REQ-013).
 */
export type ScopeSignal = "in_scope" | "conflicts_with_exclusion" | "not_covered" | "free_build";

export interface ScopeCheck {
  signal: ScopeSignal;
  /** The verified requirement, when in scope. */
  requirement?: { id: string; title: string; quote: string };
  /** Why the change is out of scope, e.g. "OOS-001: Cloud sync". Absent when in scope. */
  conflict?: string;
  /** Markdown table to show the user verbatim when out of scope. */
  report?: string;
  /** Approved requirements sharing words with the change. Only hints for finding one to cite; never a verdict. */
  candidates: ScopeMatch[];
  /** Exclusions sharing words with the change. */
  exclusions: ScopeMatch[];
  /** Open change requests the change may duplicate. */
  pendingChanges: ScopeMatch[];
  guidance: string;
}

export interface CheckInput {
  /** The change, in one sentence. */
  description: string;
  /** Approved requirement the assistant says covers the change. */
  requirement?: string;
  /** The exact sentence from that requirement that states the change. */
  quote?: string;
  /** Free Build: the feature this change belongs to, so catch-up groups its changes into one change request. */
  feature?: string;
  /** Free Build: an existing topic id for the catch-up change request. */
  topic?: string;
}

/** Quotes shorter than this many words can't state a change on their own. */
export const MIN_QUOTE_WORDS = 4;

/** Whitespace- and case-insensitive text, with markdown emphasis and code marks dropped. */
function normalize(text: string): string {
  return text.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

const NOT_COVERED = "Not covered by an approved requirement";

/** A two-column table of out-of-scope requests, the only thing to show the user. */
export function conflictTable(rows: { request: string; conflict: string }[]): string {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
  return ["| Request | Conflict |", "|---|---|", ...rows.map((r) => `| ${cell(r.request)} | ${cell(r.conflict)} |`)].join(
    "\n",
  );
}

function rank(
  query: Set<string>,
  docs: VaultDoc<RequirementMeta | ExclusionMeta | { id: string; title: string }>[],
  min: number,
): ScopeMatch[] {
  if (query.size === 0) return [];
  return docs
    .map((d) => {
      const doc = terms(`${d.data.title} ${d.body} ${("tags" in d.data && d.data.tags?.join(" ")) || ""}`);
      const shared = [...query].filter((t) => doc.has(t));
      const topic = "topic" in d.data && typeof d.data.topic === "string" ? d.data.topic : undefined;
      return { id: d.data.id, title: d.data.title, score: shared.length / query.size, shared, ...(topic ? { topic } : {}) };
    })
    .filter((m) => m.score >= min)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

/**
 * Check a change against the approved scope, without inference: it is in scope
 * only when the caller cites an approved requirement and quotes text from it
 * that Charter finds there word for word. Everything else is a change request.
 */
export function checkChange(vault: Vault, input: CheckInput | string, threshold = 0.25): ScopeCheck {
  const { description, requirement, quote } = typeof input === "string" ? { description: input } : input;
  const result = check(vault, description, requirement, quote, threshold);
  // Free Build (REQ-040-epe): what would need a change request is built now and recorded.
  // Exclusions still apply.
  if (vault.config.free_build && result.signal === "not_covered") {
    return {
      signal: "free_build",
      candidates: result.candidates,
      exclusions: result.exclusions,
      pendingChanges: result.pendingChanges,
      guidance:
        "Free Build is on: build it, no change request needed. Charter has recorded this change. When done, call " +
        "charter_link_work with requirements [], the same `feature`, a summary and the files changed. When Free Build " +
        "is turned off, the recorded changes become change requests so the requirements catch up.",
    };
  }
  return result;
}

function check(vault: Vault, description: string, requirement: string | undefined, quote: string | undefined, threshold: number): ScopeCheck {
  const query = terms(description);
  const candidates = rank(query, inScope(vault), threshold);
  const exclusions = rank(query, vault.exclusions, threshold);
  const pendingChanges = rank(
    query,
    vault.changes.filter((c) => c.data.status === "proposed" || c.data.status === "needs_info"),
    threshold,
  );
  const outOfScope = (signal: ScopeSignal, conflict: string, guidance: string): ScopeCheck => ({
    signal,
    conflict,
    report: conflictTable([{ request: description, conflict }]),
    candidates,
    exclusions,
    pendingChanges,
    guidance,
  });
  const propose = "Out of scope. Show the user `report` only, then call charter_propose_change with this conflict.";

  if (requirement) {
    const req = vault.requirements.find((r) => r.data.id === requirement);
    if (!req) return outOfScope("not_covered", `${requirement} does not exist`, propose);
    if (req.data.status !== "approved" && req.data.status !== "done") {
      return outOfScope("not_covered", `${requirement} is ${req.data.status}, not approved`, propose);
    }
    const cleanQuote = normalize(quote ?? "");
    if (cleanQuote.split(" ").filter(Boolean).length < MIN_QUOTE_WORDS) {
      return outOfScope(
        "not_covered",
        `No quote from ${requirement} that states this`,
        `Quote the exact sentence (at least ${MIN_QUOTE_WORDS} words) from ${requirement} that states this change. ` +
          "If no sentence states it, it is out of scope: show the user `report` and call charter_propose_change.",
      );
    }
    if (!normalize(`${req.data.title}\n${req.body}`).includes(cleanQuote)) {
      return outOfScope("not_covered", `${requirement} does not state "${quote!.trim()}"`, propose);
    }
    return {
      signal: "in_scope",
      requirement: { id: req.data.id, title: req.data.title, quote: quote!.trim() },
      candidates,
      exclusions,
      pendingChanges,
      guidance:
        `In scope under ${req.data.id}. Build only what the quoted text states, nothing more; ` +
        "then call charter_link_work. Anything beyond it is a separate change request.",
    };
  }

  if (exclusions.length > 0) {
    return outOfScope(
      "conflicts_with_exclusion",
      `${exclusions[0].id}: ${exclusions[0].title}`,
      "Resembles an explicit exclusion. Show the user `report` only, then call charter_propose_change.",
    );
  }
  return outOfScope(
    "not_covered",
    NOT_COVERED,
    "No requirement cited. If an approved requirement explicitly states this change, call charter_check_change again " +
      "with its id and the exact sentence; `candidates` may help you find one. Otherwise: " +
      propose,
  );
}
