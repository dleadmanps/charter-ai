// Bundles Charter's MCP server and CLI into one file the desktop app carries (REQ-028-vtg).
// CommonJS, so plain `node charter-mcp.js` runs it on any Node 22+ without a package.json.
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [join(here, "../../../packages/mcp/src/cli.ts")],
  outfile: join(here, "../src-tauri/resources/charter-mcp.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  minify: true,
  legalComments: "none",
  // import.meta.url has no CommonJS equivalent: point it at this file.
  define: { "import.meta.url": "__charterUrl" },
  banner: { js: 'var __charterUrl = require("node:url").pathToFileURL(__filename).href;' },
  logLevel: "warning",
});
