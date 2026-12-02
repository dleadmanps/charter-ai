import { parse, stringify } from "yaml";

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Split a markdown file into its YAML frontmatter and body. */
export function parseFrontmatter<T = Record<string, unknown>>(
  text: string,
): { data: T; body: string } {
  const match = FRONTMATTER.exec(text);
  if (!match) return { data: {} as T, body: text };
  const data = (parse(match[1]) ?? {}) as T;
  return { data, body: text.slice(match[0].length) };
}

/** Render frontmatter and body back into a markdown file. */
export function renderFrontmatter(data: object, body: string): string {
  return `---\n${stringify(data).trimEnd()}\n---\n\n${body.trim()}\n`;
}

/** Turn a title into a short filename slug. */
export function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "untitled"
  );
}

/**
 * Next free id for a prefix, e.g. `REQ-004` after REQ-001..REQ-003.
 * Pass a `suffix` (e.g. `REQ-004-k3f`) so two writers creating an
 * item at the same moment never produce the same id.
 */
export function nextId(prefix: string, existing: { data: { id: string } }[], suffix?: string): string {
  const pattern = new RegExp(`^${prefix}-(\\d+)(?:-[a-z0-9]+)?$`);
  const max = existing.reduce((m, d) => {
    const n = pattern.exec(d.data.id)?.[1];
    return n ? Math.max(m, Number(n)) : m;
  }, 0);
  return `${prefix}-${String(max + 1).padStart(3, "0")}${suffix ? `-${suffix}` : ""}`;
}

/** Short random id suffix, so ids made at the same moment (two agents, or the app and an agent) never collide. */
export function idSuffix(): string {
  return Math.random().toString(36).slice(2, 5).padEnd(3, "0");
}

export const FORMAT_VERSION = 1;

/** Files of a new, empty vault, keyed by path relative to `.charter/`. */
export function vaultTemplates(name: string): Record<string, string> {
  return {
    "charter.yaml": stringify({ name, format: FORMAT_VERSION }),
    "prd.md": renderFrontmatter(
      { type: "prd", status: "draft" },
      `# ${name}: Product Requirements\n\n## Problem\n\n## Users\n\n## Goals\n\n## Non-goals\n`,
    ),
    "brd.md": renderFrontmatter(
      { type: "brd", status: "draft" },
      `# ${name}: Business Requirements\n\n## Business objective\n\n## Success metrics\n\n## Constraints\n`,
    ),
    "trace.jsonl": "",
    // Work sessions and AI presence are this computer only (REQ-034-bpn).
    ".gitignore": "# Local work sessions (this computer only)\n.sessions/\n",
  };
}

/** Heading that marks Charter's section in a project's CLAUDE.md (REQ-027-txx). */
export const CLAUDE_SECTION_HEADING = "## Charter scope gate";

/** Charter's rules for AI assistants, added to a new project's CLAUDE.md. */
export const CLAUDE_SECTION = `${CLAUDE_SECTION_HEADING}

This project's scope (PRD, BRD, approved requirements) is kept by Charter in \`.charter/\`. The \`charter\` MCP server (see \`.mcp.json\`) reads it.

- Charter does not infer. Before any change to behaviour or appearance (even small styling tweaks), call \`charter_check_change\` with the approved requirement that states it and the exact sentence quoted. If no requirement states it, it's a change request: call \`charter_propose_change\` once per feature (a request with several features becomes several change requests), show the user only the \`report\` table, and wait for each decision with its \`waitCommand\`.
- If \`charter_check_change\` answers \`free_build\`, the user has turned Free Build on: build it without a change request, then call \`charter_link_work\` with no requirement ids and the same \`feature\`.
- In-scope work: call \`charter_start_work\` first, run its \`watchCommand\` in the background, and if requirements change mid-task, stop and show the user only the change table.
- Never edit \`.charter/\` by hand to widen scope. The user approves scope in the Charter app.
`;

/** CLAUDE.md with Charter's section added, or undefined when it already has one. */
export function withClaudeSection(existing: string | undefined): string | undefined {
  if (existing === undefined || existing.trim() === "") return `# Project\n\n${CLAUDE_SECTION}`;
  if (existing.split(/\r?\n/).some((l) => l.trim() === CLAUDE_SECTION_HEADING)) return undefined;
  return `${existing}${existing.endsWith("\n") ? "" : "\n"}\n${CLAUDE_SECTION}`;
}

/**
 * .mcp.json with the `charter` server added, keeping every other entry; undefined when
 * it already has one. Throws if the existing file isn't valid JSON.
 */
export function withMcpEntry(existing: string | undefined, cliPath: string): string | undefined {
  const config = existing?.trim() ? (JSON.parse(existing) as { mcpServers?: Record<string, unknown> }) : {};
  if (config.mcpServers?.charter) return undefined;
  const next = { ...config, mcpServers: { ...(config.mcpServers ?? {}), charter: { command: "node", args: [cliPath, "mcp"] } } };
  return `${JSON.stringify(next, null, 2)}\n`;
}
