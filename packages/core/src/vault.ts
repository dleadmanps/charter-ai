import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { parseFrontmatter, vaultTemplates } from "./markdown.js";
import type { Vault, VaultConfig, VaultDoc } from "./types.js";

export const VAULT_DIR = ".charter";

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
  const [prd, brd, requirements, exclusions, changes, topics, intake, bugs] = await Promise.all([
    readOptionalDoc<Record<string, unknown>>(join(dir, "prd.md")),
    readOptionalDoc<Record<string, unknown>>(join(dir, "brd.md")),
    readFolder(join(dir, "requirements")),
    readFolder(join(dir, "exclusions")),
    readFolder(join(dir, "changes")),
    readFolder(join(dir, "topics")),
    readFolder(join(dir, "intake")),
    readFolder(join(dir, "bugs")),
  ]);
  return {
    dir,
    config,
    prd,
    brd,
    requirements: requirements as Vault["requirements"],
    exclusions: exclusions as Vault["exclusions"],
    changes: changes as Vault["changes"],
    topics: topics as Vault["topics"],
    intake: intake as Vault["intake"],
    bugs: bugs as Vault["bugs"],
  };
}

/** Create an empty vault in `projectDir/.charter`. Refuses to overwrite an existing one. */
export async function initVault(projectDir: string, name: string): Promise<string> {
  const dir = join(resolve(projectDir), VAULT_DIR);
  if (existsSync(join(dir, "charter.yaml"))) {
    throw new Error(`A Charter vault already exists at ${dir}`);
  }
  for (const sub of ["requirements", "exclusions", "changes", "topics"]) {
    await mkdir(join(dir, sub), { recursive: true });
  }
  for (const [rel, content] of Object.entries(vaultTemplates(name))) {
    await writeFile(join(dir, rel), content);
  }
  return dir;
}

/** "Topic › Sub-topic" for a sub-topic, or just the topic title. */
export function topicPath(vault: Vault, id: string): string | undefined {
  const t = vault.topics.find((x) => x.data.id === id);
  if (!t) return undefined;
  const parent = t.data.parent ? vault.topics.find((x) => x.data.id === t.data.parent) : undefined;
  return parent ? `${parent.data.title} › ${t.data.title}` : t.data.title;
}
