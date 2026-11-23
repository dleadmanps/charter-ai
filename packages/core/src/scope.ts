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
}

export type ScopeSignal = "matches_requirement" | "conflicts_with_exclusion" | "no_match";

export interface ScopeCheck {
  signal: ScopeSignal;
  /** Why the change is out of scope, e.g. "OOS-001: Cloud sync". Absent when it matches. */
  conflict?: string;
  /** Markdown table row-set to show the user verbatim when out of scope. */
  report?: string;
  requirements: ScopeMatch[];
  exclusions: ScopeMatch[];
  /** Open change requests the change may duplicate. */
  pendingChanges: ScopeMatch[];
  guidance: string;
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
      return { id: d.data.id, title: d.data.title, score: shared.length / query.size, shared };
    })
    .filter((m) => m.score >= min)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

/**
 * Compare a proposed change against the approved scope.
 *
 * This is a cheap lexical pre-filter, not the judge. The calling AI assistant
 * makes the final call using the returned requirements and guidance; Charter
 * itself needs no model or API key.
 */
export function checkChange(vault: Vault, description: string, threshold = 0.25): ScopeCheck {
  const query = terms(description);
  const requirements = rank(query, inScope(vault), threshold);
  const exclusions = rank(query, vault.exclusions, threshold);
  const pendingChanges = rank(
    query,
    vault.changes.filter((c) => c.data.status === "proposed" || c.data.status === "needs_info"),
    threshold,
  );

  if (exclusions.length > 0 && (requirements.length === 0 || exclusions[0].score >= requirements[0].score)) {
    const conflict = `${exclusions[0].id}: ${exclusions[0].title}`;
    return {
      signal: "conflicts_with_exclusion",
      conflict,
      report: conflictTable([{ request: description, conflict }]),
      requirements,
      exclusions,
      pendingChanges,
      guidance: "Out of scope. Show the user `report`, then call charter_propose_change.",
    };
  }
  if (requirements.length > 0) {
    return {
      signal: "matches_requirement",
      requirements,
      exclusions,
      pendingChanges,
      guidance:
        "Possible match. Read the requirement(s) to confirm they really cover this; if they do, build it and call " +
        `charter_link_work. If not, treat it as out of scope with conflict "${NOT_COVERED}".`,
    };
  }
  return {
    signal: "no_match",
    conflict: NOT_COVERED,
    report: conflictTable([{ request: description, conflict: NOT_COVERED }]),
    requirements,
    exclusions,
    pendingChanges,
    guidance:
      "Out of scope unless it is a fix, refactor or test for existing scope. Show the user `report`, then call charter_propose_change.",
  };
}
