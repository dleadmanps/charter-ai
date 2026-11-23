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
  requirements: ScopeMatch[];
  exclusions: ScopeMatch[];
  /** Open change requests the change may duplicate. */
  pendingChanges: ScopeMatch[];
  guidance: string;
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
    vault.changes.filter((c) => c.data.status === "proposed"),
    threshold,
  );

  let signal: ScopeSignal;
  let guidance: string;
  if (exclusions.length > 0 && (requirements.length === 0 || exclusions[0].score >= requirements[0].score)) {
    signal = "conflicts_with_exclusion";
    guidance =
      "This change resembles something the project explicitly excluded. Do not build it. " +
      "If the user wants it anyway, call charter_propose_change and wait for approval.";
  } else if (requirements.length > 0) {
    signal = "matches_requirement";
    guidance =
      "This change appears to serve the listed requirement(s). Read them to confirm the change " +
      "stays within what they describe, then cite their ids with charter_link_work when done.";
  } else {
    signal = "no_match";
    guidance =
      "No approved requirement covers this change. Treat it as potential scope creep: unless it is " +
      "pure maintenance (refactor, fix, test) for existing scope, call charter_propose_change instead of building it.";
  }
  return { signal, requirements, exclusions, pendingChanges, guidance };
}
