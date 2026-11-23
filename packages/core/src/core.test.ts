import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  checkChange,
  findVault,
  initVault,
  answerQuestion,
  isShared,
  joinVault,
  linkWork,
  loadVault,
  nextId,
  proposeChange,
  renderFrontmatter,
  shareVault,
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

test("checkChange matches approved requirements only", async () => {
  const vault = await loadVault((await fixture()).dir);
  assert.equal(checkChange(vault, "mark a task complete").signal, "matches_requirement");
  // REQ-002 is a draft, so tagging is not in scope yet.
  assert.equal(checkChange(vault, "tag tasks with tags").requirements.some((r) => r.id === "REQ-002"), false);
});

test("checkChange flags exclusions and unmatched work", async () => {
  const vault = await loadVault((await fixture()).dir);
  assert.equal(checkChange(vault, "add cloud sync between devices").signal, "conflicts_with_exclusion");
  assert.equal(checkChange(vault, "build a pomodoro timer").signal, "no_match");
});

test("proposeChange writes sequential proposed CRs", async () => {
  const vault = await loadVault((await fixture()).dir);
  const a = await proposeChange(vault, { title: "Pomodoro timer", rationale: "User asked.", requestedBy: "assistant" });
  const b = await proposeChange(vault, { title: "Dark mode", rationale: "Nice.", requestedBy: "assistant" });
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
  const cr = await proposeChange(vault, { title: "Dark mode", rationale: "Nice.", requestedBy: "assistant" });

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
  assert.equal(checkChange(vault, "mark a task complete").report, undefined);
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

  const baVault = await joinVault(remote, join(root, "ba"));
  g(baVault, "config", "user.name", "Bea");
  g(baVault, "config", "user.email", "b@x");

  const cr = await proposeChange(await loadVault(devVault), { title: "Gift cards", rationale: "Wanted.", requestedBy: "Dana's assistant" });
  assert.match(cr.id, /^CR-001-[a-z0-9]{3}$/);
  await syncVault(devVault);
  assert.equal((await syncVault(baVault)).received, true);

  const baCr = (await loadVault(baVault)).changes.find((c) => c.data.id === cr.id)!;
  await writeFile(baCr.path, (await readFile(baCr.path, "utf8")).replace("status: proposed", "status: approved"));
  await syncVault(baVault);

  const decision = await waitForDecision(devVault, cr.id, { pollMs: 10, timeoutMs: 5000, beforePoll: async () => void (await syncVault(devVault)) });
  assert.equal(decision.status, "approved");
});

test("clarifying question: wait wakes with it, answer revises the request, review continues", async () => {
  const vault = await loadVault((await fixture()).dir);
  const cr = await proposeChange(vault, { title: "Better search", rationale: "Make search better.", requestedBy: "Dana's assistant" });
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
