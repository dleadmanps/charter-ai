import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  catchUpBody,
  catchUpGroups,
  parseFreeBuildLog,
  recordFreeBuild,
  checkChange,
  connectedAgents,
  startPresence,
  classifyIntake,
  openBugs,
  addIntake,
  intakeId,
  resolveBug,
  waitingIntake,
  connectAi,
  setupProject,
  setVaultStorage,
  vaultStorage,
  vaultInHistory,
  removeVaultFromHistory,
  VAULT_IGNORE_COMMENT,
  findVault,
  initVault,
  acknowledgeChanges,
  answerQuestion,
  changeTable,
  endWork,
  loadSession,
  sessionChanges,
  startWork,
  textChange,
  convertWorktreeVault,
  isWorktreeVault,
  linkWork,
  loadVault,
  nextId,
  proposeChange,
  renderFrontmatter,
  topicPath,
  waitForDecision,
} from "./index.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "charter-test-"));
  const dir = await initVault(root, "Todo App");
  await writeFile(
    join(dir, "requirements", "REQ-001-tasks.md"),
    renderFrontmatter(
      { id: "REQ-001", title: "Create and complete tasks", status: "approved", priority: "must" },
      "Users can create a task with a title and mark it complete.",
    ),
  );
  await writeFile(
    join(dir, "requirements", "REQ-002-tags.md"),
    renderFrontmatter({ id: "REQ-002", title: "Tag tasks", status: "draft" }, "Tasks can carry tags."),
  );
  await writeFile(join(dir, "topics", "TOP-001-tasks.md"), renderFrontmatter({ id: "TOP-001", title: "Tasks" }, "Creating and completing tasks."));
  await writeFile(
    join(dir, "exclusions", "OOS-001-sync.md"),
    renderFrontmatter({ id: "OOS-001", title: "Cloud sync", tags: ["sync", "cloud"] }, "No cloud sync or accounts in v1."),
  );
  return { root, dir };
}

test("findVault walks up from a nested directory", async () => {
  const { root, dir } = await fixture();
  assert.equal(findVault(join(root, "deep", "nested")), dir);
});

test("initVault refuses to overwrite", async () => {
  const { root } = await fixture();
  await assert.rejects(initVault(root, "Again"), /already exists/);
});

test("checkChange never infers: word overlap alone is not in scope", async () => {
  const vault = await loadVault((await fixture()).dir);
  const check = checkChange(vault, "mark a task complete");
  assert.equal(check.signal, "not_covered");
  assert.equal(check.conflict, "Not covered by an approved requirement");
  // Overlap only surfaces as a candidate to cite.
  assert.deepEqual(check.candidates.map((c) => c.id), ["REQ-001"]);
});

test("checkChange is in scope only with an approved requirement and a verbatim quote", async () => {
  const vault = await loadVault((await fixture()).dir);
  const ok = checkChange(vault, {
    description: "mark a task complete",
    requirement: "REQ-001",
    quote: "Users can create a task with a title and **mark it complete**.",
  });
  assert.equal(ok.signal, "in_scope");
  assert.equal(ok.requirement?.id, "REQ-001");
  assert.equal(ok.report, undefined);

  const invented = checkChange(vault, { description: "x", requirement: "REQ-001", quote: "Users can delete tasks forever" });
  assert.equal(invented.signal, "not_covered");
  assert.match(invented.conflict!, /REQ-001 does not state/);

  const tooShort = checkChange(vault, { description: "x", requirement: "REQ-001", quote: "a task" });
  assert.match(tooShort.conflict!, /No quote from REQ-001/);

  const draft = checkChange(vault, { description: "tag tasks", requirement: "REQ-002", quote: "Tasks can carry tags." });
  assert.equal(draft.conflict, "REQ-002 is draft, not approved");

  assert.equal(checkChange(vault, { description: "x", requirement: "REQ-999", quote: "a b c d" }).conflict, "REQ-999 does not exist");
});

test("checkChange flags exclusions and uncovered work", async () => {
  const vault = await loadVault((await fixture()).dir);
  assert.equal(checkChange(vault, "add cloud sync between devices").signal, "conflicts_with_exclusion");
  assert.equal(checkChange(vault, "build a pomodoro timer").signal, "not_covered");
});

test("proposeChange writes sequential proposed CRs", async () => {
  const vault = await loadVault((await fixture()).dir);
  const a = await proposeChange(vault, { topic: "TOP-001", title: "Pomodoro timer", rationale: "User asked.", requestedBy: "assistant" });
  const b = await proposeChange(vault, { topic: "TOP-001", title: "Dark mode", rationale: "Nice.", requestedBy: "assistant" });
  assert.match(a.id, /^CR-001-[a-z0-9]{3}$/);
  assert.match(b.id, /^CR-002-[a-z0-9]{3}$/);
  const reloaded = await loadVault(vault.dir);
  assert.equal(reloaded.changes[0].data.status, "proposed");
});

test("proposeChange stores a summary, features and clarifying questions", async () => {
  const vault = await loadVault((await fixture()).dir);
  const cr = await proposeChange(vault, {
    topic: "TOP-001",
    title: "Export",
    rationale: "Long text.",
    requestedBy: "a",
    summary: " Export tasks to files. ",
    features: [{ title: "CSV", detail: "Comma separated" }, { title: "JSON", detail: " " }],
    questions: ["Which columns?", " "],
  });
  const data = (await loadVault(vault.dir)).changes.find((c) => c.data.id === cr.id)!.data;
  assert.equal(data.summary, "Export tasks to files.");
  assert.deepEqual(data.features, [{ title: "CSV", detail: "Comma separated" }, { title: "JSON" }]);
  assert.deepEqual(data.clarifying_questions, [{ question: "Which columns?" }]);
});

test("linkWork rejects unknown ids and appends trace lines", async () => {
  const vault = await loadVault((await fixture()).dir);
  await assert.rejects(linkWork(vault, { requirements: ["REQ-999"], summary: "x" }), /Unknown/);
  await linkWork(vault, { requirements: ["REQ-001"], summary: "task model", files: ["src/task.ts"] });
  const lines = (await readFile(join(vault.dir, "trace.jsonl"), "utf8")).trim().split("\n");
  assert.equal(JSON.parse(lines[0]).requirements[0], "REQ-001");
});

test("waitForDecision resolves when the CR is approved, and times out while pending", async () => {
  const vault = await loadVault((await fixture()).dir);
  const cr = await proposeChange(vault, { topic: "TOP-001", title: "Dark mode", rationale: "Nice.", requestedBy: "assistant" });

  const pending = await waitForDecision(vault.dir, cr.id, { timeoutMs: 30, pollMs: 10 });
  assert.equal(pending.status, "proposed");
  await assert.rejects(waitForDecision(vault.dir, "CR-999", { timeoutMs: 10 }), /No change request/);

  const waiting = waitForDecision(vault.dir, cr.id, { pollMs: 10 });
  const text = await readFile(cr.path, "utf8");
  await writeFile(cr.path, text.replace("status: proposed", "status: approved\nrequirement: REQ-003"));
  const decision = await waiting;
  assert.equal(decision.status, "approved");
  assert.equal(decision.requirement, "REQ-003");
  assert.match(decision.next, /Build it now within REQ-003/);
});

test("out-of-scope checks carry a two-column conflict table", async () => {
  const vault = await loadVault((await fixture()).dir);
  const check = checkChange(vault, "add cloud sync | between devices");
  assert.equal(check.conflict, "OOS-001: Cloud sync");
  assert.equal(
    check.report,
    "| Request | Conflict |\n|---|---|\n| add cloud sync \\| between devices | OOS-001: Cloud sync |",
  );
  assert.match(checkChange(vault, "build a pomodoro timer").report!, /Not covered by an approved requirement/);
});

test("nextId numbers past suffixed ids and can add a suffix", () => {
  const ids = [{ data: { id: "CR-001" } }, { data: { id: "CR-004-k3f" } }];
  assert.equal(nextId("CR", ids), "CR-005");
  assert.equal(nextId("CR", ids, "abc"), "CR-005-abc");
});

test("a vault on the old 'charter' worktree becomes an ordinary folder on the code branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "charter-convert-"));
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const dev = join(root, "dev");
  g(root, "init", "-q", "-b", "main", dev);
  g(dev, "config", "user.name", "Dana");
  g(dev, "config", "user.email", "d@x");
  await writeFile(join(dev, "app.js"), "1");
  await writeFile(join(dev, ".gitignore"), "node_modules/\n# Charter vault lives on the 'charter' branch\n.charter/\n");
  g(dev, "add", "-A");
  g(dev, "commit", "-qm", "init");
  // The old layout: an orphan 'charter' branch checked out at .charter/.
  g(dev, "worktree", "add", "-q", "--orphan", "-b", "charter", ".charter");
  await initVault(dev, "Shop");
  await writeFile(join(dev, ".charter", ".gitattributes"), "* text=auto eol=lf\n");
  g(join(dev, ".charter"), "add", "-A");
  g(join(dev, ".charter"), "commit", "-qm", "vault");
  await writeFile(join(dev, ".charter", "prd.md"), "uncommitted vault edit");
  await writeFile(join(dev, "app.js"), "uncommitted work");
  assert.ok(isWorktreeVault(join(dev, ".charter")));

  const steps = await convertWorktreeVault(dev);
  assert.equal(steps.length, 3);
  const vault = join(dev, ".charter");
  assert.ok(!isWorktreeVault(vault) && !existsSync(join(vault, ".git")));
  assert.ok(!existsSync(join(vault, ".gitattributes")));
  assert.equal(await readFile(join(vault, "prd.md"), "utf8"), "uncommitted vault edit");
  assert.equal(await readFile(join(dev, "app.js"), "utf8"), "uncommitted work");
  assert.equal(await readFile(join(dev, ".gitignore"), "utf8"), "node_modules/\n");
  assert.match(g(dev, "diff", "--cached", "--name-only"), /^\.charter\/charter\.yaml$/m);
  assert.equal(g(dev, "worktree", "list").split("\n").length, 1);
  assert.ok(g(dev, "branch", "--list", "charter"), "the old branch is kept");
  assert.deepEqual(await convertWorktreeVault(dev), [], "converts once");
  // Proposals still work, and their ids keep a random suffix.
  const cr = await proposeChange(await loadVault(vault), { newTopic: { title: "Checkout", description: "Paying for orders." }, title: "Gift cards", rationale: "Wanted.", requestedBy: "Dana's assistant" });
  assert.match(cr.id, /^CR-001-[a-z0-9]{3}$/);
});

test("clarifying question: wait wakes with it, answer revises the request, review continues", async () => {
  const vault = await loadVault((await fixture()).dir);
  const cr = await proposeChange(vault, { topic: "TOP-001", title: "Better search", rationale: "Make search better.", requestedBy: "Dana's assistant" });
  await assert.rejects(answerQuestion(vault, cr.id, { answer: "x", answeredBy: "Dana", rationale: "xyz" }), /no open question/);

  // Reviewer asks (the same edit the app makes).
  const asked = (await readFile(cr.path, "utf8")).replace(
    "status: proposed",
    'status: needs_info\nquestions:\n  - question: "Better how: faster, or fuzzy matching?"\n    asked_by: Bea\n    asked_at: "2026-11-23T05:00:00Z"',
  );
  await writeFile(cr.path, asked);

  const woke = await waitForDecision(vault.dir, cr.id, { pollMs: 10, timeoutMs: 1000 });
  assert.equal(woke.status, "needs_info");
  assert.equal(woke.question, "Better how: faster, or fuzzy matching?");
  assert.match(woke.next, /never answer it yourself/);

  const fresh = await loadVault(vault.dir);
  const revised = await answerQuestion(fresh, cr.id, {
    answer: "Fuzzy matching on task titles",
    answeredBy: "Dana",
    title: "Fuzzy search on task titles",
    rationale: "Search task titles with typo-tolerant fuzzy matching.",
  });
  assert.equal(revised.status, "proposed");
  assert.equal(revised.revision, 2);

  const reread = (await loadVault(vault.dir)).changes.find((c) => c.data.id === cr.id)!;
  assert.equal(reread.data.title, "Fuzzy search on task titles");
  assert.match(reread.body, /typo-tolerant fuzzy matching/);
  assert.equal(reread.data.questions?.[0].answer, "Fuzzy matching on task titles");
  assert.equal(reread.data.questions?.[0].answered_by, "Dana");

  // Back with the reviewer: waiting again times out as proposed.
  assert.equal((await waitForDecision(vault.dir, cr.id, { pollMs: 10, timeoutMs: 30 })).status, "proposed");
});

test("proposeChange requires exactly one known topic or a new topic", async () => {
  const vault = await loadVault((await fixture()).dir);
  const base = { title: "Due dates", rationale: "Tasks get due dates.", requestedBy: "a" };
  await assert.rejects(proposeChange(vault, base), /exactly one of topic.*TOP-001 \(Tasks\)/);
  await assert.rejects(proposeChange(vault, { ...base, topic: "TOP-404" }), /Unknown topic TOP-404/);
  const withNew = await proposeChange(vault, { ...base, newTopic: { title: "Scheduling", description: "Dates and reminders." } });
  assert.deepEqual(withNew.new_topic, { title: "Scheduling", description: "Dates and reminders." });
  assert.equal(withNew.topic, undefined);
});

test("concurrent proposals get distinct ids", async () => {
  const dir = (await fixture()).dir;
  const [a, b] = await Promise.all([
    loadVault(dir).then((v) => proposeChange(v, { topic: "TOP-001", title: "One", rationale: "First.", requestedBy: "a" })),
    loadVault(dir).then((v) => proposeChange(v, { topic: "TOP-001", title: "Two", rationale: "Second.", requestedBy: "a" })),
  ]);
  assert.notEqual(a.id, b.id);
  assert.deepEqual([a.id, b.id].map((id) => id.slice(0, 6)).sort(), ["CR-001", "CR-002"]);
});

test("sub-topics: one level deep, proposals can target or create them", async () => {
  const dir = (await fixture()).dir;
  await writeFile(join(dir, "topics", "TOP-002.md"), renderFrontmatter({ id: "TOP-002", title: "Editing", parent: "TOP-001" }, "Changing tasks."));
  const vault = await loadVault(dir);
  assert.equal(topicPath(vault, "TOP-002"), "Tasks › Editing");
  assert.equal(topicPath(vault, "TOP-001"), "Tasks");
  const base = { title: "Rename tasks", rationale: "Edit a task title.", requestedBy: "a" };
  assert.equal((await proposeChange(vault, { ...base, topic: "TOP-002" })).topic, "TOP-002");
  const sub = await proposeChange(vault, { ...base, newTopic: { title: "Due dates", description: "Dates.", parent: "TOP-001" } });
  assert.equal(sub.new_topic?.parent, "TOP-001");
  await assert.rejects(
    proposeChange(vault, { ...base, newTopic: { title: "Deeper", description: "x", parent: "TOP-002" } }),
    /one level deep. Use its parent TOP-001/,
  );
  await assert.rejects(proposeChange(vault, { ...base, newTopic: { title: "X", description: "x", parent: "TOP-404" } }), /Unknown parent/);
});

test("work sessions report mid-task requirement changes until acknowledged", async () => {
  const dir = (await fixture()).dir;
  await writeFile(
    join(dir, "requirements", "REQ-001-tasks.md"),
    renderFrontmatter(
      { id: "REQ-001", title: "Create and complete tasks", status: "approved", topic: "TOP-001" },
      "Users can create a task with a title and mark it complete.",
    ),
  );
  let vault = await loadVault(dir);
  await assert.rejects(startWork(vault, ["REQ-002"], "tags"), /Not approved requirement\(s\): REQ-002/);
  const session = await startWork(vault, ["REQ-001"], "Build task completion");
  assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /^\.sessions\/$/m);
  assert.deepEqual(await sessionChanges(vault, session), []);

  // Meanwhile: a requirement is approved in the same topic, the task's own requirement is edited, an exclusion is added.
  await writeFile(
    join(dir, "requirements", "REQ-003.md"),
    renderFrontmatter({ id: "REQ-003", title: "Undo completion", status: "approved", topic: "TOP-001", approved_by: "Bea" }, "Users can un-complete a task."),
  );
  await writeFile(join(dir, "requirements", "REQ-004.md"), renderFrontmatter({ id: "REQ-004", title: "Draft idea", status: "draft", topic: "TOP-001" }, "Maybe."));
  await writeFile(
    join(dir, "requirements", "REQ-001-tasks.md"),
    renderFrontmatter({ id: "REQ-001", title: "Create and complete tasks", status: "approved", topic: "TOP-001" }, "Users can create a task and mark it complete with a checkbox."),
  );
  await writeFile(join(dir, "exclusions", "OOS-002.md"), renderFrontmatter({ id: "OOS-002", title: "No reminders" }, "No reminders."));

  vault = await loadVault(dir);
  const changes = await sessionChanges(vault, session);
  const rows = Object.fromEntries(changes.map((c) => [c.requirement, c]));
  assert.equal(rows["REQ-003 Undo completion"].change, "Approved (same topic: Tasks)");
  assert.equal(rows["REQ-003 Undo completion"].by, "Bea");
  assert.equal(rows["REQ-001 Create and complete tasks"].change, 'Text: "with a title and mark it complete." → "and mark it complete with a checkbox."');
  assert.equal(rows["OOS-002 No reminders"].change, "New exclusion");
  assert.equal(rows["REQ-004 Draft idea"], undefined, "new drafts are not reported");
  assert.match(changeTable(changes), /^\| Requirement \| What changed \| By \|\n\|---\|---\|---\|\n/);

  const acked = await acknowledgeChanges(vault, session, "continue");
  assert.deepEqual(await sessionChanges(vault, acked), []);
  assert.equal((await loadSession(dir, session.id)).acknowledgements[0].decision, "continue");
  await endWork(dir, session.id);
  await assert.rejects(loadSession(dir, session.id), /No active work session/);
});

test("work sessions can watch a whole topic, including its sub-topics", async () => {
  const dir = (await fixture()).dir;
  await writeFile(join(dir, "topics", "TOP-002.md"), renderFrontmatter({ id: "TOP-002", title: "Editing", parent: "TOP-001" }, "Changing tasks."));
  let vault = await loadVault(dir);
  await assert.rejects(startWork(vault, [], "nothing"), /Give requirement ids, topics, or both/);
  await assert.rejects(startWork(vault, [], "x", ["TOP-404"]), /Unknown topic/);
  const session = await startWork(vault, [], "Working on tasks UI", ["TOP-001"]);
  assert.deepEqual(session.topics.sort(), ["TOP-001", "TOP-002"]);
  await writeFile(
    join(dir, "requirements", "REQ-005.md"),
    renderFrontmatter({ id: "REQ-005", title: "Rename tasks", status: "approved", topic: "TOP-002", approved_by: "Bea" }, "Users can rename a task."),
  );
  vault = await loadVault(dir);
  const [change] = await sessionChanges(vault, session);
  assert.equal(change.change, "Approved (same topic: Tasks › Editing)");
});

test("change alerts say exactly what changed", () => {
  assert.equal(
    textChange(
      "Restyle the desktop app with a blue and cream palette in place of the current grey.",
      "Restyle the desktop app with a green and cream palette in place of the current grey.",
    ),
    '"blue and cream" → "green and cream"',
  );
  const long = Array.from({ length: 30 }, (_, i) => `w${i}`).join(" ");
  assert.equal(textChange("start", `start ${long}`), `"" → "${long.split(" ").slice(0, 12).join(" ")} …"`);
});

test("several changes to one requirement share a row", async () => {
  const dir = (await fixture()).dir;
  const file = join(dir, "requirements", "REQ-009.md");
  await writeFile(file, renderFrontmatter({ id: "REQ-009", title: "Vault editor", status: "draft", topic: "TOP-001" }, "Edit the vault."));
  const session = await startWork(await loadVault(dir), [], "tasks", ["TOP-001"]);
  await writeFile(file, renderFrontmatter({ id: "REQ-009", title: "Desktop vault editor", status: "approved", topic: "TOP-001" }, "Edit the vault."));
  const [change] = await sessionChanges(await loadVault(dir), session);
  assert.equal(change.change, 'Title: "Vault editor" → "Desktop vault editor"; Status: draft → approved');
});

/** Run `fn` with git's global config replaced by `config` (an empty string means no identity). */
async function withGlobalGit<T>(config: string, fn: () => Promise<T>): Promise<T> {
  const file = join(await mkdtemp(join(tmpdir(), "charter-gitcfg-")), "config");
  await writeFile(file, config);
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = file;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    return await fn();
  } finally {
    if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved.global;
    if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
  }
}
const IDENTITY = "[user]\n\tname = Dana\n\temail = d@x\n[init]\n\tdefaultBranch = main\n";
const gitOut = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("setup: a new empty folder gets git, the vault, the AI connection and a first commit, with no branches or pushes", async () => {
  const project = join(await mkdtemp(join(tmpdir(), "charter-setup-")), "my app");
  await mkdir(project);
  await withGlobalGit(IDENTITY, async () => {
    const result = await setupProject(project, { name: "My App", cliPath: "/opt/charter/cli.js", storage: "repo" });
    assert.equal(result.aiConnected, true);
    assert.deepEqual(result.steps.slice(0, 2), ["Created a git repository (branch main)", "Created the Charter vault"]);
    assert.ok(!existsSync(join(project, ".charter", ".git")));
    assert.ok(!existsSync(join(project, ".gitignore")), "the vault isn't ignored");
    assert.equal(gitOut(project, "branch", "--format=%(refname:short)"), "main");
    const files = gitOut(project, "ls-files").split("\n");
    for (const f of [".charter/charter.yaml", ".charter/prd.md", ".charter/.gitignore", ".mcp.json", "CLAUDE.md"]) assert.ok(files.includes(f), f);
    assert.equal(gitOut(project, "status", "--porcelain"), "");
    const mcp = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
    assert.deepEqual(mcp.mcpServers.charter, { command: "node", args: ["/opt/charter/cli.js", "mcp"] });
    assert.match(await readFile(join(project, "CLAUDE.md"), "utf8"), /^## Charter scope gate$/m);

    // Running it again changes nothing.
    assert.deepEqual((await setupProject(project, { name: "My App", cliPath: "/opt/charter/cli.js" })).steps, []);
  });
});

test("setup: an existing repo keeps its code, its other MCP servers and its CLAUDE.md, and nothing is pushed", async () => {
  const project = await mkdtemp(join(tmpdir(), "charter-setup-"));
  const remote = `${project}-remote.git`;
  await withGlobalGit(IDENTITY, async () => {
    gitOut(project, "init", "-q", "-b", "main");
    await writeFile(join(project, "app.js"), "1");
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    await writeFile(join(project, "CLAUDE.md"), "# My app\n\nUse tabs.\n");
    gitOut(project, "add", "-A");
    gitOut(project, "commit", "-qm", "code");
    gitOut(project, "init", "-q", "--bare", remote);
    gitOut(project, "remote", "add", "origin", remote);
    await writeFile(join(project, "app.js"), "uncommitted work");

    const { steps } = await setupProject(project, { name: "App", cliPath: "/c/cli.js" });
    assert.ok(!steps.includes("Created a git repository (branch main)"));
    assert.ok(!steps.some((s) => s.startsWith("First commit")), "no commit on a branch that has history");
    assert.equal(await readFile(join(project, "app.js"), "utf8"), "uncommitted work");
    const mcp = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["charter", "other"]);
    const claude = await readFile(join(project, "CLAUDE.md"), "utf8");
    assert.match(claude, /^# My app\n\nUse tabs\.\n\n## Charter scope gate$/m);
    assert.equal(gitOut(project, "log", "--format=%s"), "code");
    assert.equal(gitOut(project, "branch", "--format=%(refname:short)"), "main");
    assert.equal(gitOut(remote, "branch"), "", "nothing pushed");
  });
});

test("setup: without a git name and email it stops before creating anything", async () => {
  const project = await mkdtemp(join(tmpdir(), "charter-setup-"));
  await withGlobalGit("", async () => {
    await assert.rejects(setupProject(project, { name: "X" }), /git config --global user\.name/);
  });
  assert.ok(!existsSync(join(project, ".charter")));
  assert.ok(!existsSync(join(project, ".git")));
});

test("setup: without Charter's location the AI connection is left for later", async () => {
  const project = await mkdtemp(join(tmpdir(), "charter-setup-"));
  await withGlobalGit(IDENTITY, async () => {
    const result = await setupProject(project, { name: "X", storage: "repo" });
    assert.equal(result.aiConnected, false);
    assert.ok(!existsSync(join(project, ".mcp.json")));
    assert.ok(gitOut(project, "ls-files").split("\n").every((f) => f.startsWith(".charter/")));
    assert.deepEqual(await connectAi(project, "/c/cli.js"), ["Added the Charter MCP server to .mcp.json", "Added Charter's rules to CLAUDE.md"]);
  });
});

test("storage: a new project keeps the vault local by default, ignored and never committed (REQ-042-3ly)", async () => {
  const project = await mkdtemp(join(tmpdir(), "charter-local-"));
  await withGlobalGit(IDENTITY, async () => {
    const result = await setupProject(project, { name: "Open", cliPath: "/c/cli.js" });
    assert.ok(result.steps.includes("The vault is kept on this computer only"));
    assert.equal(await vaultStorage(project), "local");
    assert.match(await readFile(join(project, ".gitignore"), "utf8"), /^\.charter\/$/m);
    const files = gitOut(project, "ls-files").split("\n");
    assert.deepEqual(files, [".gitignore", ".mcp.json", "CLAUDE.md"]);
    assert.equal(gitOut(project, "status", "--porcelain"), "");
    assert.equal(await vaultInHistory(project), false);
  });
});

test("storage: switching between Push with the code and Keep local stages it and keeps the files", async () => {
  const project = await mkdtemp(join(tmpdir(), "charter-switch-"));
  await withGlobalGit(IDENTITY, async () => {
    await setupProject(project, { name: "S", storage: "repo" });
    await writeFile(join(project, ".gitignore"), "node_modules/\n");
    gitOut(project, "add", "-A");
    gitOut(project, "commit", "-qm", "ignore");
    assert.equal(await vaultStorage(project), "repo");
    // A vault file staged, then edited again: its staged copy matches neither HEAD nor the file.
    await writeFile(join(project, ".charter", "prd.md"), "# staged\n");
    gitOut(project, "add", ".charter/prd.md");
    await writeFile(join(project, ".charter", "prd.md"), "# on disk\n");

    const toLocal = await setVaultStorage(project, "local");
    assert.equal(toLocal.length, 3);
    assert.equal(await readFile(join(project, ".gitignore"), "utf8"), `node_modules/\n${VAULT_IGNORE_COMMENT}\n.charter/\n`);
    assert.equal(gitOut(project, "ls-files", "--", ".charter"), "");
    assert.equal(await readFile(join(project, ".charter", "prd.md"), "utf8"), "# on disk\n", "files stay on disk");
    assert.deepEqual(await setVaultStorage(project, "local"), [], "nothing to do twice");

    const toRepo = await setVaultStorage(project, "repo");
    assert.ok(toRepo.includes("Removed .charter/ from .gitignore"));
    assert.equal(await readFile(join(project, ".gitignore"), "utf8"), "node_modules/\n");
    assert.ok(gitOut(project, "ls-files", "--", ".charter").includes(".charter/charter.yaml"));
    assert.equal(gitOut(project, "log", "-1", "--format=%s"), "ignore", "never commits");
  });
});

test("storage: removing the vault from history rewrites every commit and keeps the files on disk", async () => {
  const project = await mkdtemp(join(tmpdir(), "charter-history-"));
  await withGlobalGit(IDENTITY, async () => {
    await setupProject(project, { name: "H", storage: "repo" });
    await writeFile(join(project, "app.js"), "1");
    await writeFile(join(project, ".charter", "prd.md"), "# Secret plan\n");
    gitOut(project, "add", "-A");
    gitOut(project, "commit", "-qm", "code and plan");
    gitOut(project, "tag", "v1");
    gitOut(project, "tag", "-a", "v2", "-m", "release");
    await setVaultStorage(project, "local");

    // The staged .gitignore change must be committed first.
    await assert.rejects(removeVaultFromHistory(project), /Commit or stash/);
    gitOut(project, "commit", "-qm", "keep the vault local", "--", ".gitignore");
    await writeFile(join(project, ".charter", "prd.md"), "# Newer plan, never committed\n");

    const steps = await removeVaultFromHistory(project);
    assert.match(steps[0], /^Removed \.charter\/ from every commit/);
    assert.equal(await vaultInHistory(project), false);
    assert.equal(gitOut(project, "log", "--all", "--format=%H", "--", ".charter"), "");
    assert.equal(gitOut(project, "for-each-ref", "refs/original/"), "");
    assert.equal(gitOut(project, "show", "v1:app.js"), "1");
    assert.equal(gitOut(project, "log", "--branches", "--tags", "--format=%H", "--", ".charter"), "", "annotated tags too");
    assert.equal(await readFile(join(project, ".charter", "prd.md"), "utf8"), "# Newer plan, never committed\n");
    assert.equal(gitOut(project, "status", "--porcelain"), "");
    assert.deepEqual(await removeVaultFromHistory(project), []);
  });
});

async function intakeItem(dir: string, id: string, subject: string, body: string) {
  await mkdir(join(dir, "intake"), { recursive: true });
  await writeFile(
    join(dir, "intake", `${id}.md`),
    renderFrontmatter(
      { id, title: subject, from: "client@acme.test", date: "2026-11-23T09:00:00Z", message_id: `<${id}@acme.test>`, status: "waiting" },
      body,
    ),
  );
}

test("intake: classified emails become change requests, bugs or no action, once", async () => {
  const { dir } = await fixture();
  await intakeItem(dir, "INT-aaa", "Can we export tasks?", "Please add CSV export.");
  await intakeItem(dir, "INT-bbb", "Completing is broken", "I tick a task and it stays open.");
  await intakeItem(dir, "INT-ccc", "Thanks!", "Great work.");
  let vault = await loadVault(dir);
  assert.deepEqual(waitingIntake(vault).map((i) => i.data.id), ["INT-aaa", "INT-bbb", "INT-ccc"]);

  const cr = await classifyIntake(vault, "INT-aaa", { kind: "change_request", title: "CSV export", rationale: "Export tasks as CSV.", topic: "TOP-001" }, "Dana's assistant");
  assert.equal(cr.status, "change_request");
  vault = await loadVault(dir);
  const filed = vault.changes.find((c) => c.data.id === cr.result)!;
  assert.equal(filed.data.status, "proposed");
  assert.equal(filed.data.requested_by, "client@acme.test");
  assert.equal(filed.data.intake, "INT-aaa");

  // A bug must cite an approved requirement and quote it exactly.
  const bug = { kind: "bug" as const, title: "Completing doesn't stick", description: "Ticked tasks stay open." };
  await assert.rejects(classifyIntake(vault, "INT-bbb", { ...bug, requirement: "REQ-002", quote: "Tasks can carry tags." }, "x"), /not an approved requirement/);
  await assert.rejects(classifyIntake(vault, "INT-bbb", { ...bug, requirement: "REQ-001", quote: "tasks can fly" }, "x"), /copied exactly/);
  const b = await classifyIntake(vault, "INT-bbb", { ...bug, requirement: "REQ-001", quote: "Users can create a task with a title and mark it complete." }, "x");
  assert.match(b.result!, /^BUG-001-[a-z0-9]{3}$/);
  const bugId = b.result!;

  await classifyIntake(vault, "INT-ccc", { kind: "no_action", reason: "A thank-you." }, "x");
  await assert.rejects(classifyIntake(vault, "INT-ccc", { kind: "no_action", reason: "again" }, "x"), /already classified/);

  vault = await loadVault(dir);
  assert.deepEqual(waitingIntake(vault), []);
  assert.deepEqual(vault.intake.map((i) => [i.data.id, i.data.status, i.data.result]), [
    ["INT-aaa", "change_request", cr.result],
    ["INT-bbb", "bug", bugId],
    ["INT-ccc", "no_action", undefined],
  ]);
  assert.match(vault.intake[2].body, /No action: A thank-you\./);

  assert.deepEqual(openBugs(vault).map((x) => x.data.id), [bugId]);
  await resolveBug(vault, bugId, { summary: "Saved the completed flag.", fixedBy: "Dana", commit: "abc123" });
  vault = await loadVault(dir);
  assert.deepEqual(openBugs(vault), []);
  assert.equal(vault.bugs[0].data.fix_summary, "Saved the completed flag.");
  await assert.rejects(resolveBug(vault, bugId, { summary: "again", fixedBy: "Dana" }), /already fixed/);
});

test("intake: an agent adds emails once each, then they wait for classification", async () => {
  const { dir } = await fixture();
  let vault = await loadVault(dir);
  const email = { from: "client@acme.test", date: "Mon, 23 Nov 2026 09:00:00 +0000", subject: "Export please", body: "Can you add CSV export?\r\n", messageId: "<abc@acme.test>" };
  const first = await addIntake(vault, email);
  assert.deepEqual(first, { id: intakeId("<abc@acme.test>"), added: true, status: "waiting" });
  assert.match(first.id, /^INT-[0-9a-f]{10}$/);
  // Same Message-ID: not added again, even from a fresh read of the vault.
  assert.equal((await addIntake(await loadVault(dir), { ...email, subject: "Re: Export please" })).added, false);

  // Without a Message-ID: matched by sender, date and subject.
  const plain = { from: "boss@acme.test", date: "2026-11-24T10:00:00Z", subject: "Thanks", body: "Great work." };
  assert.equal((await addIntake(vault, plain)).added, true);
  assert.equal((await addIntake(await loadVault(dir), plain)).added, false);
  assert.equal((await addIntake(await loadVault(dir), { ...plain, subject: "Thanks again" })).added, true);

  vault = await loadVault(dir);
  const item = vault.intake.find((i) => i.data.id === first.id)!;
  assert.deepEqual(item.data, { id: first.id, title: "Export please", from: "client@acme.test", date: "2026-11-23T09:00:00Z", message_id: "<abc@acme.test>", status: "waiting" });
  assert.equal(item.body.trim(), "Can you add CSV export?");
  assert.equal(waitingIntake(vault).length, 3);
  await classifyIntake(vault, first.id, { kind: "no_action", reason: "Test." }, "x");
  assert.equal((await addIntake(await loadVault(dir), email)).status, "no_action");
});

test("intake: an email asking for several features becomes one change request per feature", async () => {
  const { dir } = await fixture();
  const vault = await loadVault(dir);
  const { id } = await addIntake(vault, { from: "c@x.test", date: "2026-12-01T10:00:00Z", subject: "Two asks", body: "Add CSV export and dark mode." });
  const r = await classifyIntake(
    vault,
    id,
    { kind: "change_request", title: "CSV export", rationale: "Export as CSV.", topic: "TOP-001", more: [{ title: "Dark mode", rationale: "A dark theme.", topic: "TOP-001" }] },
    "x",
  );
  assert.equal(r.results?.length, 2);
  assert.equal(r.result, r.results![0]);
  const after = await loadVault(dir);
  const crs = after.changes.filter((c) => c.data.intake === id).map((c) => c.data.title).sort();
  assert.deepEqual(crs, ["CSV export", "Dark mode"]);
  assert.deepEqual(after.intake.find((i) => i.data.id === id)!.data.results, r.results);
});

test("presence: a running agent shows as connected until it stops or goes stale", async () => {
  const { dir } = await fixture();
  assert.deepEqual(await connectedAgents(dir), []);
  let name = "AI agent";
  const stop = await startPresence(dir, () => name);
  name = "claude-code";
  const [agent] = await connectedAgents(dir);
  assert.equal(agent.pid, process.pid);
  assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /^\.sessions\/$/m);
  assert.deepEqual(await connectedAgents(dir, Date.now() + 31_000), [], "stale after 30 seconds");
  stop();
  assert.deepEqual(await connectedAgents(dir), []);
});

test("free build: not-covered changes are built and recorded; exclusions still need a change request", async () => {
  const { dir } = await fixture();
  const off = await loadVault(dir);
  assert.equal(checkChange(off, "Add a confetti animation on completing a task").signal, "not_covered");
  await assert.rejects(linkWork(off, { requirements: [], summary: "x" }), /Free Build/);

  await writeFile(join(dir, "charter.yaml"), "name: Todo App\nformat: 1\nfree_build: true\nfree_build_since: 2026-12-02T00:00:00Z\n");
  const vault = await loadVault(dir);
  const r = checkChange(vault, "Add a confetti animation on completing a task");
  assert.equal(r.signal, "free_build");
  assert.equal(r.report, undefined);
  for (const ex of vault.exclusions) {
    assert.equal(checkChange(vault, `${ex.data.title} ${ex.body}`).signal, "conflicts_with_exclusion");
  }
  await recordFreeBuild(vault, { kind: "change", description: "Confetti on completing a task", feature: "Confetti" });
  await recordFreeBuild(vault, { kind: "change", description: "Sound on completing a task", feature: "confetti" });
  await recordFreeBuild(vault, { kind: "change", description: "Rename the Save button" });
  await linkWork(vault, { requirements: [], summary: "Renamed Save to Keep", files: ["src/App.tsx"] });
  await linkWork(vault, { requirements: [], summary: "Confetti and a chime", files: ["src/fx.ts"], feature: "Confetti" });

  const groups = catchUpGroups(parseFreeBuildLog(await readFile(join(dir, "free-build.jsonl"), "utf8") + "{broken\n"));
  assert.equal(groups.length, 2);
  assert.equal(groups[0].title, "Confetti");
  assert.deepEqual(groups[0].descriptions, ["Confetti on completing a task", "Sound on completing a task"]);
  assert.deepEqual(groups[0].files, ["src/fx.ts"]);
  assert.equal(groups[1].title, "Rename the Save button");
  assert.deepEqual(groups[1].summaries, ["Renamed Save to Keep"]);
  assert.match(catchUpBody(groups[1]), /Built in Free Build/);
});
