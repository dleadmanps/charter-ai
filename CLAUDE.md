# Charter

Charter is built under its own scope gate. The `charter` MCP server (see `.mcp.json`) reads `.charter/`.

- Before adding a feature, call `charter_check_change`. If it is out of scope, call `charter_propose_change` and stop. Don't build it.
- Never edit `.charter/` by hand to widen scope. The user approves scope.
- Run `npm run build` first so `packages/mcp/dist` exists, and `npm test` before committing.
- TypeScript 7: Node types are listed explicitly in `tsconfig.base.json` (`"types": ["node"]`).
