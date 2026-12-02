#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { removeVaultFromHistory, setVaultStorage, startPresence, setupProject, changeTable, loadSession, loadVault, sessionChanges, waitForDecision } from "@charter/core";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, resolveVaultDir, setCliPath } from "./server.js";

setCliPath(fileURLToPath(import.meta.url));

const USAGE = `Usage:
  charter init [dir] [--name <project name>] [--local | --push]
                                               Set up a project: git, the vault in .charter/,
                                               .mcp.json and CLAUDE.md. --local (the default)
                                               keeps the vault on this computer only
                                               (git-ignored); --push commits it with your code.
                                               Converts a vault still on its own 'charter'
                                               branch to an ordinary folder
  charter storage <local|push> [dir] [--remove-history]
                                               Change where the vault goes. local adds .charter/
                                               to .gitignore and stops tracking it (files stay);
                                               --remove-history also removes it from every
                                               commit (Charter never pushes)
  charter mcp [--vault <dir>]                  Run the MCP server on stdio
  charter wait <CR-id> [--vault <dir>] [--timeout <seconds>]
                                               Block until a change request is approved or
                                               rejected, print the decision as JSON. Exits 0
                                               when decided, 2 on timeout.
  charter watch <WS-id> [--vault <dir>]        Block until requirements change during a work
                                               session; print the change table as JSON`;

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
      if (args.includes("--local") && args.includes("--push")) throw new Error("Choose --local or --push, not both.");
      const storage = args.includes("--push") ? "repo" : args.includes("--local") ? "local" : undefined;
      const { steps } = await setupProject(dir, {
        name: flag(args, "--name") ?? basename(dir),
        cliPath: fileURLToPath(import.meta.url),
        ...(storage ? { storage } : {}),
      });
      console.log(steps.length ? `Set up Charter in ${dir}:` : `Charter is already set up in ${dir}.`);
      for (const step of steps) console.log(`- ${step}`);
      return;
    }
    case "storage": {
      // Push with the code or Keep local (REQ-042-3ly).
      const mode = args[0];
      if (mode !== "local" && mode !== "push") throw new Error(USAGE);
      const dir = resolve(args[1] && !args[1].startsWith("--") ? args[1] : ".");
      const steps = await setVaultStorage(dir, mode === "push" ? "repo" : "local");
      if (args.includes("--remove-history")) {
        if (mode !== "local") throw new Error("--remove-history only goes with local.");
        steps.push(...(await removeVaultFromHistory(dir)));
      }
      console.log(steps.length ? `Charter vault in ${dir}:` : "Nothing to change.");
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
      const decision = await waitForDecision(dir, id, timeout ? { timeoutMs: Number(timeout) * 1000 } : {});
      console.log(JSON.stringify(decision, null, 2));
      if (decision.status === "proposed") process.exitCode = 2;
      return;
    }
    case "watch": {
      const id = args[0];
      if (!id || id.startsWith("--")) throw new Error(USAGE);
      const dir = resolveVaultDir(flag(args, "--vault"));
      if (!dir) throw new Error("No Charter vault found.");
      for (;;) {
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
    default:
      console.error(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
