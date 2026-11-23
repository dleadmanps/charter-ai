#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { initVault } from "@charter/core";
import { createServer } from "./server.js";

const USAGE = `Usage:
  charter init [dir] [--name <project name>]   Create a .charter vault
  charter mcp [--vault <dir>]                  Run the MCP server on stdio`;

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
    default:
      console.error(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
