import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkChange, findVault, inScope, linkWork, loadVault, proposeChange, type Vault } from "@charter/core";

const INSTRUCTIONS = `Charter holds this project's approved PRD/BRD scope. It is the gate for what gets built.
Before implementing any new feature or behaviour, call charter_check_change with a one-line description.
- matches_requirement: build it, staying inside what the requirement says; afterwards call charter_link_work.
- conflicts_with_exclusion or no_match: do not build it. Tell the user it is outside the approved scope and
  call charter_propose_change so they can approve it in Charter. Bug fixes, refactors and tests for existing
  scope do not need a change request.
Never edit files in .charter/ directly; the user approves scope in the Charter app.`;

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function failure(message: string) {
  return { ...text(message), isError: true };
}

/** Resolve the vault: explicit path, then CHARTER_VAULT, then walk up from cwd. */
export function resolveVaultDir(explicit?: string): string | undefined {
  return findVault(explicit ?? process.env.CHARTER_VAULT ?? process.cwd());
}

export function createServer(vaultPath?: string): McpServer {
  const server = new McpServer({ name: "charter", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  // Reload on every call: the user edits the vault in the app while the assistant works.
  async function withVault<T>(fn: (vault: Vault) => Promise<T>) {
    const dir = resolveVaultDir(vaultPath);
    if (!dir) {
      return failure(
        "No Charter vault found. Ask the user to run `charter init` in the project root, or set CHARTER_VAULT.",
      );
    }
    try {
      return text(await fn(await loadVault(dir)));
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
  }

  server.registerTool(
    "charter_get_scope",
    {
      title: "Get approved scope",
      description:
        "Return the project's approved requirements, explicit exclusions, open change requests and PRD. Call at the start of a task.",
      inputSchema: {},
    },
    () =>
      withVault(async (vault) => ({
        project: vault.config.name,
        requirements: inScope(vault).map((r) => ({
          id: r.data.id,
          title: r.data.title,
          status: r.data.status,
          priority: r.data.priority,
        })),
        exclusions: vault.exclusions.map((e) => ({ id: e.data.id, title: e.data.title })),
        openChangeRequests: vault.changes
          .filter((c) => c.data.status === "proposed")
          .map((c) => ({ id: c.data.id, title: c.data.title })),
        prd: vault.prd?.body.trim(),
      })),
  );

  server.registerTool(
    "charter_get_requirement",
    {
      title: "Get requirement",
      description: "Return the full text of one requirement, exclusion or change request by id (e.g. REQ-001, OOS-002, CR-003).",
      inputSchema: { id: z.string().describe("Requirement, exclusion or change request id") },
    },
    ({ id }) =>
      withVault(async (vault) => {
        const doc = [...vault.requirements, ...vault.exclusions, ...vault.changes].find((d) => d.data.id === id);
        if (!doc) throw new Error(`No item with id ${id}`);
        return { ...doc.data, body: doc.body.trim() };
      }),
  );

  server.registerTool(
    "charter_check_change",
    {
      title: "Check a change against scope",
      description:
        "Before building a feature or behaviour, describe it in one line. Returns related approved requirements, " +
        "conflicting exclusions and guidance on whether to proceed or propose a change request.",
      inputSchema: { description: z.string().min(3).describe("What you are about to build, in one sentence") },
    },
    ({ description }) => withVault(async (vault) => checkChange(vault, description)),
  );

  server.registerTool(
    "charter_propose_change",
    {
      title: "Propose a scope change",
      description:
        "Record a change request for work that is outside the approved scope. The user approves or rejects it in Charter; do not build it until approved.",
      inputSchema: {
        title: z.string().min(3).describe("Short name of the proposed change"),
        rationale: z.string().min(3).describe("What would change and why the user wants it"),
        affects: z.array(z.string()).optional().describe("Related requirement or exclusion ids"),
      },
    },
    ({ title, rationale, affects }) =>
      withVault(async (vault) => {
        const cr = await proposeChange(vault, { title, rationale, affects, requestedBy: "assistant" });
        return { ...cr, next: "Tell the user this change request is waiting for approval in Charter." };
      }),
  );

  server.registerTool(
    "charter_link_work",
    {
      title: "Link work to requirements",
      description: "After finishing in-scope work, record which requirement ids it serves, for traceability.",
      inputSchema: {
        requirements: z.array(z.string()).min(1).describe("Requirement ids the work implements"),
        summary: z.string().min(3).describe("What was done"),
        files: z.array(z.string()).optional().describe("Files changed"),
        commit: z.string().optional().describe("Commit hash, if committed"),
      },
    },
    (input) => withVault(async (vault) => linkWork(vault, input)),
  );

  return server;
}
