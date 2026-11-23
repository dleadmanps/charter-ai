#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initVault, joinVault, shareVault, syncVault, waitForDecision } from "@charter/core";
import { createServer, pullEvery, resolveVaultDir } from "./server.js";

const USAGE = `Usage:
  charter init [dir] [--name <project name>]   Create a .charter vault
  charter mcp [--vault <dir>]                  Run the MCP server on stdio
  charter wait <CR-id> [--vault <dir>] [--timeout <seconds>]
                                               Block until a change request is approved or
                                               rejected, print the decision as JSON. Exits 0
                                               when decided, 2 on timeout.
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
      const created = await initVault(dir, flag(args, "--name") ?? basename(dir));
      console.log(`Created Charter vault at ${created}`);
      return;
    }
    case "mcp": {
      const server = createServer(flag(args, "--vault"));
      await server.connect(new StdioServerTransport());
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
    case "share": {
      const project = resolve(args[0] && !args[0].startsWith("--") ? args[0] : ".");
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
