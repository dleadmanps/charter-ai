#!/usr/bin/env node
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  startPresence,
  isShared,
  publishVault,
  setupProject,
  changeTable,
  joinVault,
  loadSession,
  loadVault,
  sessionChanges,
  shareVault,
  syncVault,
  waitForDecision,
} from "@charter/core";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, pullEvery, resolveVaultDir, setCliPath } from "./server.js";

setCliPath(fileURLToPath(import.meta.url));

const USAGE = `Usage:
  charter init [dir] [--name <project name>]   Set up a project: git, the vault on its own
                                               'charter' branch, .mcp.json and CLAUDE.md
  charter mcp [--vault <dir>]                  Run the MCP server on stdio
  charter wait <CR-id> [--vault <dir>] [--timeout <seconds>]
                                               Block until a change request is approved or
                                               rejected, print the decision as JSON. Exits 0
                                               when decided, 2 on timeout.
  charter watch <WS-id> [--vault <dir>]        Block until requirements change during a work
                                               session; print the change table as JSON
  charter share [dir]                          Move the vault onto its own 'charter' branch
                                               (checked out at .charter/) and push it
  charter join <repo-url> [dir]                Get a shared vault without the code
  charter sync [--vault <dir>]                 Commit, pull and push the shared vault now`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(argv: string[]) {
  const [command, ...args] = argv;
  switch (command) {
    case "init": {
      const dir = resolve(args[0] && !args[0].startsWith("--") ? args[0] : ".");
      // Full setup (REQ-027-txx); the AI connection points at this CLI.
      const { steps } = await setupProject(dir, { name: flag(args, "--name") ?? basename(dir), cliPath: fileURLToPath(import.meta.url) });
      console.log(steps.length ? `Set up Charter in ${dir}:` : `Charter is already set up in ${dir}.`);
      for (const step of steps) console.log(`- ${step}`);
      return;
    }
    case "mcp": {
      const server = createServer(flag(args, "--vault"));
      await server.connect(new StdioServerTransport());
      // Let the app show this agent as connected while the server runs (REQ-032-ml5).
      const vaultDir = resolveVaultDir(flag(args, "--vault"));
      if (vaultDir) {
        const stop = await startPresence(vaultDir, () => server.server.getClientVersion()?.name ?? "AI agent").catch(() => undefined);
        // The agent closing stdin ends the server.
        process.stdin.once("end", () => {
          stop?.();
          process.exit(0);
        });
      }
      return;
    }
    case "wait": {
      const id = args[0];
      if (!id || id.startsWith("--")) throw new Error(USAGE);
      const dir = resolveVaultDir(flag(args, "--vault"));
      if (!dir) throw new Error("No Charter vault found. Run `charter init` or pass --vault.");
      const timeout = flag(args, "--timeout");
      const decision = await waitForDecision(dir, id, {
        ...(timeout ? { timeoutMs: Number(timeout) * 1000 } : {}),
        beforePoll: pullEvery(dir),
      });
      console.log(JSON.stringify(decision, null, 2));
      if (decision.status === "proposed") process.exitCode = 2;
      return;
    }
    case "watch": {
      const id = args[0];
      if (!id || id.startsWith("--")) throw new Error(USAGE);
      const dir = resolveVaultDir(flag(args, "--vault"));
      if (!dir) throw new Error("No Charter vault found.");
      const pull = pullEvery(dir);
      for (;;) {
        await pull?.();
        let session;
        try {
          session = await loadSession(dir, id);
        } catch {
          console.log(JSON.stringify({ session: id, ended: true }));
          return; // The work was finished (charter_link_work ends the session).
        }
        const changes = await sessionChanges(await loadVault(dir), session);
        if (changes.length) {
          console.log(
            JSON.stringify(
              {
                session: id,
                requirementChanges: changes,
                report: changeTable(changes),
                next:
                  "Requirements changed mid-task. Stop before your next step, show the user ONLY `report`, ask whether to " +
                  "continue or change direction, and record their answer with charter_acknowledge_changes.",
              },
              null,
              2,
            ),
          );
          return;
        }
        await delay(2000);
      }
    }
    case "share": {
      const project = resolve(args[0] && !args[0].startsWith("--") ? args[0] : ".");
      const vaultDir = join(project, ".charter");
      if (existsSync(vaultDir) && isShared(vaultDir)) {
        // Set up without a remote: publish now (REQ-027-txx).
        console.log(await publishVault(vaultDir));
        return;
      }
      const { pushed, notes } = await shareVault(project);
      console.log(`Vault is now on the 'charter' branch, checked out at ${project}/.charter${pushed ? " and pushed" : ""}.`);
      for (const note of notes) console.log(`- ${note}`);
      return;
    }
    case "join": {
      const url = args[0];
      if (!url) throw new Error(USAGE);
      const dir = await joinVault(url, resolve(args[1] ?? basename(url).replace(/\.git$/, "")));
      console.log(`Joined. Open ${resolve(dir, "..")} in the Charter app.`);
      return;
    }
    case "sync": {
      const dir = resolveVaultDir(flag(args, "--vault"));
      if (!dir) throw new Error("No Charter vault found.");
      const result = await syncVault(dir);
      console.log(JSON.stringify(result));
      return;
    }
    default:
      console.error(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
