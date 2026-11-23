// Home screen shown every time the app opens (REQ-031-ejf).
import { useEffect, useState } from "react";
import appIcon from "../src-tauri/icons/128x128.png";
import { NoVaultError, openVault, syncVault } from "./vault";

const RECENT = "charter.recentProjects";
const MAX_RECENT = 10;

function readRecent(): string[] {
  try {
    // Before the recent list existed, only the last project was remembered: start from it.
    const stored = localStorage.getItem(RECENT) ?? JSON.stringify([localStorage.getItem("charter.lastProject")].filter(Boolean));
    const list = JSON.parse(stored);
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function writeRecent(list: string[]) {
  try {
    localStorage.setItem(RECENT, JSON.stringify(list.slice(0, MAX_RECENT)));
  } catch {
    // Storage unavailable: the list just isn't remembered.
  }
}

/** Put a project at the top of this computer's recent list. */
export function rememberProject(project: string) {
  writeRecent([project, ...readRecent().filter((p) => p !== project)]);
}

interface Summary {
  name?: string;
  /** Waiting change requests (proposed or needs info) plus waiting intake emails. */
  waiting?: number;
  found: boolean;
}

async function summarize(project: string): Promise<Summary> {
  try {
    let v = await openVault(project);
    if (v.shared) {
      // Shared projects are synced first so the count is current.
      await syncVault(v).catch(() => undefined);
      v = await openVault(project);
    }
    const waiting = v.docs.filter(
      (d) =>
        (d.kind === "change" && (d.data.status === "proposed" || d.data.status === "needs_info")) ||
        (d.kind === "intake" && d.data.status === "waiting"),
    ).length;
    return { name: v.name, waiting, found: true };
  } catch (err) {
    if (err instanceof NoVaultError) return { found: false };
    return { found: true };
  }
}

export function Home(props: {
  onNew: () => void;
  onOpen: () => void;
  onOpenProject: (project: string) => void;
  join: React.ReactNode;
  error: string | null;
}) {
  const [recent, setRecent] = useState<string[]>(readRecent);
  const [summaries, setSummaries] = useState<Record<string, Summary>>({});

  useEffect(() => {
    let cancelled = false;
    for (const project of recent) {
      void summarize(project).then((s) => {
        if (!cancelled) setSummaries((all) => ({ ...all, [project]: s }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [recent]);

  const remove = (project: string) => {
    const next = recent.filter((p) => p !== project);
    writeRecent(next);
    setRecent(next);
  };

  return (
    <div className="home">
      <h1 className="home-title">
        <img src={appIcon} alt="" width={56} height={56} />
        Charter
      </h1>
      <div className="row home-actions">
        <button type="button" className="primary" onClick={props.onNew}>
          New project
        </button>
        <button type="button" onClick={props.onOpen}>
          Open project
        </button>
      </div>
      {props.join}
      {props.error && <p className="error">{props.error}</p>}

      <section className="recent">
        <h2>Recent projects</h2>
        {recent.length === 0 && <p className="muted small">Projects you open will appear here.</p>}
        <ul>
          {recent.map((project) => {
            const s = summaries[project];
            const name = s?.name ?? project.split(/[\\/]/).filter(Boolean).pop() ?? project;
            return (
              <li key={project}>
                {s && !s.found ? (
                  <div className="recent-item missing">
                    <span className="recent-text">
                      <strong>{name}</strong>
                      <span className="small muted">{project} · Not found</span>
                    </span>
                    <button type="button" className="small" onClick={() => remove(project)}>
                      Remove
                    </button>
                  </div>
                ) : (
                  <button type="button" className="recent-item" onClick={() => props.onOpenProject(project)}>
                    <span className="recent-text">
                      <strong>{name}</strong>
                      <span className="small muted">{project}</span>
                    </span>
                    {s?.waiting ? (
                      <span className="badge" title={`${s.waiting} waiting change requests and intake emails`}>
                        {s.waiting}
                      </span>
                    ) : null}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
