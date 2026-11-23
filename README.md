# Charter

**A local-first PRD/BRD vault with an MCP layer that keeps AI-built software inside its approved scope.**

When you build software with an AI assistant, scope grows one prompt at a time. Charter keeps the agreed scope next to your code and puts it in the assistant's path. The assistant checks each new feature against the approved requirements before building it. Anything outside them becomes a change request that you approve or reject.

## How it works

```
 you ──▶ Charter app ──▶ .charter/ (markdown vault) ◀── Charter MCP server ◀── AI assistant
         write PRD/BRD     source of truth, in git       read scope, check changes,
         approve changes                                 propose changes, link work
```

- **Vault (`.charter/`)**: plain markdown with YAML frontmatter, like an Obsidian vault. It is readable without Charter and versioned with your code.
- **MCP server**: the layer the assistant goes through. It can read and propose changes, but only you can approve scope.
- **Desktop app**: a Tauri + React + CodeMirror editor for the vault: open a project, edit documents, approve or reject change requests.

No API key is needed. The assistant connected over MCP does the reasoning, and Charter supplies the scope and records the decisions.

### Vault layout

```
.charter/
├── charter.yaml        # project name, format version
├── prd.md              # product requirements
├── brd.md              # business requirements
├── requirements/       # REQ-001-*.md, status: draft | approved | done | dropped
├── exclusions/         # OOS-001-*.md, things explicitly out of scope
├── changes/            # CR-001-*.md, status: proposed | approved | rejected
└── trace.jsonl         # work ↔ requirement links (append-only)
```

Only `approved` and `done` requirements count as in scope.

### MCP tools

| Tool | Purpose |
|---|---|
| `charter_get_scope` | Approved requirements, exclusions, open change requests and the PRD |
| `charter_get_requirement` | Full text of one REQ, OOS or CR |
| `charter_check_change` | Checks a one-line change description against scope: `matches_requirement`, `conflicts_with_exclusion` or `no_match` |
| `charter_propose_change` | Records an out-of-scope request as a `proposed` change request, and returns a `waitCommand` |
| `charter_wait_for_decision` | Blocks until you approve or reject a change request in the app (with a timeout) |
| `charter_link_work` | Links finished work to the requirement ids it serves |

### Approving resumes the agent

When the assistant proposes a change, it doesn't just stop. It waits for your decision:

1. The assistant calls `charter_propose_change` and tells you a change request is waiting.
2. It waits. Claude Code runs the returned `charter wait CR-xxx` command as a background task and ends its turn. Other clients call `charter_wait_for_decision`.
3. You click **Approve and add to scope** (or **Reject**) in the app.
4. The wait finishes, and the assistant wakes up and builds the change under the new requirement, or drops it if you rejected it.

This needs the assistant's session to still be open. A closed session is not restarted.

## Development

Requirements: Node 22+. The desktop shell also needs Rust (`rustup`) and the Tauri system dependencies.

```bash
npm install
npm test          # builds core + mcp, runs core tests
npm run desktop   # frontend dev server on :1420
npm run tauri -w @charter/desktop dev   # native window (needs Rust)
```

### Use Charter in another project

```bash
node /path/to/charter-ai/packages/mcp/dist/cli.js init ~/Projects/my-app --name "My App"
claude mcp add charter -- node /path/to/charter-ai/packages/mcp/dist/cli.js mcp --vault ~/Projects/my-app
```

This repo uses Charter on itself: see [`.charter/`](.charter) and [`.mcp.json`](.mcp.json).

## Layout

```
packages/core   vault parsing, scope checks, change requests, trace
packages/mcp    MCP server + `charter` CLI
apps/desktop    Tauri + React desktop app
```
