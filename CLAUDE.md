# Charter

Charter is built under its own scope gate. The `charter` MCP server (see `.mcp.json`) reads `.charter/`.

- Charter does not infer. Before any change to behaviour or appearance (even small styling tweaks), call `charter_check_change` with the approved requirement that states it and the exact sentence quoted. If no requirement states it, it's a change request. If it is out of scope, call `charter_propose_change`, show the user only its `report` table, and wait for the decision with its `waitCommand`.
- Never edit `.charter/` by hand to widen scope. The user approves scope.
- Run `npm run build` first so `packages/mcp/dist` exists, and `npm test` before committing.
- TypeScript 7: Node types are listed explicitly in `tsconfig.base.json` (`"types": ["node"]`).
- In-scope work: call `charter_start_work` first, run its `watchCommand` in the background, and if requirements change mid-task, stop and show the user only the change table.
