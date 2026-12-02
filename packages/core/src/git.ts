import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { parse, stringify } from "yaml";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { VaultStorage } from "./types.js";
import { VAULT_DIR } from "./vault.js";

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    windowsHide: true,
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

async function tryGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, ...args);
  } catch {
    return undefined;
  }
}

/** Who is acting: git user.name, falling back to the OS user. */
export async function identity(vaultDir: string): Promise<string> {
  const name = await tryGit(vaultDir, "config", "user.name");
  if (name) return name;
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}

/**
 * A vault from before REQ-034-bpn: `.charter/` is a git worktree of a separate
 * `charter` branch (its `.git` is a file pointing at the main repository).
 */
export function isWorktreeVault(vaultDir: string): boolean {
  return existsSync(join(vaultDir, ".git")) && !existsSync(join(vaultDir, ".git", "HEAD"));
}

const isVaultLine = (l: string | undefined) => [`${VAULT_DIR}/`, VAULT_DIR, `/${VAULT_DIR}/`, `/${VAULT_DIR}`].includes(l?.trim() ?? "");

/** Comment written above the `.charter/` line in `.gitignore` for a Keep local vault (REQ-042-3ly). */
export const VAULT_IGNORE_COMMENT = "# Charter vault: kept on this computer only";

/** `.gitignore` without the lines that ignore `.charter/` (and the Charter comment above them). */
export function withoutVaultIgnore(text: string): string {
  const lines = text.split("\n");
  const out = lines.filter((l, i) => {
    if (isVaultLine(l)) return false;
    if (l.trim().startsWith("# Charter vault") && isVaultLine(lines[i + 1])) return false;
    return true;
  });
  return out.join("\n");
}

/** `.gitignore` with `.charter/` ignored, or undefined when it already is. */
export function withVaultIgnore(text: string | undefined): string | undefined {
  const before = text ?? "";
  if (before.split("\n").some(isVaultLine)) return undefined;
  const sep = before === "" || before.endsWith("\n") ? "" : "\n";
  return `${before}${sep}${VAULT_IGNORE_COMMENT}\n${VAULT_DIR}/\n`;
}

/**
 * Turn a worktree vault into an ordinary `.charter/` folder on the code branch
 * (REQ-034-bpn). All vault files, including uncommitted ones, are kept; the
 * `.gitignore` entry for `.charter/` is removed, and both are staged (not
 * committed). The local `charter` branch is left as it is and never pushed.
 * Returns what was done; empty when there was nothing to convert.
 */
export async function convertWorktreeVault(projectDir: string): Promise<string[]> {
  const vaultDir = join(projectDir, VAULT_DIR);
  if (!isWorktreeVault(vaultDir)) return [];
  const staging = await mkdtemp(join(tmpdir(), "charter-convert-"));
  const copy = join(staging, "vault");
  await cp(vaultDir, copy, { recursive: true, filter: (src) => src !== join(vaultDir, ".git") });
  await git(projectDir, "worktree", "remove", "--force", VAULT_DIR);
  await cp(copy, vaultDir, { recursive: true });
  await rm(staging, { recursive: true, force: true });
  // The LF / union-merge rules only mattered for syncing between devices.
  await rm(join(vaultDir, ".gitattributes"), { force: true });

  const steps = [`Moved the vault off the 'charter' branch into an ordinary ${VAULT_DIR}/ folder (the branch is kept, unchanged)`];
  const ignore = join(projectDir, ".gitignore");
  if (existsSync(ignore)) {
    const before = await readFile(ignore, "utf8");
    const after = withoutVaultIgnore(before);
    if (after !== before) {
      await writeFile(ignore, after);
      await git(projectDir, "add", ".gitignore");
      steps.push(`Removed ${VAULT_DIR}/ from .gitignore`);
    }
  }
  await git(projectDir, "add", "--", VAULT_DIR);
  steps.push(`Staged ${VAULT_DIR}/ on the code branch: commit it with your code`);
  return steps;
}

/** Where the vault is kept (REQ-042-3ly). A vault without the setting is committed with the code, as before. */
export async function vaultStorage(projectDir: string): Promise<VaultStorage> {
  try {
    const config = parse(await readFile(join(projectDir, VAULT_DIR, "charter.yaml"), "utf8")) as { vault_storage?: unknown };
    return config?.vault_storage === "local" ? "local" : "repo";
  } catch {
    return "repo";
  }
}

async function inRepo(dir: string): Promise<boolean> {
  return (await tryGit(dir, "rev-parse", "--show-toplevel")) !== undefined;
}

/**
 * Choose where the vault goes (REQ-042-3ly). `local`: `.charter/` is added to
 * `.gitignore` and no longer tracked (its files stay on disk). `repo`: the
 * `.gitignore` entry goes and `.charter/` is staged to commit with the code.
 * Changes are staged, never committed or pushed. Returns what was done.
 */
export async function setVaultStorage(projectDir: string, storage: VaultStorage): Promise<string[]> {
  const configPath = join(projectDir, VAULT_DIR, "charter.yaml");
  if (!existsSync(configPath)) throw new Error(`No Charter vault in ${projectDir}. Run charter init first.`);
  const config = (parse(await readFile(configPath, "utf8")) as Record<string, unknown> | null) ?? {};
  const steps: string[] = [];
  if (config.vault_storage !== storage) {
    await writeFile(configPath, stringify({ ...config, vault_storage: storage }));
    steps.push(storage === "local" ? "Set the vault to Keep local" : "Set the vault to Push with the code");
  }
  const repo = await inRepo(projectDir);
  const ignore = join(projectDir, ".gitignore");
  const current = existsSync(ignore) ? await readFile(ignore, "utf8") : undefined;
  if (storage === "local") {
    const next = withVaultIgnore(current);
    if (next !== undefined) {
      await writeFile(ignore, next);
      if (repo) await git(projectDir, "add", ".gitignore");
      steps.push(`Added ${VAULT_DIR}/ to .gitignore`);
    }
    if (repo && (await git(projectDir, "ls-files", "--", VAULT_DIR)) !== "") {
      // -f: the staged copy may differ from the file; --cached never touches the files on disk.
      await git(projectDir, "rm", "-r", "-q", "-f", "--cached", "--", VAULT_DIR);
      steps.push(`Stopped tracking ${VAULT_DIR}/ (its files stay on this computer): commit this with your code`);
    }
  } else {
    if (current !== undefined) {
      const next = withoutVaultIgnore(current);
      if (next !== current) {
        await writeFile(ignore, next);
        if (repo) await git(projectDir, "add", ".gitignore");
        steps.push(`Removed ${VAULT_DIR}/ from .gitignore`);
      }
    }
    if (repo) {
      await git(projectDir, "add", "--", VAULT_DIR);
      if ((await git(projectDir, "diff", "--cached", "--name-only", "--", VAULT_DIR)) !== "") {
        steps.push(`Staged ${VAULT_DIR}/ on the code branch: commit it with your code`);
      }
    }
  }
  return steps;
}

/** Whether any commit in this repository (any branch, tag or remote branch) still contains `.charter/`. */
export async function vaultInHistory(projectDir: string): Promise<boolean> {
  if (!(await inRepo(projectDir))) return false;
  return ((await tryGit(projectDir, "log", "--all", "-1", "--format=%H", "--", VAULT_DIR)) ?? "") !== "";
}

/**
 * Remove `.charter/` from every commit on this repository's local branches and
 * tags (REQ-042-3ly, for a Keep local vault). The vault's files on disk are kept.
 * Other uncommitted changes must be committed or stashed first. The rewrite is
 * local: Charter never pushes, so the steps say how to update the remote.
 */
export async function removeVaultFromHistory(projectDir: string): Promise<string[]> {
  if (!(await inRepo(projectDir))) throw new Error("This project isn't a git repository.");
  const others = (await git(projectDir, "status", "--porcelain", "--untracked-files=no"))
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.slice(3).replace(/^"/, "").startsWith(`${VAULT_DIR}/`));
  if (others.length) {
    throw new Error(`Commit or stash your other changes first, so rewriting history can't lose them:\n${others.join("\n")}`);
  }
  if (!(await vaultInHistory(projectDir))) return [];

  // Keep the vault's files: rewriting checks out the new history, which has no .charter/.
  const vaultDir = join(projectDir, VAULT_DIR);
  const staging = await mkdtemp(join(tmpdir(), "charter-history-"));
  const backup = join(staging, "vault");
  if (existsSync(vaultDir)) await cp(vaultDir, backup, { recursive: true });
  try {
    // filter-branch needs a clean tree: put the vault's tracked files back as committed for now.
    await tryGit(projectDir, "reset", "-q", "--", VAULT_DIR);
    await tryGit(projectDir, "checkout", "HEAD", "--", VAULT_DIR);
    await git(
      projectDir,
      "filter-branch",
      "--force",
      "--index-filter",
      `git rm -r -q --cached --ignore-unmatch -- ${VAULT_DIR}`,
      "--prune-empty",
      // Without it, annotated tags keep pointing at the old commits.
      "--tag-name-filter",
      "cat",
      "--",
      "--branches",
      "--tags",
    );
  } finally {
    if (existsSync(backup)) {
      await rm(vaultDir, { recursive: true, force: true });
      await cp(backup, vaultDir, { recursive: true });
    }
    await rm(staging, { recursive: true, force: true });
  }
  // Drop filter-branch's backup refs and the reflog so the old vault isn't kept locally.
  const originals = (await git(projectDir, "for-each-ref", "--format=%(refname)", "refs/original/")).split("\n").filter(Boolean);
  for (const ref of originals) await git(projectDir, "update-ref", "-d", ref);
  await git(projectDir, "reflog", "expire", "--expire=now", "--all");
  await git(projectDir, "gc", "-q", "--prune=now");

  const steps = [`Removed ${VAULT_DIR}/ from every commit on this repository's branches and tags (its files stay on this computer)`];
  if ((await tryGit(projectDir, "remote")) ?? "") {
    steps.push("Your remote still has the old history. Charter never pushes: update it yourself with git push --force-with-lease --all (and --tags)");
  }
  if (((await tryGit(projectDir, "branch", "--list", "charter")) ?? "") !== "") {
    steps.push("The 'charter' branch from older Charter versions still holds a copy of the vault: delete it with git branch -D charter if you don't need it");
  }
  return steps;
}
