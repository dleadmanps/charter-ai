// Free Build (REQ-040-epe): while it is on, agents build without change requests and
// Charter records each change; turning it off turns the record into change requests.
// Pure functions only, so the desktop app can import them too.

/** The record of changes made in Free Build, one JSON object per line. */
export const FREE_BUILD_LOG = "free-build.jsonl";

/** One line of the Free Build log. */
export interface FreeBuildEntry {
  at: string;
  /** `change`: checked with charter_check_change. `built`: reported with charter_link_work. */
  kind: "change" | "built";
  /** The agent's one-line description of the change (change entries). */
  description?: string;
  /** The feature it belongs to, so catch-up groups changes of one feature into one change request. */
  feature?: string;
  /** What was built (built entries). */
  summary?: string;
  files?: string[];
  /** An existing topic id the agent suggested for the catch-up request. */
  topic?: string;
}

/** One catch-up change request: one feature built in Free Build. */
export interface CatchUpGroup {
  title: string;
  descriptions: string[];
  summaries: string[];
  files: string[];
  topic?: string;
}

export function parseFreeBuildLog(text: string): FreeBuildEntry[] {
  const out: FreeBuildEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as FreeBuildEntry;
      if (e && (e.kind === "change" || e.kind === "built")) out.push(e);
    } catch {
      // A partly written line is skipped, never fatal.
    }
  }
  return out;
}

/**
 * Group the log into one change request per feature (REQ-038-dqz). Entries naming the
 * same feature are grouped; a change with no feature is its own group; a `built` entry
 * with no feature belongs to the change checked just before it.
 */
export function catchUpGroups(entries: FreeBuildEntry[]): CatchUpGroup[] {
  const groups: CatchUpGroup[] = [];
  const byFeature = new Map<string, CatchUpGroup>();
  let last: CatchUpGroup | undefined;
  for (const e of entries) {
    const feature = e.feature?.trim();
    const key = feature?.toLowerCase();
    let g = key ? byFeature.get(key) : e.kind === "built" ? last : undefined;
    if (!g) {
      const title = feature || e.description?.trim() || e.summary?.trim() || "Change built in Free Build";
      g = { title, descriptions: [], summaries: [], files: [] };
      groups.push(g);
      if (key) byFeature.set(key, g);
    }
    if (e.description?.trim() && !g.descriptions.includes(e.description.trim())) g.descriptions.push(e.description.trim());
    if (e.summary?.trim()) g.summaries.push(e.summary.trim());
    for (const f of e.files ?? []) if (!g.files.includes(f)) g.files.push(f);
    if (!g.topic && e.topic) g.topic = e.topic;
    last = g;
  }
  return groups;
}

/** The text of a catch-up change request: what the agent recorded, nothing written by Charter. */
export function catchUpBody(g: CatchUpGroup, since?: string): string {
  const parts = [`**Built in Free Build**${since ? ` (Free Build turned on ${since.slice(0, 10)})` : ""}. Approving adds the requirement so scope matches the code; rejecting records that the built code is out of scope.`];
  if (g.descriptions.length) parts.push(`## Changes\n${g.descriptions.map((d) => `- ${d}`).join("\n")}`);
  if (g.summaries.length) parts.push(`## What was built\n${g.summaries.map((s) => `- ${s}`).join("\n")}`);
  if (g.files.length) parts.push(`## Files\n${g.files.map((f) => `- \`${f}\``).join("\n")}`);
  return parts.join("\n\n");
}
