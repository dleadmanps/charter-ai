// Change requests tab (REQ-039-upl): a 3-column grid of the requests waiting for a
// decision, a collapsed Rejected section, and a floating Approve all button.
import { useState } from "react";
import { clarifyingOf, type Doc, type Vault } from "./vault";

const STATUS: Record<string, string> = { proposed: "Proposed", needs_info: "Needs info", rejected: "Rejected" };

/** Change requests waiting for a decision (proposed or needs info). */
export function openChanges(vault: Vault): Doc[] {
  return vault.docs
    .filter((d) => d.kind === "change" && (d.data.status === "proposed" || d.data.status === "needs_info"))
    .sort(newestFirst);
}

function newestFirst(a: Doc, b: Doc) {
  return String(b.data.created ?? "").localeCompare(String(a.data.created ?? "")) || String(b.data.id).localeCompare(String(a.data.id));
}

/** The summary, or the first lines of the text when there's none. */
function blurb(d: Doc): string {
  if (typeof d.data.summary === "string" && d.data.summary.trim()) return d.data.summary.trim();
  const text = d.body
    .replace(/^#[^\n]*\n+/, "")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#") && !l.startsWith(">"))
    .slice(0, 3)
    .join(" ")
    .replace(/[*`_]/g, "");
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}

function Card(props: { doc: Doc; topic: (id: string) => string; onOpen: () => void }) {
  const { doc } = props;
  const unanswered = clarifyingOf(doc).filter((q) => !q.answer?.trim()).length;
  const topic = typeof doc.data.topic === "string" ? props.topic(doc.data.topic) : (doc.data.new_topic as { title?: string } | undefined)?.title;
  return (
    <button type="button" className={`card cr-card status-${String(doc.data.status)}`} onClick={props.onOpen}>
      <div className="row cr-card-top">
        <span className="id">{String(doc.data.id)}</span>
        {doc.data.free_build === true && <span className="status free-built">Built in Free Build</span>}
        <span className={`status ${String(doc.data.status)}`}>{STATUS[String(doc.data.status)] ?? String(doc.data.status)}</span>
      </div>
      <div className="card-title">{String(doc.data.title ?? doc.data.id)}</div>
      <div className="card-detail small">{blurb(doc)}</div>
      <div className="small muted cr-card-meta">
        {topic && <span>{typeof doc.data.topic === "string" ? topic : `New topic: ${topic}`}</span>}
        {typeof doc.data.requested_by === "string" && <span>{doc.data.requested_by}</span>}
        {unanswered > 0 && (
          <span className="attention-text">
            {unanswered} unanswered {unanswered === 1 ? "question" : "questions"}
          </span>
        )}
      </div>
    </button>
  );
}

export function ChangeGrid(props: {
  vault: Vault;
  topicLabel: (id: string) => string;
  onOpen: (rel: string) => void;
  onApproveAll: (proposed: Doc[]) => void;
  onToggleFreeBuild: () => void;
}) {
  const fb = props.vault.freeBuild;
  const [showRejected, setShowRejected] = useState(false);
  const open = openChanges(props.vault);
  const proposed = open.filter((d) => d.data.status === "proposed");
  const rejected = props.vault.docs.filter((d) => d.kind === "change" && d.data.status === "rejected").sort(newestFirst);
  return (
    <div className="change-grid">
      <div className="row change-grid-head">
        <h1 className="doc-title">Change requests</h1>
        {/* Free Build (REQ-040-epe): build without change requests, catch the requirements up when turned off. */}
        <label className={`free-build-toggle ${fb.on ? "on" : ""}`} title="While on, agents build without change requests and Charter records each change. Turning it off turns the record into change requests.">
          <input type="checkbox" role="switch" checked={fb.on} onChange={props.onToggleFreeBuild} />
          <span className="switch" aria-hidden="true" />
          Free Build
          {fb.on && (
            <span className="small muted">
              {fb.recorded} {fb.recorded === 1 ? "change" : "changes"} recorded
              {fb.since ? ` since ${new Date(fb.since).toLocaleString()}` : ""}
            </span>
          )}
        </label>
      </div>
      {open.length === 0 ? (
        <p className="muted">Nothing is waiting for a decision.</p>
      ) : (
        <div className="card-grid">
          {open.map((d) => (
            <Card key={d.rel} doc={d} topic={props.topicLabel} onOpen={() => props.onOpen(d.rel)} />
          ))}
        </div>
      )}
      {rejected.length > 0 && (
        <div className="group">
          <button type="button" className="group-title" onClick={() => setShowRejected((v) => !v)}>
            {showRejected ? "▾" : "▸"} Rejected <span className="small muted">{rejected.length}</span>
          </button>
          {showRejected && (
            <div className="card-grid">
              {rejected.map((d) => (
                <Card key={d.rel} doc={d} topic={props.topicLabel} onOpen={() => props.onOpen(d.rel)} />
              ))}
            </div>
          )}
        </div>
      )}
      {proposed.length > 0 && (
        <button type="button" className="primary approve-all" onClick={() => props.onApproveAll(proposed)}>
          Approve all ({proposed.length})
        </button>
      )}
    </div>
  );
}
