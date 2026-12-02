import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  addIntake,
  classifyIntake,
  openBugs,
  resolveBug,
  waitingIntake,
  acknowledgeChanges,
  answerQuestion,
  changeTable,
  endWork,
  loadSession,
  sessionChanges,
  startWork,
  checkChange,
  recordFreeBuild,
  conflictTable,
  identity,
  findVault,
  inScope,
  linkWork,
  loadVault,
  proposeChange,
  waitForDecision,
  type Vault,
} from "@charter/core";

let CLI_PATH = fileURLToPath(new URL("./cli.js", import.meta.url));

/** The file that runs the CLI, for commands given to agents. Set by the CLI itself, so a bundled copy points at itself (REQ-028-vtg). */
export function setCliPath(path: string) {
  CLI_PATH = path;
}

/**
 * Quote a path for the shell the agent runs commands in (REQ-026-5j2): PowerShell on
 * Windows ('' escapes a quote), POSIX shells elsewhere ('\'' does). Single quotes keep
 * spaces and backslashes literal in both.
 */
export function quote(s: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `'${s.replace(/'/g, "''")}'` : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Shell command that exits when requirements change during a work session (for background tasks). */
export function watchCommand(vaultDir: string, sessionId: string): string {
  return `node ${quote(CLI_PATH)} watch ${sessionId} --vault ${quote(dirname(vaultDir))}`;
}

const SOFT_STOP =
  "Requirements changed during this task. Stop before your next step. Show the user ONLY `report`, then ask one " +
  "question: continue as planned, or change direction to match? Do not decide for them. Record their answer with " +
  "charter_acknowledge_changes, then restart the watcher with the waitCommand it returns.";

/** Shell command that blocks until a change request is decided (for background tasks). */
export function waitCommand(vaultDir: string, id: string): string {
  return `node ${quote(CLI_PATH)} wait ${id} --vault ${quote(dirname(vaultDir))}`;
}

const INSTRUCTIONS = `Charter holds this project's approved PRD/BRD scope. Charter does not infer: a change is in scope
only when an approved requirement explicitly states it. Anything else is a change or addition.
1. Before ANY change to behaviour or appearance, however small, call charter_check_change with a one-line
   description, the id of the approved requirement that states it, and the exact sentence from that
   requirement (quote). Charter verifies the quote word for word. Never stretch a requirement to fit.
   No requirement states it? Call with just the description. \`candidates\` only help you find one to cite.
2. in_scope: call charter_start_work with the requirement id(s), run its \`watchCommand\` in the background, build
   only what the quoted text states, then call charter_link_work (this ends the session). Nothing beyond the quote.
   If the watcher wakes you, or any Charter result has \`requirementChanges\`, requirements changed mid-task:
   stop, show the user ONLY its \`report\` table, and ask whether to continue or change direction. Never decide
   for them. Record the answer with charter_acknowledge_changes and restart the watcher.
3. Anything else (not_covered, conflicts_with_exclusion): one change request per feature. If the request holds
   several features, call charter_check_change and charter_propose_change once for each, so each can be approved
   or rejected on its own; list the others a feature depends on in \`affects\`. Call charter_propose_change with the conflict and its
   parent topic, most specific first: an existing sub-topic that fits, else an existing topic, else a new
   sub-topic under an existing topic (new_topic_parent), else a new topic. Give a short \`summary\`, the included
   \`features\`, and \`questions\` for any ambiguities the user should clear up. Then
   show the user ONLY its \`report\` field, verbatim. No other explanation. Merge several into one table.
   A bug fix needs no change request only when it restores behaviour an approved requirement states: cite it.
4. Wait for the decision: run every \`waitCommand\` as a background command if your client wakes you when it exits
   (Claude Code does), then end your turn; otherwise call charter_wait_for_decision until it is decided. Build each
   approved feature as its decision arrives.
5. On "approved", build it within the new requirement and call charter_link_work. On "rejected", drop it.
6. On "needs_info", the reviewer asked a question. Show the user only the question and ask them to answer it;
   never answer it yourself. Then call charter_answer_question with their answer plus a revised title and
   rationale that work the answer in, and wait again with the returned waitCommand.
Free Build: when charter_check_change answers \`free_build\`, the user has turned Free Build on: build the change
without a change request or charter_start_work, passing the same \`feature\` name for every change of one feature.
When done, call charter_link_work with requirements [], that \`feature\`, a summary and the files. Exclusions still
apply. When the user turns Free Build off, Charter turns the recorded changes into change requests.
When the user says they are working on an area (for example "the UI"), call charter_start_work right away with the
matching topics from charter_get_scope, before any specific task, and run its watchCommand in the background.
Intake (emails from clients): Charter has no email connection of its own. When the user asks to put an email (or
emails) through Charter, find it with your own email tools, call charter_add_intake once per email, then classify
each with charter_classify_intake, unless the user only asked to add it. When asked to classify intake, call
charter_list_intake, then charter_classify_intake once per item. An email asking for several features becomes one
change request per feature: give the first as title/details and the rest in more_requests. No inference: it's a bug only if the email reports something not working as an approved requirement
states (cite it and quote the sentence); anything asking to change or add what no requirement states is a
change_request; anything else (thanks, scheduling) is no_action. Never change code while classifying.
Bugs: charter_list_bugs gives the open bugs to fix; fixing one is in scope because it restores the cited requirement.
After fixing, call charter_resolve_bug.
Never edit .charter/ directly; the user approves scope in the Charter app.`;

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
  const server = new McpServer({ name: "charter", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  // Reload on every call: the user edits the vault in the app while the assistant works.
  // The work session this assistant (one MCP server per assistant session) is in, if any (REQ-021-9d3).
  let activeSession: string | undefined;

  async function pendingChanges(vault: Vault) {
    if (!activeSession) return undefined;
    try {
      const changes = await sessionChanges(vault, await loadSession(vault.dir, activeSession));
      return changes.length ? { report: changeTable(changes), next: SOFT_STOP } : undefined;
    } catch {
      return undefined;
    }
  }

  async function withVault<T>(fn: (vault: Vault) => Promise<T>) {
    const dir = resolveVaultDir(vaultPath);
    if (!dir) {
      return failure(
        "No Charter vault found. Ask the user to run `charter init` in the project root, or set CHARTER_VAULT.",
      );
    }
    try {
      const result = await fn(await loadVault(dir));
      // Backstop for the watcher: every result during a work session carries pending requirement changes.
      const changes = result && typeof result === "object" && !Array.isArray(result) ? await pendingChanges(await loadVault(dir)) : undefined;
      return text(changes ? { ...result, requirementChanges: changes } : result);
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err));
    }
  }

  server.registerTool(
    "charter_get_scope",
    {
      title: "Get approved scope",
      description:
        "Return the project's approved requirements grouped by topic, the topic list, explicit exclusions, open change " +
        "requests and PRD. Call at the start of a task.",
      inputSchema: {},
    },
    () =>
      withVault(async (vault) => {
        const summary = (r: (typeof vault.requirements)[number]) => ({
          id: r.data.id,
          title: r.data.title,
          status: r.data.status,
          priority: r.data.priority,
        });
        const approved = inScope(vault);
        const known = new Set(vault.topics.map((t) => t.data.id));
        return {
        project: vault.config.name,
        // Top-level topics, each with its sub-topics nested (one level deep).
        topics: vault.topics
          .filter((t) => !t.data.parent)
          .map((t) => ({
            id: t.data.id,
            title: t.data.title,
            description: t.body.trim(),
            requirements: approved.filter((r) => r.data.topic === t.data.id).map(summary),
            subtopics: vault.topics
              .filter((s) => s.data.parent === t.data.id)
              .map((s) => ({
                id: s.data.id,
                title: s.data.title,
                description: s.body.trim(),
                requirements: approved.filter((r) => r.data.topic === s.data.id).map(summary),
              })),
          })),
        unfiledRequirements: approved.filter((r) => !r.data.topic || !known.has(r.data.topic)).map(summary),
        exclusions: vault.exclusions.map((e) => ({ id: e.data.id, title: e.data.title })),
        openChangeRequests: vault.changes
          .filter((c) => c.data.status === "proposed" || c.data.status === "needs_info")
          .map((c) => ({ id: c.data.id, title: c.data.title, status: c.data.status })),
        prd: vault.prd?.body.trim(),
        };
      }),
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
        "Before any change, check it against scope. In scope only if you cite an approved requirement and quote the " +
        "exact sentence that states the change; Charter verifies the quote. Otherwise returns the conflict table to " +
        "show the user, and you file a change request.",
      inputSchema: {
        description: z.string().min(3).describe("What you are about to change, in one sentence"),
        requirement: z.string().optional().describe("Id of the approved requirement that explicitly states this change"),
        quote: z
          .string()
          .optional()
          .describe("The exact sentence from that requirement stating the change, copied word for word"),
        feature: z
          .string()
          .optional()
          .describe("Free Build: the feature this change belongs to; changes of one feature become one catch-up change request"),
        topic: z.string().optional().describe("Free Build: an existing topic id for the catch-up change request"),
      },
    },
    (input) =>
      withVault(async (vault) => {
        const result = checkChange(vault, input);
        if (result.signal === "free_build") {
          await recordFreeBuild(vault, {
            kind: "change",
            description: input.description,
            ...(input.feature?.trim() ? { feature: input.feature.trim() } : {}),
            ...(input.topic && vault.topics.some((t) => t.data.id === input.topic) ? { topic: input.topic } : {}),
          });
        }
        return result;
      }),
  );

  server.registerTool(
    "charter_propose_change",
    {
      title: "Propose a scope change",
      description:
        "Record a change request for work that is outside the approved scope. The user approves or rejects it in Charter; " +
        "do not build it until approved. Give the parent topic: an existing topic id from charter_get_scope, or, only " +
        "when none fits, new_topic_title and new_topic_description.",
      inputSchema: {
        title: z.string().min(3).describe("Short name of the proposed change"),
        rationale: z.string().min(3).describe("What would change and why the user wants it"),
        affects: z.array(z.string()).optional().describe("Related requirement or exclusion ids"),
        request: z.string().optional().describe("The user's request in a few words (defaults to the title)"),
        conflict: z
          .string()
          .optional()
          .describe('Why it is out of scope, e.g. the `conflict` from charter_check_change ("OOS-001: Cloud sync")'),
        topic: z.string().optional().describe("Existing parent topic id (TOP-xxx) this change belongs under"),
        new_topic_title: z.string().optional().describe("Only when no existing topic fits: title of a new parent topic"),
        new_topic_description: z.string().optional().describe("One line describing the new topic"),
        new_topic_parent: z
          .string()
          .optional()
          .describe("To make the new topic a sub-topic: the existing top-level topic id it goes under"),
        summary: z.string().optional().describe("A short, general description of the request, one to three sentences"),
        features: z
          .array(z.object({ title: z.string().min(1), detail: z.string().optional() }))
          .optional()
          .describe("The included features or categories of the request, each a short title and detail"),
        questions: z
          .array(z.string().min(3))
          .optional()
          .describe("Clarifying questions about ambiguities in the request, each a single question, for the user to answer in the app"),
      },
    },
    ({ title, rationale, affects, request, conflict, topic, new_topic_title, new_topic_description, new_topic_parent, summary, features, questions }) =>
      withVault(async (vault) => {
        const cr = await proposeChange(vault, {
          title,
          rationale,
          affects,
          topic,
          newTopic: new_topic_title
            ? {
                title: new_topic_title,
                description: new_topic_description?.trim() || new_topic_title,
                ...(new_topic_parent ? { parent: new_topic_parent } : {}),
              }
            : undefined,
          requestedBy: `${await identity(vault.dir)}'s assistant`,
          summary,
          features,
          questions,
        });
        const table = conflictTable([{ request: request ?? title, conflict: conflict ?? "Not covered by an approved requirement" }]);
        return {
          id: cr.id,
          report: `${table}\n\n${cr.id} is waiting for approval in Charter.`,
          waitCommand: waitCommand(vault.dir, cr.id),
        };
      }),
  );

  server.registerTool(
    "charter_wait_for_decision",
    {
      title: "Wait for a change request decision",
      description:
        "Block until the user approves or rejects a change request in the Charter app, or until the timeout passes. " +
        "Returns the status and what to do next; call again if it is still \"proposed\".",
      inputSchema: {
        id: z.string().describe("Change request id, e.g. CR-002"),
        timeout_seconds: z.number().int().min(1).max(3600).default(300).describe("How long to wait before returning"),
      },
    },
    ({ id, timeout_seconds }, extra) =>
      withVault(async (vault) => {
        const progressToken = extra._meta?.progressToken;
        return waitForDecision(vault.dir, id, {
          timeoutMs: timeout_seconds * 1000,
          signal: extra.signal,
          // Progress notifications keep clients that reset their timeout on progress from giving up.
          onPoll: (elapsed) => {
            if (progressToken === undefined || elapsed % 10_000 >= 1000) return;
            void extra.sendNotification({
              method: "notifications/progress",
              params: { progressToken, progress: Math.floor(elapsed / 1000), total: timeout_seconds, message: `Waiting for ${id}` },
            });
          },
        });
      }),
  );

  server.registerTool(
    "charter_answer_question",
    {
      title: "Answer a reviewer's question",
      description:
        "When a change request is needs_info, submit the USER's answer to the reviewer's question (never your own) " +
        "and revise the request with it. The request goes back to the reviewer as proposed.",
      inputSchema: {
        id: z.string().describe("Change request id"),
        answer: z.string().min(1).describe("The user's answer, in their words"),
        rationale: z.string().min(3).describe("Revised description of the change, rewritten to include the answer"),
        title: z.string().optional().describe("Revised title, if the answer changes it"),
      },
    },
    ({ id, answer, rationale, title }) =>
      withVault(async (vault) => {
        const who = await identity(vault.dir);
        const cr = await answerQuestion(vault, id, { answer, rationale, title, answeredBy: who });
        return {
          id: cr.id,
          revision: cr.revision,
          report: `${cr.id} revised (revision ${cr.revision}) and back with the reviewer.`,
          waitCommand: waitCommand(vault.dir, cr.id),
        };
      }),
  );

  server.registerTool(
    "charter_add_intake",
    {
      title: "Add an email to Intake",
      description:
        "Load one email, found with your own email tools, into Charter's Intake as a waiting item (REQ-035). Use it when the " +
        "user asks to put an email through Charter, then classify it with charter_classify_intake unless they only asked to add it. " +
        "The same email is never added twice (by Message-ID, else sender + date + subject).",
      inputSchema: {
        from: z.string().min(3).describe("Sender's email address"),
        date: z.string().min(1).describe("When it was sent, ideally ISO 8601 or the email's Date header"),
        subject: z.string().describe("Subject line"),
        body: z.string().describe("Plain-text body of the email"),
        message_id: z.string().optional().describe("The email's Message-ID header, if you have it"),
      },
    },
    ({ from, date, subject, body, message_id }) =>
      withVault(async (vault) => {
        const result = await addIntake(vault, { from, date, subject, body, ...(message_id ? { messageId: message_id } : {}) });
        return {
          ...result,
          next: result.added
            ? `Added ${result.id}. Classify it with charter_classify_intake, unless the user only asked to add it.`
            : `${result.id} was already in Intake (${result.status}); not added again.`,
        };
      }),
  );

  server.registerTool(
    "charter_list_intake",
    {
      title: "List waiting intake emails",
      description: "Intake emails waiting to be classified (REQ-029-f0w), with their text.",
      inputSchema: {},
    },
    () =>
      withVault(async (vault) => ({
        waiting: waitingIntake(vault).map((i) => ({ id: i.data.id, from: i.data.from, date: i.data.date, subject: i.data.title, text: i.body.trim() })),
        topics: vault.topics.map((t) => ({ id: t.data.id, title: t.data.title, ...(t.data.parent ? { parent: t.data.parent } : {}) })),
        next: "For each item call charter_classify_intake. Check approved requirements with charter_get_scope / charter_get_requirement first.",
      })),
  );

  server.registerTool(
    "charter_classify_intake",
    {
      title: "Classify one intake email",
      description:
        "File a waiting intake email as change requests, one per feature it asks for (asks to change or add what no approved requirement states), " +
        "a bug (something not working as an approved requirement states: cite it and quote the sentence), or no action.",
      inputSchema: {
        id: z.string().describe("Intake item id (INT-...)"),
        kind: z.enum(["change_request", "bug", "no_action"]),
        title: z.string().min(3).optional().describe("Change request or bug title"),
        details: z.string().min(3).describe("change_request: what is asked, as the request's rationale. bug: what's wrong. no_action: why"),
        topic: z.string().optional().describe("change_request: existing topic id"),
        new_topic_title: z.string().optional(),
        new_topic_description: z.string().optional(),
        new_topic_parent: z.string().optional(),
        affects: z.array(z.string()).optional().describe("change_request: requirement ids it would change"),
        requirement: z.string().optional().describe("bug: the approved requirement it breaks"),
        quote: z.string().optional().describe("bug: the sentence of that requirement that isn't met, copied exactly"),
        more_requests: z
          .array(
            z.object({
              title: z.string().min(3),
              details: z.string().min(3).describe("What is asked, as the request's rationale"),
              topic: z.string().optional(),
              new_topic_title: z.string().optional(),
              new_topic_description: z.string().optional(),
              new_topic_parent: z.string().optional(),
              affects: z.array(z.string()).optional(),
            }),
          )
          .optional()
          .describe("change_request: further features the same email asks for, one change request each (REQ-038-dqz)"),
      },
    },
    (input) =>
      withVault(async (vault) => {
        const by = `${await identity(vault.dir)}'s assistant`;
        const need = (v: string | undefined, name: string) => {
          if (!v) throw new Error(`${name} is required for ${input.kind}.`);
          return v;
        };
        const result =
          input.kind === "change_request"
            ? await classifyIntake(
                vault,
                input.id,
                {
                  kind: "change_request",
                  title: need(input.title, "title"),
                  rationale: input.details,
                  affects: input.affects,
                  topic: input.topic,
                  newTopic: input.new_topic_title
                    ? { title: input.new_topic_title, description: need(input.new_topic_description, "new_topic_description"), ...(input.new_topic_parent ? { parent: input.new_topic_parent } : {}) }
                    : undefined,
                  more: input.more_requests?.map((r) => ({
                    title: r.title,
                    rationale: r.details,
                    affects: r.affects,
                    topic: r.topic,
                    newTopic: r.new_topic_title
                      ? { title: r.new_topic_title, description: r.new_topic_description?.trim() || r.new_topic_title, ...(r.new_topic_parent ? { parent: r.new_topic_parent } : {}) }
                      : undefined,
                  })),
                },
                by,
              )
            : input.kind === "bug"
              ? await classifyIntake(
                  vault,
                  input.id,
                  { kind: "bug", title: need(input.title, "title"), description: input.details, requirement: need(input.requirement, "requirement"), quote: need(input.quote, "quote") },
                  by,
                )
              : await classifyIntake(vault, input.id, { kind: "no_action", reason: input.details }, by);
        return result;
      }),
  );

  server.registerTool(
    "charter_list_bugs",
    {
      title: "List open bugs",
      description: "Open bugs to fix, each with the approved requirement it breaks and the sentence not met (REQ-029-f0w).",
      inputSchema: {},
    },
    () =>
      withVault(async (vault) => ({
        open: openBugs(vault).map((b) => {
          const req = vault.requirements.find((r) => r.data.id === b.data.requirement);
          return {
            id: b.data.id,
            title: b.data.title,
            description: b.body.trim(),
            requirement: b.data.requirement,
            requirementTitle: req?.data.title,
            quote: b.data.quote,
            reportedBy: b.data.reported_by,
          };
        }),
        next: "Fix each so the cited requirement holds again, then call charter_resolve_bug.",
      })),
  );

  server.registerTool(
    "charter_resolve_bug",
    {
      title: "Mark a bug fixed",
      description: "After fixing a bug, record it as fixed with a summary (and commit, if any).",
      inputSchema: {
        id: z.string().describe("Bug id (BUG-...)"),
        summary: z.string().min(3).describe("What was fixed"),
        commit: z.string().optional(),
      },
    },
    ({ id, summary, commit }) =>
      withVault(async (vault) => {
        const bug = await resolveBug(vault, id, { summary, commit, fixedBy: `${await identity(vault.dir)}'s assistant` });
        return bug;
      }),
  );

  server.registerTool(
    "charter_link_work",
    {
      title: "Link work to requirements",
      description: "After finishing in-scope work, record which requirement ids it serves, for traceability.",
      inputSchema: {
        requirements: z.array(z.string()).describe("Requirement ids the work implements. Empty only for work built in Free Build"),
        summary: z.string().min(3).describe("What was done"),
        files: z.array(z.string()).optional().describe("Files changed"),
        commit: z.string().optional().describe("Commit hash, if committed"),
        feature: z.string().optional().describe("Free Build: the feature, as given to charter_check_change"),
      },
    },
    (input) =>
      withVault(async (vault) => {
        const record = await linkWork(vault, input);
        // Finishing the work ends the session.
        if (activeSession) {
          await endWork(vault.dir, activeSession);
          activeSession = undefined;
        }
        return record;
      }),
  );

  server.registerTool(
    "charter_start_work",
    {
      title: "Start work on approved requirements",
      description:
        "Call before building in-scope work, or as soon as the user says they're working on an area (pass its topics). " +
        "Records a snapshot so saved changes made meanwhile (in the app or by another agent) are reported. Run the returned " +
        "watchCommand in the background.",
      inputSchema: {
        requirements: z.array(z.string()).optional().describe("Approved requirement ids this task implements"),
        topics: z
          .array(z.string())
          .optional()
          .describe("Topic or sub-topic ids to watch, when the user says they're working on an area (includes sub-topics)"),
        summary: z.string().min(3).describe("What you are about to build, or the area being worked on"),
      },
    },
    ({ requirements, topics, summary }) =>
      withVault(async (vault) => {
        if (activeSession) await endWork(vault.dir, activeSession);
        const session = await startWork(vault, requirements ?? [], summary, topics ?? []);
        activeSession = session.id;
        return {
          session: session.id,
          watching: { requirements: session.requirements, topics: session.topics },
          watchCommand: watchCommand(vault.dir, session.id),
          next: "Run watchCommand as a background command (it exits when requirements change), then build.",
        };
      }),
  );

  server.registerTool(
    "charter_acknowledge_changes",
    {
      title: "Record the user's decision on mid-task requirement changes",
      description:
        "After showing the user the requirement changes table and asking them, record THEIR decision. Clears the " +
        "reported changes and returns a watchCommand to restart the watcher.",
      inputSchema: {
        decision: z.enum(["continue", "change_direction"]).describe("What the user chose"),
        note: z.string().optional().describe("What the user said, if anything beyond the choice"),
      },
    },
    ({ decision, note }) =>
      withVault(async (vault) => {
        if (!activeSession) throw new Error("No active work session. Call charter_start_work first.");
        const session = await acknowledgeChanges(vault, await loadSession(vault.dir, activeSession), decision, note);
        return {
          session: session.id,
          decision,
          watchCommand: watchCommand(vault.dir, session.id),
          next:
            decision === "change_direction"
              ? "Adjust the work to match the changed requirements (check scope again for anything new), and restart the watcher."
              : "Continue as planned, and restart the watcher.",
        };
      }),
  );

  return server;
}
