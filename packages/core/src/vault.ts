import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { parseFrontmatter, renderFrontmatter } from "./markdown.js";
import type { Vault, VaultConfig, VaultDoc } from "./types.js";

export const VAULT_DIR = ".charter";
export const FORMAT_VERSION = 1;

/** Walk up from `start` until a directory containing `.charter/` is found. */
export function findVault(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    const candidate = join(dir, VAULT_DIR);
    if (existsSync(join(candidate, "charter.yaml"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function readDoc<T>(path: string): Promise<VaultDoc<T>> {
  const { data, body } = parseFrontmatter<T>(await readFile(path, "utf8"));
  return { path, data, body };
}

async function readOptionalDoc<T>(path: string): Promise<VaultDoc<T> | undefined> {
  return existsSync(path) ? readDoc<T>(path) : undefined;
}

async function readFolder<T extends { id: string }>(dir: string): Promise<VaultDoc<T>[]> {
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((n) => n.endsWith(".md")).sort();
  const docs = await Promise.all(names.map((n) => readDoc<T>(join(dir, n))));
  return docs.filter((d) => typeof d.data.id === "string");
}

/** Load every document in a vault. `dir` is the `.charter` directory itself. */
export async function loadVault(dir: string): Promise<Vault> {
  const config = parse(await readFile(join(dir, "charter.yaml"), "utf8")) as VaultConfig;
  const [prd, brd, requirements, exclusions, changes] = await Promise.all([
    readOptionalDoc<Record<string, unknown>>(join(dir, "prd.md")),
    readOptionalDoc<Record<string, unknown>>(join(dir, "brd.md")),
    readFolder(join(dir, "requirements")),
    readFolder(join(dir, "exclusions")),
    readFolder(join(dir, "changes")),
  ]);
  return {
    dir,
    config,
    prd,
    brd,
    requirements: requirements as Vault["requirements"],
    exclusions: exclusions as Vault["exclusions"],
    changes: changes as Vault["changes"],
  };
}

/** Create an empty vault in `projectDir/.charter`. Refuses to overwrite an existing one. */
export async function initVault(projectDir: string, name: string): Promise<string> {
  const dir = join(resolve(projectDir), VAULT_DIR);
  if (existsSync(join(dir, "charter.yaml"))) {
    throw new Error(`A Charter vault already exists at ${dir}`);
  }
  for (const sub of ["requirements", "exclusions", "changes"]) {
    await mkdir(join(dir, sub), { recursive: true });
  }
  const config: VaultConfig = { name, format: FORMAT_VERSION };
  await writeFile(join(dir, "charter.yaml"), stringify(config));
  await writeFile(
    join(dir, "prd.md"),
    renderFrontmatter(
      { type: "prd", status: "draft" },
      `# ${name}: Product Requirements\n\n## Problem\n\n## Users\n\n## Goals\n\n## Non-goals\n`,
    ),
  );
  await writeFile(
    join(dir, "brd.md"),
    renderFrontmatter(
      { type: "brd", status: "draft" },
      `# ${name}: Business Requirements\n\n## Business objective\n\n## Success metrics\n\n## Constraints\n`,
    ),
  );
  await writeFile(join(dir, "trace.jsonl"), "");
  return dir;
}

/** Next free id for a prefix, e.g. `REQ-004` after REQ-001..REQ-003. */
export function nextId(prefix: string, existing: { data: { id: string } }[]): string {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  const max = existing.reduce((m, d) => {
    const n = pattern.exec(d.data.id)?.[1];
    return n ? Math.max(m, Number(n)) : m;
  }, 0);
  return `${prefix}-${String(max + 1).padStart(3, "0")}`;
}
