import { useCallback, useEffect, useRef, useState } from "react";
import { ask, message, open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import appIcon from "../src-tauri/icons/128x128.png";
import { Home, rememberProject } from "./Home";
import {
  BugHeader,
  BugList,
  DEFAULT_CLASSIFY_COMMAND,
  INTAKE_SETTINGS,
  IntakeList,
  IntakeSettings,
  IntakeView,
} from "./Intake";
import { Editor } from "./Editor";
import {
  approveChange,
  askQuestion,
  createItem,
  createTopic,
  aiServer,
  intakeCheck,
  intakeConnect,
  intakeDisconnect,
  intakeStatus,
  runClassify,
  saveWatch,
  type IntakeConnection,
  connectAi,
  publishVault,
  setupProject,
  joinVault,
  NoVaultError,
  openVault,
  PRIORITIES,
  questionsOf,
  rejectChange,
  removeDoc,
  REQUIREMENT_STATUSES,
  saveDoc,
  shareVault,
  syncVault,
  topicPath,
  topicsInOrder,
  topicsOf,
  type Doc,
  type DocKind,
  type Meta,
  type Vault,
} from "./vault";

const LAST_PROJECT = "charter.lastProject";

type Tab = "prd" | "brd" | "requirement" | "intake" | "bugs";
const TABS: { tab: Tab; label: string }[] = [
  { tab: "prd", label: "PRD" },
  { tab: "brd", label: "BRD" },
  { tab: "requirement", label: "Requirements" },
  { tab: "intake", label: "Intake" },
  { tab: "bugs", label: "Bugs" },
];
/** How often Intake checks Gmail while the app is open (REQ-029-f0w). */
const INTAKE_INTERVAL_MS = 5 * 60 * 1000;
const CLASSIFY_COMMAND = "charter.classifyCommand";

/** Requirements, change requests, exclusions and topics all live on the Requirements tab (REQ-016-9hn). */
function tabOf(kind: DocKind): Tab {
  if (kind === "intake") return "intake";
  if (kind === "bug") return "bugs";
  return kind === "prd" || kind === "brd" ? kind : "requirement";
}
/** How often a shared vault pulls teammates' changes. */
const SYNC_INTERVAL_MS = 7000;


function storage(action: (s: Storage) => string | null | void) {
  try {
    return action(localStorage) ?? null;
  } catch {
    return null;
  }
}

function label(doc: Doc) {
  if (doc.kind === "prd") return "PRD";
  if (doc.kind === "brd") return "BRD";
  return doc.data.title ?? doc.data.id ?? doc.rel;
}

export function App() {
  const [vault, setVault] = useState<Vault | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped when a doc changes on disk, to remount the editor with the new text.
  const [generation, setGeneration] = useState(0);
  // Documents with unsaved edits. Edits are only written, synced and seen by developers' agents on Save (REQ-022-kgr).
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const vaultRef = useRef(vault);
  // Explicit project opens (Open…, Create) so far, and how many are in flight.
  const explicitLoads = useRef(0);
  const opening = useRef(0);
  vaultRef.current = vault;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [sync, setSync] = useState<{ at?: Date; error?: string }>({});
  const [notice, setNotice] = useState<string[] | null>(null);
  // What the last project setup did (REQ-027-txx).
  // AI agents connected to this project on this computer (REQ-032-ml5)
  const [agents, setAgents] = useState<string[]>([]);
  // Intake (REQ-029-f0w)
  const [intakeConn, setIntakeConn] = useState<IntakeConnection>({ connected: false });
  const [checking, setChecking] = useState(false);
  const [classifying, setClassifying] = useState(false);
  const [classifyOutput, setClassifyOutput] = useState<string[]>([]);
  const [classifyCommand, setClassifyCommand] = useState(() => storage((s) => s.getItem(CLASSIFY_COMMAND)) ?? DEFAULT_CLASSIFY_COMMAND);
  const [setupSummary, setSetupSummary] = useState<{
    project: string;
    steps: string[];
    aiConnected: boolean;
    problem?: string;
  } | null>(null);
  const [menu, setMenu] = useState<{ doc: Doc; x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("prd");
  // Last entry opened in each list tab, so switching tabs returns to it.
  const lastInTab = useRef(new Map<Tab, string>());
  const syncing = useRef(false);

  const load = useCallback(async (path: string, quiet = false) => {
    // Opening a project wins over background reloads (focus, sync) of the previous one:
    // a reload that finishes after, or while, the user opens another project is dropped.
    const seq = quiet ? explicitLoads.current : ++explicitLoads.current;
    if (!quiet) opening.current += 1;
    try {
      const fresh = await openVault(path);
      const stale =
        seq !== explicitLoads.current ||
        (quiet && (opening.current > 0 || (vaultRef.current !== null && vaultRef.current.project !== fresh.project)));
      if (stale) return null;
      // Keep unsaved edits: they win over the copy on disk until saved or discarded.
      const current = vaultRef.current;
      const v =
        current && current.project === fresh.project && dirtyRef.current.size
          ? { ...fresh, docs: fresh.docs.map((d) => (dirtyRef.current.has(d.rel) ? (current.docs.find((c) => c.rel === d.rel) ?? d) : d)) }
          : fresh;
      vaultRef.current = v;
      setVault(v);
      // Background reloads (focus, sync) must not dismiss the Set up Charter screen (REQ-024-imh).
      if (!quiet) setMissing(null);
      setError(null);
      setSelected((s) => (s && (s === INTAKE_SETTINGS || v.docs.some((d) => d.rel === s)) ? s : (v.docs[0]?.rel ?? null)));
      storage((s) => s.setItem(LAST_PROJECT, v.project));
      rememberProject(v.project);
      return v;
    } catch (err) {
      if (quiet || seq !== explicitLoads.current) return null;
      if (err instanceof NoVaultError) setMissing(path);
      else setError(String(err instanceof Error ? err.message : err));
      return null;
    } finally {
      if (!quiet) opening.current -= 1;
    }
  }, []);

  // The app opens on the home screen, not the last project (REQ-031-ejf).

  // Pick up change requests the AI assistant (or a teammate) wrote meanwhile.
  const reload = useCallback(async () => {
    const current = vaultRef.current;
    if (!current) return;
    const fingerprint = (d?: Doc) => (d ? d.body + JSON.stringify(d.data) : "");
    const before = fingerprint(current.docs.find((d) => d.rel === selectedRef.current));
    const next = await load(current.project, true);
    // Only remount the editor when the open document itself changed on disk (and has no unsaved edits).
    if (next && !dirtyRef.current.has(selectedRef.current ?? "") && fingerprint(next.docs.find((d) => d.rel === selectedRef.current)) !== before) {
      setGeneration((g) => g + 1);
    }
  }, [load]);

  const syncNow = useCallback(async () => {
    const v = vaultRef.current;
    if (!v?.shared || syncing.current) return;
    syncing.current = true;
    try {
      const result = await syncVault(v);
      setSync({ at: new Date() });
      if (result.received) await reload();
    } catch (err) {
      setSync({ error: String(err) });
    } finally {
      syncing.current = false;
    }
  }, [reload]);

  useEffect(() => {
    if (!vault?.shared) return;
    void syncNow();
    const timer = setInterval(() => void syncNow(), SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [vault?.shared, vault?.dir, syncNow]);

  // Opening a document (from a tab, a banner or a link) moves to its tab.
  useEffect(() => {
    const doc = vault?.docs.find((d) => d.rel === selected);
    if (!doc) return;
    setTab(tabOf(doc.kind));
    lastInTab.current.set(tabOf(doc.kind), doc.rel);
  }, [selected, vault]);

  // Close the context menu on any click, scroll or Escape.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  const waiting = vault?.docs.filter((d) => d.kind === "change" && d.data.status === "proposed") ?? [];
  useEffect(() => {
    document.title = waiting.length ? `Charter (${waiting.length} waiting)` : "Charter";
  }, [waiting.length]);

  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  async function pickFolder(title = "Open project folder") {
    if (!(await confirmLeave())) return;
    const path = await open({ directory: true, title });
    if (typeof path === "string") await load(path);
  }

  /**
   * Apply an edit. Change requests (topic picker) and explicit actions save at once;
   * everything else stays unsaved until Save (REQ-022-kgr).
   */
  function update(rel: string, patch: { data?: Meta; body?: string }, saveNow = false) {
    const v = vaultRef.current;
    if (!v) return;
    const docs = v.docs.map((d) =>
      d.rel === rel ? { ...d, data: patch.data ? { ...d.data, ...patch.data } : d.data, body: patch.body ?? d.body } : d,
    );
    const next = { ...v, docs };
    vaultRef.current = next;
    setVault(next);
    const doc = docs.find((d) => d.rel === rel);
    if (doc && (saveNow || doc.kind === "change")) {
      void writeDoc(next, doc);
    } else {
      setDirty((c) => new Set(c).add(rel));
    }
  }

  async function writeDoc(v: Vault, doc: Doc) {
    try {
      await saveDoc(v, doc);
      setDirty((c) => {
        const n = new Set(c);
        n.delete(doc.rel);
        return n;
      });
      dirtyRef.current = new Set([...dirtyRef.current].filter((r) => r !== doc.rel));
      // Saving is what developers' agents see: push straight away in a shared vault.
      void syncNow();
    } catch (e) {
      setError(`Save failed: ${e}`);
    }
  }

  async function save(rel: string | null = selectedRef.current) {
    const v = vaultRef.current;
    const doc = v?.docs.find((d) => d.rel === rel);
    if (v && doc && dirtyRef.current.has(doc.rel)) await writeDoc(v, doc);
  }

  async function discard(rel: string) {
    dirtyRef.current = new Set([...dirtyRef.current].filter((r) => r !== rel));
    setDirty((c) => {
      const n = new Set(c);
      n.delete(rel);
      return n;
    });
    if (vaultRef.current) await load(vaultRef.current.project, true);
    setGeneration((g) => g + 1);
  }

  /** Before leaving a document with unsaved edits: Save, Discard or Cancel. Returns false on Cancel. */
  async function confirmLeave(): Promise<boolean> {
    const rel = selectedRef.current;
    if (!rel || !dirtyRef.current.has(rel)) return true;
    const doc = vaultRef.current?.docs.find((d) => d.rel === rel);
    const answer = await message(`${doc ? `${doc.data.id ?? ""} "${label(doc)}"`.trim() : "This document"} has unsaved changes.`, {
      title: "Unsaved changes",
      kind: "warning",
      buttons: { yes: "Save", no: "Discard", cancel: "Cancel" },
    });
    if (answer === "Yes" || answer === "Save") {
      await save(rel);
      return true;
    }
    if (answer === "No" || answer === "Discard") {
      await discard(rel);
      return true;
    }
    return false;
  }

  /** Open a document, asking first if the current one has unsaved edits. */
  async function go(rel: string | null) {
    if (rel === selectedRef.current) return;
    if (await confirmLeave()) setSelected(rel);
  }

  // Ctrl+S / Cmd+S saves the open document.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /** Create: set up everything, then open the new project and show what was done. */
  async function createProject(project: string, name: string) {
    try {
      setError(null);
      // The AI connection uses the server bundled with the app (REQ-028-vtg); it needs Node.js.
      const server = await aiServer();
      const result = await setupProject(project, name, server.nodeOk ? server.path : undefined);
      setMissing(null);
      await load(project);
      setGeneration((g) => g + 1);
      setSetupSummary({ project, ...result, problem: server.nodeProblem });
    } catch (err) {
      setError(String(err));
    }
  }

  async function setUpAiConnection(project: string) {
    try {
      const server = await aiServer();
      if (!server.nodeOk) {
        setSetupSummary((s) => (s ? { ...s, problem: server.nodeProblem } : s));
        return;
      }
      const steps = await connectAi(project, server.path);
      setSetupSummary((s) => ({ project, steps: [...(s?.project === project ? s.steps : []), ...steps], aiConnected: true }));
    } catch (err) {
      setError(String(err));
    }
  }

  useEffect(() => {
    intakeStatus().then(setIntakeConn, () => undefined);
  }, []);

  // Checked every 5 seconds.
  useEffect(() => {
    const dir = vault?.dir;
    if (!dir) {
      setAgents([]);
      return;
    }
    const check = () => void invoke<string[]>("connected_agents", { dir }).then(setAgents, () => setAgents([]));
    check();
    const timer = setInterval(check, 5000);
    return () => clearInterval(timer);
  }, [vault?.dir]);

  const checkIntake = useCallback(
    async (quiet = false) => {
      const v = vaultRef.current;
      if (!v || !v.watch.length) return;
      setChecking(true);
      try {
        const added = await intakeCheck(v);
        if (added > 0) {
          if (v.shared) await syncNow();
          await load(v.project, true);
        }
      } catch (err) {
        if (!quiet) setError(String(err));
      } finally {
        setChecking(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [load, syncNow],
  );

  // Every 5 minutes while the app is open, plus once when the project opens.
  useEffect(() => {
    if (!intakeConn.connected || !vault?.watch.length) return;
    void checkIntake(true);
    const timer = setInterval(() => void checkIntake(true), INTAKE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [intakeConn.connected, vault?.project, vault?.watch.length, checkIntake]);

  async function classify() {
    const v = vaultRef.current;
    if (!v || classifying) return;
    setClassifying(true);
    setClassifyOutput([]);
    if (tab === "intake") setSelected(INTAKE_SETTINGS);
    const stop = await listen<string>("classify-output", (e) => setClassifyOutput((o) => [...o, e.payload]));
    try {
      const code = await runClassify(v, classifyCommand);
      setClassifyOutput((o) => [...o, code === 0 ? "Done." : `The AI command exited with code ${code}.`]);
    } catch (err) {
      setClassifyOutput((o) => [...o, String(err)]);
    } finally {
      stop();
      setClassifying(false);
      if (v.shared) await syncNow();
      await load(v.project, true);
    }
  }

  async function removeEntry(doc: Doc) {
    const v = vaultRef.current;
    if (!v) return;
    if (doc.kind === "topic" && v.docs.some((d) => d.kind === "requirement" && d.data.topic === doc.data.id)) {
      setError(`"${label(doc)}" still has requirements. Move them to another topic first.`);
      return;
    }
    if (doc.kind === "topic" && v.docs.some((d) => d.kind === "topic" && d.data.parent === doc.data.id)) {
      setError(`"${label(doc)}" still has sub-topics. Remove or move them first.`);
      return;
    }
    const name = `${doc.data.id ?? ""} "${label(doc)}"`.trim();
    const inScope = doc.kind === "requirement" && (doc.data.status === "approved" || doc.data.status === "done");
    const ok = await ask(
      [
        `Remove ${name}? Its file is deleted.`,
        inScope ? "It is approved, so this also takes it out of scope." : "",
        v.shared ? "It is removed for your teammates too." : "",
      ]
        .filter(Boolean)
        .join(" "),
      { title: "Remove entry", kind: "warning", okLabel: "Remove", cancelLabel: "Cancel" },
    );
    if (ok) await run(() => removeDoc(v, doc));
  }

  async function run(action: () => Promise<string | void>) {
    if (!vault) return;
    try {
      if (!(await confirmLeave())) return;
      const select = await action();
      await load(vault.project);
      if (select) setSelected(select);
      setGeneration((g) => g + 1);
      void syncNow();
    } catch (err) {
      setError(String(err));
    }
  }

  // Open… on a folder without a vault: set up Charter there (REQ-024-imh). Cancel returns to the open project.
  if (vault && missing) {
    return (
      <div className="welcome">
        <h1>Charter</h1>
        <CreateVault
          project={missing}
          onCreate={(name) => createProject(missing, name)}
          onCancel={() => {
            setMissing(null);
            setError(null);
          }}
        />
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  if (!vault && !missing) {
    return (
      <Home
        onNew={() => void pickFolder("New project: choose a folder for it")}
        onOpen={() => void pickFolder()}
        onOpenProject={(project) => void load(project)}
        error={error}
        join={
          <JoinVault
            onJoin={async (url, parent) => {
              try {
                const name = url.replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/, "") || "project";
                await load(await joinVault(url, `${parent.replace(/\/+$/, "")}/${name}`));
              } catch (err) {
                setError(String(err));
              }
            }}
          />
        }
      />
    );
  }

  if (!vault) {
    // A folder without a vault was chosen from the home screen: set it up.
    const folder = missing ?? "";
    return (
      <div className="welcome">
        <h1>Charter</h1>
        <CreateVault
          project={folder}
          onCreate={(name) => createProject(folder, name)}
          onCancel={() => setMissing(null)}
        />
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  const doc = vault.docs.find((d) => d.rel === selected && tabOf(d.kind) === tab && d.kind !== "topic") ?? null;
  const proposed = waiting.length;
  const intakeWaiting = vault.docs.filter((d) => d.kind === "intake" && d.data.status === "waiting").length;
  const bugsOpen = vault.docs.filter((d) => d.kind === "bug" && d.data.status !== "fixed").length;
  const jump = (id: string) => void go(vault.docs.find((d) => d.data.id === id)?.rel ?? selected);
  const isList = tab === "requirement" || tab === "intake" || tab === "bugs";

  async function openTab(next: Tab) {
    if (!(await confirmLeave())) return;
    setTab(next);
    const docs = vault!.docs.filter((d) => tabOf(d.kind) === next && d.kind !== "topic");
    const last = lastInTab.current.get(next);
    if (next === "intake") {
      // The settings panel until an email is picked; also when there's nothing waiting.
      const pick = docs.find((d) => d.rel === last && d.data.status === "waiting") ?? docs.find((d) => d.data.status === "waiting");
      setSelected(pick?.rel ?? INTAKE_SETTINGS);
      return;
    }
    setSelected(docs.find((d) => d.rel === last)?.rel ?? docs[0]?.rel ?? null);
  }

  return (
    <div className="app">
      <header className="topbar">
        {/* The app's icon at the left end of the header bar (REQ-030-mvr). */}
        <img className="app-icon" src={appIcon} alt="Charter" width={22} height={22} />
        <div className="project" title={vault.project}>
          <strong>{vault.name}</strong>
        </div>
        <nav className="tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.tab}
              type="button"
              role="tab"
              aria-selected={tab === t.tab}
              className={`tab ${tab === t.tab ? "active" : ""}`}
              onClick={() => void openTab(t.tab)}
            >
              {t.label}
              {t.tab === "requirement" && proposed > 0 && <span className="count">{proposed}</span>}
              {t.tab === "intake" && intakeWaiting > 0 && <span className="count">{intakeWaiting}</span>}
              {t.tab === "bugs" && bugsOpen > 0 && <span className="count">{bugsOpen}</span>}
            </button>
          ))}
        </nav>
        <div className="actions">
          {agents.length === 0 ? (
            // Opens a terminal in the project folder (REQ-033-jxy).
            <button
              type="button"
              className="ai-status small muted link"
              title={`No AI agent is running for this project on this computer. Click to open a terminal in ${vault.project}`}
              onClick={() =>
                void invoke("open_terminal", { project: vault.project }).catch((e) =>
                  message(String(e), { title: "Could not open a terminal", kind: "warning" }),
                )
              }
            >
              <span className="dot" aria-hidden="true" />
              No AI connected
            </button>
          ) : (
            <span className="ai-status small on" title={`Connected: ${agents.join(", ")}`}>
              <span className="dot" aria-hidden="true" />
              {agents.length === 1 ? "AI connected" : `${agents.length} AI agents connected`}
            </span>
          )}
          <span className={`sync small ${sync.error ? "error" : "muted"}`} title={sync.error ?? vault.project}>
            {vault.shared
              ? sync.error
                ? "Sync failed"
                : `${vault.identity}${sync.at ? ` · synced ${sync.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}`
              : "Local only"}
          </span>
          <button type="button" onClick={() => void pickFolder()}>
            Open…
          </button>
          <button type="button" onClick={() => void (vault.shared ? syncNow() : reload())}>
            {vault.shared ? "Sync" : "Reload"}
          </button>
          {vault.shared && !vault.published && (
            <button
              type="button"
              title="Push this project's 'charter' branch so teammates can join"
              onClick={async () => {
                try {
                  setNotice(null);
                  const done = await publishVault(vault);
                  await load(vault.project, true);
                  setSetupSummary({ project: vault.project, steps: [done], aiConnected: true });
                } catch (err) {
                  setError(String(err));
                }
              }}
            >
              Share…
            </button>
          )}
          {!vault.shared && vault.canShare && (
            <button
              type="button"
              title="Move the vault to its own git branch so teammates can join"
              onClick={async () => {
                const ok = await ask(
                  "Charter will move .charter/ onto its own 'charter' branch, stop tracking it on your code branch " +
                    "(staged, not committed), and push the branch to origin. Your code and uncommitted work are not touched.",
                  { title: "Share this vault with your team?", kind: "info", okLabel: "Share", cancelLabel: "Cancel" },
                );
                if (ok) await run(async () => setNotice(await shareVault(vault)));
              }}
            >
              Share…
            </button>
          )}
        </div>
      </header>

      <div className={`body ${isList ? "with-list" : ""}`}>
        {isList && (
          <aside className="list">
            {tab === "intake" && (
              <IntakeList
                vault={vault}
                selected={selected}
                onSelect={(rel) => void go(rel)}
                connected={intakeConn.connected}
                checking={checking}
                classifying={classifying}
                onCheck={() => void checkIntake()}
                onClassify={() => void classify()}
              />
            )}
            {tab === "bugs" && (
              <BugList
                vault={vault}
                selected={selected}
                onSelect={(rel) => void go(rel)}
                onMenu={(d, x, y) => setMenu({ doc: d, x, y })}
                onAdd={() => run(async () => (await createItem(vault, "bug")).rel)}
              />
            )}
            {tab === "requirement" && (
              <RequirementList
                key={vault.project}
                vault={vault}
                selected={selected}
                onSelect={(rel) => void go(rel)}
                onMenu={(d, x, y) => setMenu({ doc: d, x, y })}
                onAdd={() => run(async () => (await createItem(vault, "requirement")).rel)}
                onAddExclusion={() => run(async () => (await createItem(vault, "exclusion")).rel)}
                renaming={renaming}
                onRename={(rel, title) => {
                  setRenaming(null);
                  if (title.trim()) update(rel, { data: { title: title.trim() } }, true);
                }}
              />
            )}
          </aside>
        )}

        <main className="editor">
          {notice && (
            <div className="banner" onClick={() => setNotice(null)}>
              <strong>Vault shared.</strong> Teammates can join with this repo's URL.
              {notice.map((n) => (
                <div key={n} className="small">
                  {n}
                </div>
              ))}
            </div>
          )}
          {setupSummary && setupSummary.project === vault.project && (
            <div className="banner setup-summary">
              <strong>Project set up.</strong>
              <ul>
                {setupSummary.steps.map((st) => (
                  <li key={st} className="small">
                    {st}
                  </li>
                ))}
              </ul>
              {!setupSummary.aiConnected && (
                <div className="row">
                  <span className="small unsaved">
                    The AI connection is not set up yet.{setupSummary.problem ? ` ${setupSummary.problem}` : ""}
                  </span>
                  <button type="button" className="primary" onClick={() => void setUpAiConnection(setupSummary.project)}>
                    Set up AI connection
                  </button>
                </div>
              )}
              <button type="button" className="small" onClick={() => setSetupSummary(null)}>
                Dismiss
              </button>
            </div>
          )}
          {proposed > 0 && doc?.kind !== "change" && (
            <button type="button" className="banner attention" onClick={() => void go(waiting[0].rel)}>
              {proposed === 1 ? "1 change request needs" : `${proposed} change requests need`} your approval:{" "}
              <strong>{label(waiting[0])}</strong>
            </button>
          )}
          {error && (
            <p className="error" onClick={() => setError(null)}>
              {error}
            </p>
          )}
          {tab === "intake" && (!doc || selected === INTAKE_SETTINGS) ? (
            <IntakeSettings
              vault={vault}
              connection={intakeConn}
              onConnect={async (email, password) => {
                try {
                  setError(null);
                  setIntakeConn(await intakeConnect(email, password));
                } catch (err) {
                  setError(String(err));
                }
              }}
              onDisconnect={async () => {
                await intakeDisconnect();
                setIntakeConn({ connected: false });
              }}
              onSaveWatch={(watch) => run(() => saveWatch(vault, watch))}
              command={classifyCommand}
              onCommand={(c) => {
                setClassifyCommand(c);
                storage((s) => s.setItem(CLASSIFY_COMMAND, c));
              }}
              output={classifyOutput}
              classifying={classifying}
            />
          ) : doc?.kind === "intake" ? (
            <IntakeView key={doc.rel} doc={doc} onJump={jump} />
          ) : doc?.kind === "bug" ? (
            <>
              <BugHeader
                key={doc.rel}
                doc={doc}
                onChange={(data) => update(doc.rel, { data })}
                onJump={jump}
                saveBar={<SaveBar dirty={dirty.has(doc.rel)} onSave={() => void save(doc.rel)} />}
              />
              <Editor key={`${doc.rel}:${generation}`} value={doc.body} onChange={(body) => update(doc.rel, { body })} />
            </>
          ) : doc ? (
            <>
              <Header
                key={doc.rel}
                doc={doc}
                topics={topicsInOrder(vault).map((tp) => ({ id: String(tp.data.id), label: topicPath(vault, tp) }))}
                topicLabel={(id) => {
                  const tp = topicsOf(vault).find((x) => x.data.id === id);
                  return tp ? topicPath(vault, tp) : id;
                }}
                onCreateTopic={async (title) => {
                  try {
                    const topic = await createTopic(vault, title);
                    update(doc.rel, { data: { topic: topic.data.id } });
                  } catch (err) {
                    setError(String(err));
                  }
                }}
                onChange={(data) => update(doc.rel, { data })}
                onApprove={() => run(async () => (await approveChange(vault, doc)).rel)}
                onReject={() => run(() => rejectChange(vault, doc))}
                onAsk={(question) => run(() => askQuestion(vault, doc, question))}
                onJump={(id) => void go(vault.docs.find((d) => d.data.id === id)?.rel ?? selected)}
                dirty={dirty.has(doc.rel)}
                onSave={() => void save(doc.rel)}
              />
              <Editor key={`${doc.rel}:${generation}`} value={doc.body} onChange={(body) => update(doc.rel, { body })} />
            </>
          ) : (
            <p className="muted">{isList ? "Select an entry from the list." : "This document doesn't exist yet."}</p>
          )}
        </main>
      </div>

      {menu && (
        <div
          className="context-menu"
          style={{ left: Math.min(menu.x, window.innerWidth - 176), top: Math.min(menu.y, window.innerHeight - 120) }}
          role="menu"
        >
          {menu.doc.kind === "topic" && !menu.doc.data.parent && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const parent = menu.doc;
                setMenu(null);
                void run(async () => {
                  const sub = await createTopic(vault, "New sub-topic", "", String(parent.data.id));
                  setRenaming(sub.rel);
                });
              }}
            >
              New sub-topic
            </button>
          )}
          {menu.doc.kind === "topic" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                setRenaming(menu.doc.rel);
              }}
            >
              {menu.doc.data.parent ? "Rename sub-topic" : "Rename topic"}
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="danger"
            onClick={() => {
              setMenu(null);
              void removeEntry(menu.doc);
            }}
          >
            Remove {menu.doc.data.id}
          </button>
        </div>
      )}
    </div>
  );
}

function Header(props: {
  doc: Doc;
  topics: { id: string; label: string }[];
  topicLabel: (id: string) => string;
  onCreateTopic: (title: string) => void;
  onChange: (data: Meta) => void;
  onApprove: () => void;
  onReject: () => void;
  onAsk: (question: string) => void;
  onJump: (id: string) => void;
  dirty: boolean;
  onSave: () => void;
}) {
  const { doc } = props;
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState("");
  if (doc.kind === "prd" || doc.kind === "brd") {
    return (
      <div className="row doc-title-row">
        <h1 className="doc-title">{doc.kind === "prd" ? "Product requirements" : "Business requirements"}</h1>
        <SaveBar dirty={props.dirty} onSave={props.onSave} />
      </div>
    );
  }
  return (
    <div className={`doc-header kind-${doc.kind}`}>
      <div className="row">
        <span className="id">{doc.data.id}</span>
        <input
          className="title-input"
          value={doc.data.title ?? ""}
          readOnly={doc.kind === "change"}
          onChange={(e) => props.onChange({ title: e.target.value })}
        />
        {doc.kind !== "change" && <SaveBar dirty={props.dirty} onSave={props.onSave} />}
      </div>
      {doc.kind === "requirement" && (
        <div className="row meta">
          <label>
            Status
            <select value={doc.data.status ?? "draft"} onChange={(e) => props.onChange({ status: e.target.value })}>
              {REQUIREMENT_STATUSES.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
          <label>
            Priority
            <select
              value={String(doc.data.priority ?? "should")}
              onChange={(e) => props.onChange({ priority: e.target.value })}
            >
              {PRIORITIES.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
          <TopicPicker
            topics={props.topics}
            value={typeof doc.data.topic === "string" ? doc.data.topic : ""}
            allowUnfiled
            onPick={(topic) => props.onChange({ topic: topic || undefined })}
            onNew={props.onCreateTopic}
          />
          {doc.data.status !== "approved" && doc.data.status !== "done" && (
            <span className="muted small">Not in scope until approved.</span>
          )}
        </div>
      )}
      {doc.kind === "requirement" && typeof doc.data.source === "string" && (
        <p className="audit muted small">
          {doc.data.requested_by ? `Requested by ${String(doc.data.requested_by)}` : "Requested"}
          {doc.data.requested_at ? ` on ${String(doc.data.requested_at).slice(0, 10)}` : ""}
          {doc.data.approved_by || doc.data.approved_at ? " · approved" : ""}
          {doc.data.approved_by ? ` by ${String(doc.data.approved_by)}` : ""}
          {doc.data.approved_at ? ` on ${String(doc.data.approved_at).slice(0, 10)}` : ""}
          {" · "}
          <button type="button" className="link" onClick={() => props.onJump(doc.data.source as string)}>
            from {doc.data.source}
          </button>
          {Number(doc.data.revision) > 1 ? ` · revision ${doc.data.revision}` : ""}
        </p>
      )}
      {doc.kind === "change" && (
        <div className="row meta">
          <span className={`status ${doc.data.status}`}>{statusLabel(doc.data.status)}</span>
          <span className="muted small">
            requested by {String(doc.data.requested_by ?? "unknown")}
            {doc.data.created ? ` · ${String(doc.data.created).slice(0, 10)}` : ""}
            {Number(doc.data.revision) > 1 ? ` · revision ${doc.data.revision}` : ""}
          </span>
          {(doc.data.status === "proposed" || doc.data.status === "needs_info") && (
            <>
              <TopicPicker
                topics={props.topics}
                value={typeof doc.data.topic === "string" ? doc.data.topic : ""}
                proposedNew={(() => {
                  const nt = doc.data.new_topic as { title?: string; parent?: string } | undefined;
                  if (!nt?.title) return undefined;
                  return nt.parent ? `${props.topicLabel(nt.parent)} › ${nt.title}` : nt.title;
                })()}
                onPick={(topic) => props.onChange({ topic, new_topic: undefined })}
                onNew={(title) => props.onChange({ topic: undefined, new_topic: { title, description: "" } })}
              />
              <button type="button" className="primary" onClick={props.onApprove}>
                Approve and add to scope
              </button>
              <button type="button" onClick={props.onReject}>
                Reject
              </button>
              {doc.data.status === "proposed" && !asking && (
                <button type="button" onClick={() => setAsking(true)}>
                  Ask a question
                </button>
              )}
            </>
          )}
          {typeof doc.data.requirement === "string" && (
            <button type="button" className="link" onClick={() => props.onJump(doc.data.requirement as string)}>
              became {doc.data.requirement}
            </button>
          )}
        </div>
      )}
      {doc.kind === "change" && asking && (
        <div className="ask">
          <textarea
            autoFocus
            rows={3}
            value={question}
            placeholder="What do you need the requester to clarify?"
            onChange={(e) => setQuestion(e.target.value)}
          />
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={!question.trim()}
              onClick={() => {
                props.onAsk(question.trim());
                setQuestion("");
                setAsking(false);
              }}
            >
              Send question
            </button>
            <button type="button" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {(doc.kind === "change" || doc.kind === "requirement") && questionsOf(doc).length > 0 && (
        <ol className="thread">
          {questionsOf(doc).map((q) => (
            <li key={q.asked_at}>
              <div>
                <span className="muted small">{q.asked_by} asked</span>
                <p>{q.question}</p>
              </div>
              {q.answer ? (
                <div className="answer">
                  <span className="muted small">{q.answered_by} answered</span>
                  <p>{q.answer}</p>
                </div>
              ) : (
                <p className="muted small">Waiting for {String(doc.data.requested_by ?? "the requester")} to answer.</p>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Save state and button for an open document (REQ-022-kgr). */
function SaveBar(props: { dirty: boolean; onSave: () => void }) {
  return (
    <span className="savebar">
      <span className={props.dirty ? "unsaved small" : "muted small"}>{props.dirty ? "Unsaved changes" : "Saved"}</span>
      <button type="button" className="primary" disabled={!props.dirty} onClick={props.onSave} title="Save (Ctrl+S)">
        Save
      </button>
    </span>
  );
}

function statusLabel(status: unknown) {
  return status === "needs_info" ? "needs info" : String(status ?? "");
}

function CreateVault(props: { project: string; onCreate: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(props.project.split("/").filter(Boolean).pop() ?? "My project");
  return (
    <div className="create">
      <h2>Set up Charter</h2>
      <p>
        <strong>{props.project}</strong> has no Charter vault yet.
      </p>
      <label>
        Project name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="row">
        <button className="primary" type="button" disabled={!name.trim()} onClick={() => props.onCreate(name.trim())}>
          Create
        </button>
        <button type="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function JoinVault(props: { onJoin: (url: string, parent: string) => void }) {
  const [openForm, setOpenForm] = useState(false);
  const [url, setUrl] = useState("");
  if (!openForm) {
    return (
      <button type="button" onClick={() => setOpenForm(true)}>
        Join a shared project
      </button>
    );
  }
  return (
    <div className="create">
      <label>
        Repository URL
        <input
          value={url}
          placeholder="https://github.com/team/project.git"
          onChange={(e) => setUrl(e.target.value)}
        />
      </label>
      <p className="muted small">Only the project's Charter vault is downloaded, not its code.</p>
      <div className="row">
        <button
          className="primary"
          type="button"
          disabled={!url.trim()}
          onClick={async () => {
            const parent = await open({ directory: true, title: "Choose where to put the project" });
            if (typeof parent === "string") props.onJoin(url.trim(), parent);
          }}
        >
          Choose folder and join
        </button>
        <button type="button" onClick={() => setOpenForm(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Topic selector. Choosing "New topic…" asks for a title inline. */
function TopicPicker(props: {
  topics: { id: string; label: string }[];
  value: string;
  /** Title of a new topic a change request proposes (created on approval). */
  proposedNew?: string;
  allowUnfiled?: boolean;
  onPick: (topicId: string) => void;
  onNew: (title: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  if (creating) {
    return (
      <span className="row topic-new">
        <input
          autoFocus
          value={title}
          placeholder="New topic title"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && title.trim()) {
              props.onNew(title.trim());
              setCreating(false);
              setTitle("");
            }
            if (e.key === "Escape") setCreating(false);
          }}
        />
        <button
          type="button"
          disabled={!title.trim()}
          onClick={() => {
            props.onNew(title.trim());
            setCreating(false);
            setTitle("");
          }}
        >
          Add
        </button>
      </span>
    );
  }
  const value = props.value || (props.proposedNew ? "__proposed" : "");
  return (
    <label>
      Topic
      <select
        value={value}
        onChange={(e) => {
          if (e.target.value === "__create") setCreating(true);
          else if (e.target.value !== "__proposed") props.onPick(e.target.value);
        }}
      >
        {(props.allowUnfiled || (!props.value && !props.proposedNew)) && <option value="">Unfiled</option>}
        {props.proposedNew && <option value="__proposed">New: {props.proposedNew}</option>}
        {props.topics.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
        <option value="__create">New topic…</option>
      </select>
    </label>
  );
}

function EntryItem(props: { doc: Doc; selected: boolean; onSelect: () => void; onMenu?: (x: number, y: number) => void }) {
  const d = props.doc;
  return (
    <button
      type="button"
      className={`item kind-${d.kind} ${props.selected ? "active" : ""}`}
      onClick={props.onSelect}
      onContextMenu={(e) => {
        if (!props.onMenu) return;
        e.preventDefault();
        props.onMenu(e.clientX, e.clientY);
      }}
    >
      {d.data.id && <span className="id">{d.data.id}</span>}
      <span className="title">{label(d)}</span>
      {d.kind !== "exclusion" && d.data.status && <span className={`status ${d.data.status}`}>{statusLabel(d.data.status)}</span>}
    </button>
  );
}

/** Requirements grouped under collapsible topic headings, with search. */
function RequirementList(props: {
  vault: Vault;
  selected: string | null;
  onSelect: (rel: string) => void;
  onMenu: (doc: Doc, x: number, y: number) => void;
  onAdd: () => void;
  onAddExclusion: () => void;
  renaming: string | null;
  onRename: (rel: string, title: string) => void;
}) {
  const [query, setQuery] = useState("");
  // Groups the user has toggled away from their default. Only Change requests starts expanded (REQ-017-jok).
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const topics = topicsOf(props.vault);
  const requirements = props.vault.docs.filter((d) => d.kind === "requirement");
  const known = new Set(topics.map((t) => String(t.data.id)));
  const q = query.trim().toLowerCase();
  const matches = (d: Doc) => !q || `${d.data.id ?? ""} ${label(d)}`.toLowerCase().includes(q);

  const isOpen = (d: Doc) => d.data.status === "proposed" || d.data.status === "needs_info";
  // Open change requests first, decided ones after; newest id first within each.
  // Approved requests leave the list; their audit trail lives on the requirement (REQ-018-uiy).
  const changes = props.vault.docs
    .filter((d) => d.kind === "change" && d.data.status !== "approved")
    .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || String(b.data.id).localeCompare(String(a.data.id)));
  const waitingCount = changes.filter(isOpen).length;

  type Group = {
    key: string;
    topic: Doc | null;
    title: string;
    note?: string;
    all: Doc[];
    always: boolean;
    onAdd?: () => void;
    children?: Group[];
  };
  const topicGroup = (t: Doc): Group => ({
    key: t.rel,
    topic: t,
    title: label(t),
    all: requirements.filter((r) => r.data.topic === t.data.id),
    always: true,
    // Sub-topics nest one level under their topic (REQ-019-y0s).
    children: t.data.parent ? undefined : topics.filter((s) => s.data.parent === t.data.id).map(topicGroup),
  });
  const groups: Group[] = [
    // Change requests are always first.
    { key: "__changes", topic: null, title: "Change requests", note: waitingCount ? `${waitingCount} waiting` : undefined, all: changes, always: true },
    ...topics.filter((t) => !t.data.parent).map(topicGroup),
    {
      key: "__unfiled",
      topic: null,
      title: "Unfiled",
      all: requirements.filter((r) => typeof r.data.topic !== "string" || !known.has(r.data.topic)),
      always: false,
    },
    // Out of scope is a default topic: always present, not renamable or removable.
    {
      key: "__oos",
      topic: null,
      title: "Out of scope",
      all: props.vault.docs.filter((d) => d.kind === "exclusion"),
      always: true,
      onAdd: props.onAddExclusion,
    },
  ];

  type Shown = Group & { shown: Doc[]; kids: Shown[]; total: number };
  const filterGroup = (g: Group, parentMatched = false): Shown | null => {
    const matched = parentMatched || g.title.toLowerCase().includes(q);
    const shown = matched ? g.all : g.all.filter(matches);
    const kids = (g.children ?? []).flatMap((c) => filterGroup(c, matched) ?? []);
    const total = shown.length + kids.reduce((n, k) => n + k.total, 0);
    // Empty groups stay visible when not searching if they are permanent or real topics (so they can be removed).
    if (total === 0 && !(!q && g.always)) return null;
    return { ...g, shown, kids, total };
  };
  const visible = groups.flatMap((g) => filterGroup(g) ?? []);

  const toggle = (key: string) =>
    setToggled((c) => {
      const next = new Set(c);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const renderGroup = (g: Shown, depth: number) => {
    const renamingChild = g.kids.some((k) => k.topic && k.topic.rel === props.renaming);
    const open = q !== "" || renamingChild || (g.key === "__changes") !== toggled.has(g.key);
    return (
      <div key={g.key} className={`topic depth-${depth} ${g.key === "__changes" ? "changes-group" : ""}`}>
        {g.topic && props.renaming === g.topic.rel ? (
          <input
            className="topic-rename"
            autoFocus
            defaultValue={g.title}
            onKeyDown={(e) => {
              if (e.key === "Enter") props.onRename(g.topic!.rel, e.currentTarget.value);
              if (e.key === "Escape") props.onRename(g.topic!.rel, "");
            }}
            onBlur={(e) => props.onRename(g.topic!.rel, e.currentTarget.value)}
          />
        ) : (
          <div className="topic-row">
            <button
              type="button"
              className="topic-heading"
              aria-expanded={open}
              onClick={() => toggle(g.key)}
              onContextMenu={(e) => {
                if (!g.topic) return;
                e.preventDefault();
                props.onMenu(g.topic, e.clientX, e.clientY);
              }}
            >
              <span className="caret">{open ? "▾" : "▸"}</span>
              <span className="title">{g.title}</span>
              <span className="muted small">{g.note ?? g.total}</span>
            </button>
            {g.onAdd && (
              <button type="button" className="add" title="New exclusion" onClick={g.onAdd}>
                +
              </button>
            )}
          </div>
        )}
        {open && g.total === 0 && (
          <p className="muted small empty-group">
            {g.key === "__changes" ? "None yet. AI assistants file these for out-of-scope work." : "Empty."}
          </p>
        )}
        {open && g.kids.map((k) => renderGroup(k, depth + 1))}
        {open &&
          g.shown.map((d) => (
            <EntryItem
              key={d.rel}
              doc={d}
              selected={d.rel === props.selected}
              onSelect={() => props.onSelect(d.rel)}
              onMenu={(x, y) => props.onMenu(d, x, y)}
            />
          ))}
      </div>
    );
  };

  return (
    <section>
      <h2>
        Requirements
        <button type="button" className="add" title="New requirement" onClick={props.onAdd}>
          +
        </button>
      </h2>
      <input
        className="search"
        type="search"
        placeholder="Search requirements, change requests, topics"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {visible.length === 0 && <p className="muted small">No matches.</p>}
      {visible.map((g) => renderGroup(g, 0))}
    </section>
  );
}
