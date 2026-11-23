// Intake and Bugs tabs (REQ-029-f0w).
import { useState, type ReactNode } from "react";
import type { Doc, IntakeConnection, Meta, Vault } from "./vault";

/** Selection key for the Gmail and watch list panel (not a vault document). */
export const INTAKE_SETTINGS = "__intake_settings";

/** Default AI command: Claude Code, headless, limited to Charter's tools. */
export const DEFAULT_CLASSIFY_COMMAND =
  'claude -p "Classify every waiting Charter intake item: call charter_list_intake, then charter_classify_intake once per item, following Charter\'s rules. Do not change any files." --mcp-config .mcp.json --allowedTools "mcp__charter__*"';

const STATUS_LABEL: Record<string, string> = {
  waiting: "Waiting",
  change_request: "Change request",
  bug: "Bug",
  no_action: "No action",
};

function title(d: Doc) {
  return String(d.data.title ?? d.data.id ?? d.rel);
}

export function IntakeList(props: {
  vault: Vault;
  selected: string | null;
  onSelect: (rel: string) => void;
  connected: boolean;
  checking: boolean;
  classifying: boolean;
  onCheck: () => void;
  onClassify: () => void;
}) {
  const [showClassified, setShowClassified] = useState(false);
  const items = props.vault.docs.filter((d) => d.kind === "intake").sort((a, b) => String(b.data.date).localeCompare(String(a.data.date)));
  const waiting = items.filter((d) => d.data.status === "waiting");
  const classified = items.filter((d) => d.data.status !== "waiting");
  return (
    <div className="intake-list">
      <button
        type="button"
        className={`item settings-entry ${props.selected === INTAKE_SETTINGS ? "selected" : ""}`}
        onClick={() => props.onSelect(INTAKE_SETTINGS)}
      >
        <span className="title">Gmail &amp; watch list</span>
        <span className="small muted">{props.connected ? `Watching ${props.vault.watch.length}` : "Not connected"}</span>
      </button>
      <div className="row intake-actions">
        <button type="button" disabled={!props.connected || props.checking || !props.vault.watch.length} onClick={props.onCheck}>
          {props.checking ? "Checking…" : "Check now"}
        </button>
        <button type="button" className="primary" disabled={!waiting.length || props.classifying} onClick={props.onClassify}>
          {props.classifying ? "Classifying…" : "Classify with AI"}
        </button>
      </div>
      <div className="group changes-group">
        <div className="group-title">
          Waiting <span className="small muted">{waiting.length}</span>
        </div>
        {waiting.length === 0 && <p className="small muted empty">Nothing waiting.</p>}
        {waiting.map((d) => (
          <IntakeRow key={d.rel} doc={d} selected={props.selected === d.rel} onSelect={props.onSelect} />
        ))}
      </div>
      {classified.length > 0 && (
        <div className="group">
          <button type="button" className="group-title" onClick={() => setShowClassified((v) => !v)}>
            {showClassified ? "▾" : "▸"} Classified <span className="small muted">{classified.length}</span>
          </button>
          {showClassified &&
            classified.map((d) => <IntakeRow key={d.rel} doc={d} selected={props.selected === d.rel} onSelect={props.onSelect} />)}
        </div>
      )}
    </div>
  );
}

function IntakeRow(props: { doc: Doc; selected: boolean; onSelect: (rel: string) => void }) {
  const { doc } = props;
  return (
    <button type="button" className={`item ${props.selected ? "selected" : ""}`} onClick={() => props.onSelect(doc.rel)}>
      <span className="title">{title(doc)}</span>
      <span className="small muted">
        {String(doc.data.from ?? "")}
        {doc.data.status !== "waiting" ? ` · ${STATUS_LABEL[String(doc.data.status)] ?? doc.data.status}${doc.data.result ? ` ${doc.data.result}` : ""}` : ""}
      </span>
    </button>
  );
}

/** A fetched email, read-only. */
export function IntakeView(props: { doc: Doc; onJump: (id: string) => void }) {
  const { data, body } = props.doc;
  const when = data.date ? new Date(String(data.date)).toLocaleString() : "";
  return (
    <div className="intake-view">
      <h1 className="doc-title">{title(props.doc)}</h1>
      <p className="small muted">
        From {String(data.from ?? "")} · {when} · {STATUS_LABEL[String(data.status)] ?? String(data.status)}
        {typeof data.result === "string" && (
          <>
            {" "}
            <button type="button" className="link" onClick={() => props.onJump(String(data.result))}>
              {String(data.result)}
            </button>
          </>
        )}
        {typeof data.classified_by === "string" && ` · classified by ${data.classified_by}`}
      </p>
      <pre className="email-body">{body.trim()}</pre>
    </div>
  );
}

export function IntakeSettings(props: {
  vault: Vault;
  connection: IntakeConnection;
  onConnect: (email: string, password: string) => Promise<void>;
  onDisconnect: () => void;
  onSaveWatch: (watch: string[]) => void;
  command: string;
  onCommand: (command: string) => void;
  output: string[];
  classifying: boolean;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [newWatch, setNewWatch] = useState("");
  const { connection, vault } = props;
  return (
    <div className="intake-settings">
      <h1 className="doc-title">Intake</h1>
      <p className="muted small">
        Emails from the addresses below are fetched from Gmail (read-only) into Intake. They wait there until you click{" "}
        <strong>Classify with AI</strong>, which runs your AI tool to file each one as a change request, a bug, or no action.
      </p>

      <section>
        <h2>Gmail</h2>
        {connection.connected ? (
          <div className="row">
            <span>
              Connected as <strong>{connection.email}</strong> (read-only). The app password is kept{" "}
              {connection.storage === "keychain" ? "in this computer's keychain" : "in a file only you can read on this computer"}.
            </span>
            <button type="button" onClick={props.onDisconnect}>
              Disconnect
            </button>
          </div>
        ) : (
          <>
            <ol className="small steps">
              <li>
                Turn on 2-Step Verification for your Google account at <code>myaccount.google.com/security</code>.
              </li>
              <li>
                Open <code>myaccount.google.com/apppasswords</code>, create an app password named <strong>Charter</strong>.
              </li>
              <li>Paste the 16-character password below with your Gmail address.</li>
            </ol>
            <p className="small muted">
              Charter only ever opens your inbox read-only: it never sends, deletes, moves or marks emails. The password stays on this
              computer and is never added to the project.
            </p>
            <form
              className="row connect-form"
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                try {
                  await props.onConnect(email, password);
                  setPassword("");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <input type="email" placeholder="you@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
              <input
                type="password"
                placeholder="App password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="off"
              />
              <button type="submit" className="primary" disabled={busy}>
                {busy ? "Connecting…" : "Connect Gmail"}
              </button>
            </form>
          </>
        )}
      </section>

      <section>
        <h2>Watch list</h2>
        <p className="small muted">Only emails from these addresses are fetched. Shared with your team. Checked every 5 minutes while Charter is open.</p>
        <ul className="watch-list">
          {vault.watch.map((w) => (
            <li key={w} className="row">
              <span>{w}</span>
              <button type="button" className="small" onClick={() => props.onSaveWatch(vault.watch.filter((x) => x !== w))}>
                Remove
              </button>
            </li>
          ))}
          {vault.watch.length === 0 && <li className="small muted">No addresses yet.</li>}
        </ul>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (newWatch.trim()) props.onSaveWatch([...vault.watch, newWatch]);
            setNewWatch("");
          }}
        >
          <input type="email" placeholder="client@example.com" value={newWatch} onChange={(e) => setNewWatch(e.target.value)} />
          <button type="submit">Add</button>
        </form>
      </section>

      <section>
        <h2>AI tool</h2>
        <p className="small muted">
          The command <strong>Classify with AI</strong> runs in the project folder. The default uses Claude Code, allowed to use only Charter's tools.
        </p>
        <textarea className="command" rows={3} value={props.command} onChange={(e) => props.onCommand(e.target.value)} />
        {props.command !== DEFAULT_CLASSIFY_COMMAND && (
          <button type="button" className="small" onClick={() => props.onCommand(DEFAULT_CLASSIFY_COMMAND)}>
            Use the default
          </button>
        )}
        {(props.classifying || props.output.length > 0) && (
          <>
            <h2>{props.classifying ? "Classifying…" : "Last run"}</h2>
            <pre className="email-body classify-output">{props.output.join("\n") || "Starting…"}</pre>
          </>
        )}
      </section>
    </div>
  );
}

export function BugList(props: { vault: Vault; selected: string | null; onSelect: (rel: string) => void; onAdd: () => void; onMenu: (d: Doc, x: number, y: number) => void }) {
  const [showFixed, setShowFixed] = useState(false);
  const bugs = props.vault.docs.filter((d) => d.kind === "bug");
  const open = bugs.filter((d) => d.data.status !== "fixed");
  const fixed = bugs.filter((d) => d.data.status === "fixed");
  const row = (d: Doc) => (
    <button
      key={d.rel}
      type="button"
      className={`item ${props.selected === d.rel ? "selected" : ""}`}
      onClick={() => props.onSelect(d.rel)}
      onContextMenu={(e) => {
        e.preventDefault();
        props.onMenu(d, e.clientX, e.clientY);
      }}
    >
      <span className="title">
        <span className="id">{String(d.data.id)}</span> {title(d)}
      </span>
      <span className="small muted">{d.data.requirement ? `breaks ${String(d.data.requirement)}` : "no requirement cited"}</span>
    </button>
  );
  return (
    <div className="bug-list">
      <div className="group changes-group">
        <div className="group-title row">
          <span>
            Open <span className="small muted">{open.length}</span>
          </span>
          <button type="button" className="small add" title="New bug" onClick={props.onAdd}>
            +
          </button>
        </div>
        {open.length === 0 && <p className="small muted empty">No open bugs.</p>}
        {open.map(row)}
      </div>
      {fixed.length > 0 && (
        <div className="group">
          <button type="button" className="group-title" onClick={() => setShowFixed((v) => !v)}>
            {showFixed ? "▾" : "▸"} Fixed <span className="small muted">{fixed.length}</span>
          </button>
          {showFixed && fixed.map(row)}
        </div>
      )}
    </div>
  );
}

export function BugHeader(props: { doc: Doc; onChange: (data: Meta) => void; onJump: (id: string) => void; saveBar: ReactNode }) {
  const { data } = props.doc;
  return (
    <div className="doc-header kind-bug">
      <div className="row">
        <span className="id">{String(data.id)}</span>
        <input className="doc-title-input" value={String(data.title ?? "")} onChange={(e) => props.onChange({ title: e.target.value })} />
        {props.saveBar}
      </div>
      <div className="row small">
        <label>
          Status{" "}
          <select value={String(data.status ?? "open")} onChange={(e) => props.onChange({ status: e.target.value })}>
            <option value="open">Open</option>
            <option value="fixed">Fixed</option>
          </select>
        </label>
        <label>
          Breaks requirement{" "}
          <input
            className="short"
            value={String(data.requirement ?? "")}
            placeholder="REQ-…"
            onChange={(e) => props.onChange({ requirement: e.target.value.trim() || undefined })}
          />
        </label>
        {typeof data.requirement === "string" && data.requirement && (
          <button type="button" className="link" onClick={() => props.onJump(String(data.requirement))}>
            Open {String(data.requirement)}
          </button>
        )}
      </div>
      {typeof data.quote === "string" && <blockquote className="small">{data.quote}</blockquote>}
      <p className="small muted">
        {typeof data.reported_by === "string" && `Reported by ${data.reported_by}`}
        {typeof data.intake === "string" && (
          <>
            {" from "}
            <button type="button" className="link" onClick={() => props.onJump(String(data.intake))}>
              {String(data.intake)}
            </button>
          </>
        )}
        {data.status === "fixed" && typeof data.fixed_by === "string" && ` · fixed by ${data.fixed_by}`}
        {typeof data.fix_summary === "string" && `: ${data.fix_summary}`}
        {typeof data.commit === "string" && ` (${data.commit})`}
      </p>
    </div>
  );
}
