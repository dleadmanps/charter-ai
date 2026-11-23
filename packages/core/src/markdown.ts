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
 * Shared vaults pass a `suffix` (e.g. `REQ-004-k3f`) so two devices creating an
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

/** Short random id suffix for shared vaults. */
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
  };
}
