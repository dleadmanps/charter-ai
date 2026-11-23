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
