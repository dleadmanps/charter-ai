import { useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Editor } from "./Editor";
import {
  approveChange,
  createItem,
  createVault,
  NoVaultError,
  openVault,
  PRIORITIES,
  rejectChange,
  REQUIREMENT_STATUSES,
  saveDoc,
  type Doc,
  type DocKind,
  type Meta,
  type Vault,
} from "./vault";

const LAST_PROJECT = "charter.lastProject";
const SAVE_DELAY_MS = 400;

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
  const pending = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const vaultRef = useRef(vault);
  vaultRef.current = vault;

  const load = useCallback(async (path: string, quiet = false) => {
    try {
      const v = await openVault(path);
      setVault(v);
      setMissing(null);
      setError(null);
      setSelected((s) => (s && v.docs.some((d) => d.rel === s) ? s : (v.docs[0]?.rel ?? null)));
      storage((s) => s.setItem(LAST_PROJECT, v.project));
      return v;
    } catch (err) {
      if (quiet) return null;
      if (err instanceof NoVaultError) setMissing(path);
      else setError(String(err instanceof Error ? err.message : err));
      return null;
    }
  }, []);

  useEffect(() => {
    const last = storage((s) => s.getItem(LAST_PROJECT));
    if (last) void load(last, true);
  }, [load]);

  // Pick up change requests the AI assistant wrote while the window was in the background.
  const reload = useCallback(async () => {
    const current = vaultRef.current;
    if (!current || pending.current.size > 0) return;
    const before = new Map(current.docs.map((d) => [d.rel, d.body + JSON.stringify(d.data)]));
    const next = await load(current.project, true);
    if (next?.docs.some((d) => before.get(d.rel) !== d.body + JSON.stringify(d.data))) {
      setGeneration((g) => g + 1);
    }
  }, [load]);

  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  async function pickFolder() {
    await flush();
    const path = await open({ directory: true, title: "Open project folder" });
    if (typeof path === "string") await load(path);
  }

  function update(rel: string, patch: { data?: Meta; body?: string }) {
    setVault((v) => {
      if (!v) return v;
      const docs = v.docs.map((d) =>
        d.rel === rel ? { ...d, data: patch.data ? { ...d.data, ...patch.data } : d.data, body: patch.body ?? d.body } : d,
      );
      const next = { ...v, docs };
      clearTimeout(pending.current.get(rel));
      pending.current.set(
        rel,
        setTimeout(() => {
          pending.current.delete(rel);
          const doc = docs.find((d) => d.rel === rel);
          if (doc) saveDoc(next, doc).catch((e) => setError(`Save failed: ${e}`));
        }, SAVE_DELAY_MS),
      );
      return next;
    });
  }

  /** Write any edits still waiting on the save debounce. */
  async function flush() {
    const v = vaultRef.current;
    const rels = [...pending.current.keys()];
    for (const rel of rels) clearTimeout(pending.current.get(rel));
    pending.current.clear();
    if (!v) return;
    await Promise.all(rels.map((rel) => v.docs.find((d) => d.rel === rel)).flatMap((d) => (d ? [saveDoc(v, d)] : [])));
  }

  async function run(action: () => Promise<string | void>) {
    if (!vault) return;
    try {
      await flush();
      const select = await action();
      await load(vault.project);
      if (select) setSelected(select);
      setGeneration((g) => g + 1);
    } catch (err) {
      setError(String(err));
    }
  }

  if (!vault) {
    return (
      <div className="welcome">
        <h1>Charter</h1>
        <p className="muted">Keep what you build inside what you agreed to build.</p>
        {missing ? (
          <CreateVault
            project={missing}
            onCreate={async (name) => {
              try {
                await createVault(missing, name);
                await load(missing);
              } catch (err) {
                setError(String(err));
              }
            }}
            onCancel={() => setMissing(null)}
          />
        ) : (
          <button className="primary" type="button" onClick={pickFolder}>
            Open project folder
          </button>
        )}
        {error && <p className="error">{error}</p>}
      </div>
    );
  }

  const doc = vault.docs.find((d) => d.rel === selected) ?? null;
  const proposed = vault.docs.filter((d) => d.kind === "change" && d.data.status === "proposed").length;

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="project">
          <strong>{vault.name}</strong>
          <span className="muted path" title={vault.project}>
            {vault.project}
          </span>
        </div>
        <div className="toolbar">
          <button type="button" onClick={pickFolder}>
            Open…
          </button>
          <button type="button" onClick={() => void reload()}>
            Reload
          </button>
        </div>
        <Section title="Documents" vault={vault} kinds={["prd", "brd"]} selected={selected} onSelect={setSelected} />
        <Section
          title="Requirements"
          vault={vault}
          kinds={["requirement"]}
          selected={selected}
          onSelect={setSelected}
          onAdd={() => run(async () => (await createItem(vault, "requirement")).rel)}
        />
        <Section
          title="Out of scope"
          vault={vault}
          kinds={["exclusion"]}
          selected={selected}
          onSelect={setSelected}
          onAdd={() => run(async () => (await createItem(vault, "exclusion")).rel)}
        />
        <Section
          title={proposed ? `Change requests (${proposed} waiting)` : "Change requests"}
          vault={vault}
          kinds={["change"]}
          selected={selected}
          onSelect={setSelected}
          empty="None yet. The AI assistant files these when asked for out-of-scope work."
        />
      </aside>

      <main className="editor">
        {error && (
          <p className="error" onClick={() => setError(null)}>
            {error}
          </p>
        )}
        {doc ? (
          <>
            <Header
              doc={doc}
              onChange={(data) => update(doc.rel, { data })}
              onApprove={() => run(async () => (await approveChange(vault, doc)).rel)}
              onReject={() => run(() => rejectChange(vault, doc))}
              onJump={(id) => setSelected(vault.docs.find((d) => d.data.id === id)?.rel ?? selected)}
            />
            <Editor key={`${doc.rel}:${generation}`} value={doc.body} onChange={(body) => update(doc.rel, { body })} />
          </>
        ) : (
          <p className="muted">Select a document.</p>
        )}
      </main>
    </div>
  );
}

function Section(props: {
  title: string;
  vault: Vault;
  kinds: DocKind[];
  selected: string | null;
  onSelect: (rel: string) => void;
  onAdd?: () => void;
  empty?: string;
}) {
  const docs = props.vault.docs.filter((d) => props.kinds.includes(d.kind));
  return (
    <section>
      <h2>
        {props.title}
        {props.onAdd && (
          <button type="button" className="add" title="New" onClick={props.onAdd}>
            +
          </button>
        )}
      </h2>
      {docs.length === 0 && props.empty && <p className="muted small">{props.empty}</p>}
      {docs.map((d) => (
        <button
          key={d.rel}
          type="button"
          className={`item ${d.rel === props.selected ? "active" : ""}`}
          onClick={() => props.onSelect(d.rel)}
        >
          {d.data.id && <span className="id">{d.data.id}</span>}
          <span className="title">{label(d)}</span>
          {d.kind !== "exclusion" && d.data.status && (
            <span className={`status ${d.data.status}`}>{d.data.status}</span>
          )}
        </button>
      ))}
    </section>
  );
}

function Header(props: {
  doc: Doc;
  onChange: (data: Meta) => void;
  onApprove: () => void;
  onReject: () => void;
  onJump: (id: string) => void;
}) {
  const { doc } = props;
  if (doc.kind === "prd" || doc.kind === "brd") {
    return <h1 className="doc-title">{doc.kind === "prd" ? "Product requirements" : "Business requirements"}</h1>;
  }
  return (
    <div className="doc-header">
      <div className="row">
        <span className="id">{doc.data.id}</span>
        <input
          className="title-input"
          value={doc.data.title ?? ""}
          readOnly={doc.kind === "change"}
          onChange={(e) => props.onChange({ title: e.target.value })}
        />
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
          {doc.data.status !== "approved" && doc.data.status !== "done" && (
            <span className="muted small">Not in scope until approved.</span>
          )}
          {typeof doc.data.source === "string" && (
            <button type="button" className="link" onClick={() => props.onJump(doc.data.source as string)}>
              from {doc.data.source}
            </button>
          )}
        </div>
      )}
      {doc.kind === "change" && (
        <div className="row meta">
          <span className={`status ${doc.data.status}`}>{doc.data.status}</span>
          <span className="muted small">
            requested by {String(doc.data.requested_by ?? "unknown")}
            {doc.data.created ? ` · ${String(doc.data.created).slice(0, 10)}` : ""}
          </span>
          {doc.data.status === "proposed" && (
            <>
              <button type="button" className="primary" onClick={props.onApprove}>
                Approve and add to scope
              </button>
              <button type="button" onClick={props.onReject}>
                Reject
              </button>
            </>
          )}
          {typeof doc.data.requirement === "string" && (
            <button type="button" className="link" onClick={() => props.onJump(doc.data.requirement as string)}>
              became {doc.data.requirement}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function CreateVault(props: { project: string; onCreate: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(props.project.split("/").filter(Boolean).pop() ?? "My project");
  return (
    <div className="create">
      <p>
        <strong>{props.project}</strong> has no Charter vault yet.
      </p>
      <label>
        Project name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="row">
        <button className="primary" type="button" disabled={!name.trim()} onClick={() => props.onCreate(name.trim())}>
          Create vault
        </button>
        <button type="button" onClick={props.onCancel}>
          Choose another folder
        </button>
      </div>
    </div>
  );
}
