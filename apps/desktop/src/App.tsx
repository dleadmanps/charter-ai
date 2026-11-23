// Placeholder shell for the vault editor. Next steps (see .charter/requirements):
// open a vault folder via Tauri, list documents, edit markdown in CodeMirror 6,
// and approve or reject change requests.
const SECTIONS = ["PRD", "BRD", "Requirements", "Exclusions", "Change requests"];

export function App() {
  return (
    <div className="layout">
      <aside className="sidebar">
        <h1>Charter</h1>
        <nav>
          {SECTIONS.map((s) => (
            <button key={s} type="button">
              {s}
            </button>
          ))}
        </nav>
      </aside>
      <main className="editor">
        <p className="empty">Open a project folder to load its .charter vault.</p>
      </main>
    </div>
  );
}
