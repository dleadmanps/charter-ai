#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initVault, waitForDecision } from "@charter/core";
import { createServer, resolveVaultDir } from "./server.js";

const USAGE = `Usage:
  charter init [dir] [--name <project name>]   Create a .charter vault
  charter mcp [--vault <dir>]                  Run the MCP server on stdio
  charter wait <CR-id> [--vault <dir>] [--timeout <seconds>]
                                               Block until a change request is approved or
                                               rejected, print the decision as JSON. Exits 0
                                               when decided, 2 on timeout.`;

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
      const decision = await waitForDecision(dir, id, timeout ? { timeoutMs: Number(timeout) * 1000 } : {});
      console.log(JSON.stringify(decision, null, 2));
      if (decision.status === "proposed") process.exitCode = 2;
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
