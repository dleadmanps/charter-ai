# Charter: contributor guide for AI agents

Charter keeps a project's approved scope (PRD, BRD, requirements) in a markdown vault at `.charter/`, and gives AI coding agents an MCP server that checks every change against it. This file is for working on Charter's own code.

## Layout

- `packages/core`: the vault library (TypeScript). Reading and writing the vault, the scope check, change requests, sessions, setup, git helpers, intake, Free Build.
- `packages/mcp`: the MCP server (`server.ts`) and the `charter` CLI (`cli.ts`: `init`, `storage`, `mcp`, `wait`, `watch`).
- `apps/desktop`: the Tauri + React + CodeMirror desktop app. `src/` is the UI. `src-tauri/src/` is the Rust side.
- `scripts/package.mjs`: builds the installers (`npm run package`).

## Commands

- `npm install`, then `npm run build` (core and mcp). The desktop app and the MCP tests need `packages/*/dist`.
- `npm test` builds, then runs the core and MCP tests (`node --test`).
- Desktop: `npm run build -w @charter/desktop`, then `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.
- CI runs all of this on Linux and Windows. Keep both working (paths, quoting, no console windows from `git` on Windows).

## Conventions

- **Rust mirrors core.** `apps/desktop/src-tauri/src/git.rs` and `setup.rs` mirror `packages/core/src/git.ts` and `setup.ts`. Change both and test both.
- **The MCP server is bundled.** `apps/desktop/scripts/bundle-mcp.mjs` builds it into `src-tauri/resources/charter-mcp.js` (git-ignored). Rebuild it after changing `packages/mcp`.
- **TypeScript 7.** Node types are listed explicitly in `tsconfig.base.json` (`"types": ["node"]`).
- **No AI inside Charter.** The connected agent does the reasoning; Charter stores scope and decisions. Don't add an LLM client or API key.
- **Charter never pushes.** It may stage files, but it never commits, pulls or pushes a user's vault (the history removal for a Keep local vault is local only).
- **Vault format.** Markdown files with YAML frontmatter. `charter.yaml` holds the settings; `.charter/.sessions/` is local and git-ignored. Code comments cite requirement ids (`REQ-…`, `CR-…`) from the maintainer's own vault, which isn't in this repo. Treat them as labels.
- Tests that use git set their own identity (see `withGlobalGit` in `core.test.ts`), so they don't depend on the machine's git config.

## Contributing

See `CONTRIBUTING.md`, including the contributor agreement. Keep pull requests focused, and run `npm test` (and the Rust tests for desktop changes) first.
