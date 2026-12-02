import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { withClaudeSection, withMcpEntry } from "./markdown.js";
import { convertWorktreeVault, setVaultStorage } from "./git.js";
import type { VaultStorage } from "./types.js";
import { VAULT_DIR, initVault } from "./vault.js";

const run = promisify(execFile);

async function tryGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", args, { windowsHide: true, cwd });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { windowsHide: true, cwd });
  return stdout.trim();
}

export const GIT_IDENTITY_HELP =
  'Git needs your name and email before Charter can set up the project. Run:\n  git config --global user.name "Your Name"\n  git config --global user.email "you@example.com"';

/**
 * Stops before anything is created if git is missing or has no name and email,
 * so a project is never left half set up (REQ-027-txx).
 */
export async function checkGitReady(projectDir: string): Promise<void> {
  const cwd = existsSync(projectDir) ? projectDir : process.cwd();
  if ((await tryGit(cwd, "--version")) === undefined) {
    throw new Error("Git is not installed. Install it (on Windows: Git for Windows), then try again.");
  }
  if (!(await tryGit(cwd, "config", "user.name")) || !(await tryGit(cwd, "config", "user.email"))) {
    throw new Error(GIT_IDENTITY_HELP);
  }
}

/** Write .mcp.json and CLAUDE.md so AI assistants started in the project use Charter. Returns what changed. */
export async function connectAi(projectDir: string, cliPath: string): Promise<string[]> {
  const steps: string[] = [];
  const mcpPath = join(projectDir, ".mcp.json");
  const mcp = withMcpEntry(existsSync(mcpPath) ? await readFile(mcpPath, "utf8") : undefined, cliPath);
  if (mcp) {
    await writeFile(mcpPath, mcp);
    steps.push("Added the Charter MCP server to .mcp.json");
  }
  const claudePath = join(projectDir, "CLAUDE.md");
  const claude = withClaudeSection(existsSync(claudePath) ? await readFile(claudePath, "utf8") : undefined);
  if (claude) {
    await writeFile(claudePath, claude);
    steps.push("Added Charter's rules to CLAUDE.md");
  }
  return steps;
}

export interface SetupOptions {
  name: string;
  /** Absolute path to Charter's `cli.js`. Without it the AI connection is left for later. */
  cliPath?: string;
  /**
   * Where the vault goes (REQ-042-3ly). A new vault defaults to `local`. For an
   * existing vault it's only changed when given.
   */
  storage?: VaultStorage;
}

export interface SetupResult {
  steps: string[];
  /** .mcp.json has the Charter server. */
  aiConnected: boolean;
}

/**
 * Set up a project completely (REQ-027-txx as amended by REQ-034-bpn and
 * REQ-042-3ly): git repository, vault at `.charter/` (kept local by default, or
 * committed with the code), `.mcp.json`, `CLAUDE.md`, and the first commit when
 * the code branch has none. Never pushes and needs no remote. A vault still on its own `charter` worktree is converted.
 * Every step is skipped when it's already done.
 */
export async function setupProject(projectDir: string, opts: SetupOptions): Promise<SetupResult> {
  const dir = resolve(projectDir);
  await checkGitReady(dir);
  const steps: string[] = [];

  if ((await tryGit(dir, "rev-parse", "--show-toplevel")) === undefined) {
    await git(dir, "init", "-q", "-b", "main");
    steps.push("Created a git repository (branch main)");
  }

  steps.push(...(await convertWorktreeVault(dir)));
  const vaultDir = join(dir, VAULT_DIR);
  if (!existsSync(join(vaultDir, "charter.yaml"))) {
    await initVault(dir, opts.name);
    steps.push("Created the Charter vault");
    steps.push(...(await setVaultStorage(dir, opts.storage ?? "local")).filter((s) => !s.startsWith("Set the vault")));
    steps.push(opts.storage === "repo" ? "The vault is pushed with the code" : "The vault is kept on this computer only");
  } else if (opts.storage) {
    steps.push(...(await setVaultStorage(dir, opts.storage)));
  }

  if (opts.cliPath) steps.push(...(await connectAi(dir, opts.cliPath)));

  if ((await tryGit(dir, "rev-parse", "--verify", "--quiet", "HEAD")) === undefined) {
    const local = (await tryGit(dir, "check-ignore", "-q", VAULT_DIR)) !== undefined;
    const files = [...(local ? [] : [VAULT_DIR]), ".gitignore", ".mcp.json", "CLAUDE.md"].filter((f) => existsSync(join(dir, f)));
    await git(dir, "add", "--", ...files);
    await git(dir, "commit", "-q", "-m", "Set up Charter");
    steps.push(`First commit on the code branch (${files.join(", ")})`);
  }

  const mcpPath = join(dir, ".mcp.json");
  const aiConnected = existsSync(mcpPath) && withMcpEntry(await readFile(mcpPath, "utf8"), "x") === undefined;
  return { steps, aiConnected };
}
