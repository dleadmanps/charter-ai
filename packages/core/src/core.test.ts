import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  checkChange,
  connectedAgents,
  startPresence,
  classifyIntake,
  openBugs,
  readIntakeConfig,
  resolveBug,
  waitingIntake,
  connectAi,
  publishVault,
  setupProject,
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
  isShared,
  joinVault,
  linkWork,
  loadVault,
  nextId,
  proposeChange,
  renderFrontmatter,
  shareVault,
  topicPath,
  syncVault,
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
  assert.deepEqual([a.id, b.id], ["CR-001", "CR-002"]);
  const reloaded = await loadVault(vault.dir);
  assert.equal(reloaded.changes[0].data.status, "proposed");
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

test("shared vault: share, join, propose on one side, approve on the other", async () => {
  const root = await mkdtemp(join(tmpdir(), "charter-share-"));
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const remote = join(root, "remote.git");
  const dev = join(root, "dev");
  g(root, "init", "-q", "--bare", remote);
  g(root, "init", "-q", "-b", "main", dev);
  g(dev, "config", "user.name", "Dana");
  g(dev, "config", "user.email", "d@x");
  await initVault(dev, "Shop");
  await writeFile(join(dev, "app.js"), "1");
  g(dev, "add", "-A");
  g(dev, "commit", "-qm", "init");
  g(dev, "remote", "add", "origin", remote);
  await writeFile(join(dev, "app.js"), "uncommitted work");

  const { pushed } = await shareVault(dev);
  const devVault = join(dev, ".charter");
  assert.ok(pushed && isShared(devVault));
  assert.equal(await readFile(join(dev, "app.js"), "utf8"), "uncommitted work");
  assert.match(await readFile(join(dev, ".gitignore"), "utf8"), /^\.charter\/$/m);
  assert.match(await readFile(join(devVault, ".gitattributes"), "utf8"), /^\* text=auto eol=lf$/m);

  const baVault = await joinVault(remote, join(root, "ba"));
  g(baVault, "config", "user.name", "Bea");
  g(baVault, "config", "user.email", "b@x");

  const cr = await proposeChange(await loadVault(devVault), { newTopic: { title: "Checkout", description: "Paying for orders." }, title: "Gift cards", rationale: "Wanted.", requestedBy: "Dana's assistant" });
  assert.match(cr.id, /^CR-001-[a-z0-9]{3}$/);
  await syncVault(devVault);
  assert.equal((await syncVault(baVault)).received, true);
  // A vault shared before the LF rule gets it on its next sync.
  await writeFile(join(baVault, ".gitattributes"), "trace.jsonl merge=union\n");
  await syncVault(baVault);
  assert.match(await readFile(join(baVault, ".gitattributes"), "utf8"), /^\* text=auto eol=lf$/m);
  assert.match(await readFile(join(baVault, ".gitattributes"), "utf8"), /^trace\.jsonl merge=union$/m);

  const baCr = (await loadVault(baVault)).changes.find((c) => c.data.id === cr.id)!;
  await writeFile(baCr.path, (await readFile(baCr.path, "utf8")).replace("status: proposed", "status: approved"));
  await syncVault(baVault);

  const decision = await waitForDecision(devVault, cr.id, { pollMs: 10, timeoutMs: 5000, beforePoll: async () => void (await syncVault(devVault)) });
  assert.equal(decision.status, "approved");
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
  assert.deepEqual([a.id, b.id].sort(), ["CR-001", "CR-002"]);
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

test("setup: a new empty folder gets git, the vault branch, the AI connection and first commits", async () => {
  const project = join(await mkdtemp(join(tmpdir(), "charter-setup-")), "my app");
  await mkdir(project);
  const remote = join(dirname(project), "remote.git");
  await withGlobalGit(IDENTITY, async () => {
    const result = await setupProject(project, { name: "My App", cliPath: "/opt/charter/cli.js" });
    assert.equal(result.aiConnected, true);
    assert.deepEqual(result.steps.slice(0, 3), [
      "Created a git repository (branch main)",
      "Created the Charter vault",
      "Put the vault on its own branch 'charter', ignored by the code branches",
    ]);
    assert.match(result.steps.join("\n"), /No remote yet/);
    assert.ok(isShared(join(project, ".charter")));
    assert.equal(gitOut(project, "branch", "--show-current"), "main");
    assert.deepEqual(gitOut(project, "ls-files").split("\n").sort(), [".gitignore", ".mcp.json", "CLAUDE.md"]);
    assert.equal(gitOut(project, "status", "--porcelain"), "");
    const mcp = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
    assert.deepEqual(mcp.mcpServers.charter, { command: "node", args: ["/opt/charter/cli.js", "mcp"] });
    assert.match(await readFile(join(project, "CLAUDE.md"), "utf8"), /^## Charter scope gate$/m);
    assert.match(gitOut(join(project, ".charter"), "log", "--format=%s"), /Charter: start shared vault/);

    // Running it again changes nothing.
    assert.deepEqual((await setupProject(project, { name: "My App", cliPath: "/opt/charter/cli.js" })).steps, []);

    // Share publishes once a remote exists.
    await assert.rejects(publishVault(join(project, ".charter")), /Add a remote first/);
    gitOut(dirname(project), "init", "-q", "--bare", remote);
    gitOut(project, "remote", "add", "origin", remote);
    assert.match(await publishVault(join(project, ".charter")), /Pushed 'charter' to origin/);
    assert.ok(gitOut(remote, "branch", "--list", "charter"));
  });
});

test("setup: an existing repo keeps its code, its other MCP servers and its CLAUDE.md", async () => {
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
    assert.ok(steps.includes("Pushed 'charter' to origin, so teammates can join"));
    assert.ok(!steps.some((s) => s.startsWith("First commit")), "no commit on a branch that has history");
    assert.equal(await readFile(join(project, "app.js"), "utf8"), "uncommitted work");
    const mcp = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
    assert.deepEqual(Object.keys(mcp.mcpServers).sort(), ["charter", "other"]);
    const claude = await readFile(join(project, "CLAUDE.md"), "utf8");
    assert.match(claude, /^# My app\n\nUse tabs\.\n\n## Charter scope gate$/m);
    assert.equal(gitOut(project, "log", "--format=%s"), "code");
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
    const result = await setupProject(project, { name: "X" });
    assert.equal(result.aiConnected, false);
    assert.ok(!existsSync(join(project, ".mcp.json")));
    assert.deepEqual(gitOut(project, "ls-files").split("\n"), [".gitignore"]);
    assert.deepEqual(await connectAi(project, "/c/cli.js"), ["Added the Charter MCP server to .mcp.json", "Added Charter's rules to CLAUDE.md"]);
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
  assert.match(b.result!, /^BUG-001$/);

  await classifyIntake(vault, "INT-ccc", { kind: "no_action", reason: "A thank-you." }, "x");
  await assert.rejects(classifyIntake(vault, "INT-ccc", { kind: "no_action", reason: "again" }, "x"), /already classified/);

  vault = await loadVault(dir);
  assert.deepEqual(waitingIntake(vault), []);
  assert.deepEqual(vault.intake.map((i) => [i.data.id, i.data.status, i.data.result]), [
    ["INT-aaa", "change_request", cr.result],
    ["INT-bbb", "bug", "BUG-001"],
    ["INT-ccc", "no_action", undefined],
  ]);
  assert.match(vault.intake[2].body, /No action: A thank-you\./);

  assert.deepEqual(openBugs(vault).map((x) => x.data.id), ["BUG-001"]);
  await resolveBug(vault, "BUG-001", { summary: "Saved the completed flag.", fixedBy: "Dana", commit: "abc123" });
  vault = await loadVault(dir);
  assert.deepEqual(openBugs(vault), []);
  assert.equal(vault.bugs[0].data.fix_summary, "Saved the completed flag.");
  await assert.rejects(resolveBug(vault, "BUG-001", { summary: "again", fixedBy: "Dana" }), /already fixed/);
});

test("intake: the watch list is read from intake.yaml", async () => {
  const { dir } = await fixture();
  assert.deepEqual(await readIntakeConfig(dir), { watch: [] });
  await writeFile(join(dir, "intake.yaml"), "watch:\n  - client@acme.test\n  - boss@acme.test\n");
  assert.deepEqual(await readIntakeConfig(dir), { watch: ["client@acme.test", "boss@acme.test"] });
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
