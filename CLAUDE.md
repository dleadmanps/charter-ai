# Charter

Charter is built under its own scope gate. The `charter` MCP server (see `.mcp.json`) reads `.charter/`.

- Before any change to behaviour or appearance (even small styling tweaks), call `charter_check_change`. Only bug fixes, refactors and tests for existing scope skip it. If it is out of scope, call `charter_propose_change`, show the user only its `report` table, and wait for the decision with its `waitCommand`.
- Never edit `.charter/` by hand to widen scope. The user approves scope.
- Run `npm run build` first so `packages/mcp/dist` exists, and `npm test` before committing.
- TypeScript 7: Node types are listed explicitly in `tsconfig.base.json` (`"types": ["node"]`).
