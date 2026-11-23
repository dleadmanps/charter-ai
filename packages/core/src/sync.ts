import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { VAULT_DIR } from "./vault.js";

const run = promisify(execFile);

/** The branch that holds a shared vault. It never contains code. */
export const VAULT_BRANCH = "charter";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { windowsHide: true, cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function tryGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, ...args);
  } catch {
    return undefined;
  }
}

/**
 * A vault is shared when `.charter/` is its own git checkout (a worktree of the
 * `charter` branch, or an analyst's clone of it), separate from the code.
 */
export function isShared(vaultDir: string): boolean {
  return existsSync(join(vaultDir, ".git"));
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

export interface SyncResult {
  /** True when the pull brought in changes from someone else. */
  received: boolean;
  pushed: boolean;
}

/**
 * Commit local vault edits, rebase onto the remote `charter` branch, and push.
 * Only ever runs inside the vault checkout, so code and its branches are untouched.
 */
export async function syncVault(vaultDir: string, who?: string): Promise<SyncResult> {
  if (!isShared(vaultDir)) return { received: false, pushed: false };
  await ensureLineEndings(vaultDir);
  await git(vaultDir, "add", "-A");
  const dirty = (await git(vaultDir, "status", "--porcelain")) !== "";
  if (dirty) {
    await git(vaultDir, "commit", "-q", "-m", `Charter: update by ${who ?? (await identity(vaultDir))}`);
  }
  const upstream = await tryGit(vaultDir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
  if (!upstream) return { received: false, pushed: false };

  const before = await git(vaultDir, "rev-parse", "HEAD");
  await git(vaultDir, "fetch", "-q");
  const incoming = Number(await git(vaultDir, "rev-list", "--count", "HEAD..@{u}"));
  if (incoming > 0) {
    try {
      await git(vaultDir, "rebase", "-q", "@{u}");
    } catch (err) {
      await tryGit(vaultDir, "rebase", "--abort");
      throw new Error(`Vault sync conflict: two people edited the same document. Resolve it in ${vaultDir}. (${err})`);
    }
  }
  const outgoing = Number(await git(vaultDir, "rev-list", "--count", "@{u}..HEAD"));
  if (outgoing > 0) await git(vaultDir, "push", "-q");
  const after = await git(vaultDir, "rev-parse", "HEAD");
  return { received: incoming > 0 && before !== after, pushed: outgoing > 0 };
}

const EOL_RULE = "* text=auto eol=lf";
const VAULT_GITATTRIBUTES =
  "# Vault files stay LF on every platform, so Linux and Windows teammates don't see whole-file changes.\n" +
  `${EOL_RULE}\n` +
  "# Concurrent appends from different devices keep both lines.\ntrace.jsonl merge=union\n";

/** Older shared vaults predate the LF rule (REQ-026-5j2): add it on the next sync. */
async function ensureLineEndings(vaultDir: string) {
  const path = join(vaultDir, ".gitattributes");
  const current = existsSync(path) ? await readFile(path, "utf8") : "";
  if (current.split(/\r?\n/).some((l) => l.trim() === EOL_RULE)) return;
  await writeFile(path, `# Vault files stay LF on every platform.\n${EOL_RULE}\n${current}`);
}

/**
 * Move a project's vault onto its own `charter` branch, checked out at `.charter/`
 * as a git worktree. The code branch stops tracking `.charter/` and ignores it.
 * Pushes the branch when the repo has an `origin` remote.
 */
export async function shareVault(projectDir: string): Promise<{ pushed: boolean; notes: string[] }> {
  const vaultDir = join(projectDir, VAULT_DIR);
  if (!existsSync(join(vaultDir, "charter.yaml"))) throw new Error(`No Charter vault at ${vaultDir}`);
  if (isShared(vaultDir)) throw new Error("This vault is already shared on its own branch.");
  const top = await tryGit(projectDir, "rev-parse", "--show-toplevel");
  if (!top) throw new Error(`${projectDir} is not a git repository. Run \`git init\` first.`);
  if (await tryGit(projectDir, "rev-parse", "--verify", "--quiet", `refs/heads/${VAULT_BRANCH}`)) {
    throw new Error(`A '${VAULT_BRANCH}' branch already exists in this repo. Rename or delete it first.`);
  }

  // 1. Build the orphan branch from the current vault contents in a temporary worktree.
  const staging = await mkdtemp(join(tmpdir(), "charter-share-"));
  const tmpTree = join(staging, "vault");
  await git(projectDir, "worktree", "add", "-q", "--orphan", "-b", VAULT_BRANCH, tmpTree);
  await cp(vaultDir, tmpTree, { recursive: true });
  await writeFile(join(tmpTree, ".gitattributes"), VAULT_GITATTRIBUTES);
  await git(tmpTree, "add", "-A");
  await git(tmpTree, "commit", "-q", "-m", "Charter: start shared vault");
  await git(projectDir, "worktree", "remove", tmpTree);
  await rm(staging, { recursive: true, force: true });

  // 2. Stop tracking the vault on the code branch and ignore it there.
  const notes: string[] = [];
  if (await tryGit(projectDir, "ls-files", "--error-unmatch", VAULT_DIR)) {
    await git(projectDir, "rm", "-r", "-q", "--cached", VAULT_DIR);
    notes.push(`Stopped tracking ${VAULT_DIR}/ on the code branch (staged, not committed).`);
  }
  const ignore = join(projectDir, ".gitignore");
  const ignored = existsSync(ignore) ? await readFile(ignore, "utf8") : "";
  if (!ignored.split("\n").some((l) => l.trim() === `${VAULT_DIR}/` || l.trim() === VAULT_DIR)) {
    await appendFile(ignore, `${ignored && !ignored.endsWith("\n") ? "\n" : ""}# Charter vault lives on the '${VAULT_BRANCH}' branch\n${VAULT_DIR}/\n`);
    await git(projectDir, "add", ".gitignore");
    notes.push(`Added ${VAULT_DIR}/ to .gitignore (staged, not committed).`);
  }

  // 3. Replace the plain folder with a worktree of the vault branch.
  await rm(vaultDir, { recursive: true, force: true });
  await git(projectDir, "worktree", "add", "-q", VAULT_DIR, VAULT_BRANCH);

  // 4. Publish it so teammates can join.
  let pushed = false;
  if (await tryGit(projectDir, "remote", "get-url", "origin")) {
    await git(vaultDir, "push", "-q", "-u", "origin", VAULT_BRANCH);
    pushed = true;
  } else {
    notes.push("No 'origin' remote: add one, then run `git -C .charter push -u origin charter`.");
  }
  return { pushed, notes };
}

/**
 * Set up a vault from a shared repo without the code: clones only the `charter`
 * branch into `<projectDir>/.charter`. For teammates such as a business analyst.
 */
export async function joinVault(remoteUrl: string, projectDir: string): Promise<string> {
  const vaultDir = join(projectDir, VAULT_DIR);
  if (existsSync(vaultDir)) throw new Error(`${vaultDir} already exists.`);
  await mkdir(projectDir, { recursive: true });
  await run("git", ["clone", "-q", "--single-branch", "--branch", VAULT_BRANCH, remoteUrl, vaultDir]);
  return vaultDir;
}
