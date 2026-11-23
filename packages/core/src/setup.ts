import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { withClaudeSection, withMcpEntry } from "./markdown.js";
import { VAULT_BRANCH, isShared, shareVault } from "./sync.js";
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
}

export interface SetupResult {
  steps: string[];
  /** .mcp.json has the Charter server. */
  aiConnected: boolean;
}

/**
 * Set up a project completely (REQ-027-txx): git repository, vault on its own
 * `charter` branch at `.charter/`, `.gitignore`, `.mcp.json`, `CLAUDE.md`, the
 * first commits, and a push when there's an `origin` remote. Every step is skipped
 * when it's already done.
 */
export async function setupProject(projectDir: string, opts: SetupOptions): Promise<SetupResult> {
  const dir = resolve(projectDir);
  await checkGitReady(dir);
  const steps: string[] = [];

  if ((await tryGit(dir, "rev-parse", "--show-toplevel")) === undefined) {
    await git(dir, "init", "-q", "-b", "main");
    steps.push("Created a git repository (branch main)");
  }

  const vaultDir = join(dir, VAULT_DIR);
  if (!existsSync(join(vaultDir, "charter.yaml"))) {
    await initVault(dir, opts.name);
    steps.push("Created the Charter vault");
  }
  if (!isShared(vaultDir)) {
    const { pushed } = await shareVault(dir);
    steps.push(`Put the vault on its own branch '${VAULT_BRANCH}', ignored by the code branches`);
    steps.push(
      pushed
        ? `Pushed '${VAULT_BRANCH}' to origin, so teammates can join`
        : `No remote yet: '${VAULT_BRANCH}' stays local until you add one and share it (Share in the app, or \`charter share\`)`,
    );
  }

  if (opts.cliPath) steps.push(...(await connectAi(dir, opts.cliPath)));

  if ((await tryGit(dir, "rev-parse", "--verify", "--quiet", "HEAD")) === undefined) {
    const files = [".gitignore", ".mcp.json", "CLAUDE.md"].filter((f) => existsSync(join(dir, f)));
    await git(dir, "add", "--", ...files);
    await git(dir, "commit", "-q", "-m", "Set up Charter");
    steps.push(`First commit on the code branch (${files.join(", ")})`);
  }

  const mcpPath = join(dir, ".mcp.json");
  const aiConnected = existsSync(mcpPath) && withMcpEntry(await readFile(mcpPath, "utf8"), "x") === undefined;
  return { steps, aiConnected };
}

/** Push a shared vault that has no upstream yet, once the repo has an `origin` remote. */
export async function publishVault(vaultDir: string): Promise<string> {
  if (!isShared(vaultDir)) throw new Error("This vault isn't on its own branch yet.");
  if (await tryGit(vaultDir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")) {
    return "Already published: teammates can join with this repo's URL.";
  }
  if (!(await tryGit(vaultDir, "remote", "get-url", "origin"))) {
    throw new Error("Add a remote first, for example: git remote add origin <url>");
  }
  await git(vaultDir, "push", "-q", "-u", "origin", VAULT_BRANCH);
  return `Pushed '${VAULT_BRANCH}' to origin. Teammates can join with this repo's URL.`;
}
