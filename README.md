# Charter

**A local-first PRD/BRD vault with an MCP layer that keeps AI-built software inside its approved scope.**

When you build software with an AI assistant, scope grows one prompt at a time. Charter keeps the agreed scope next to your code and puts it in the assistant's path. The assistant checks each new feature against the approved requirements before building it. Anything outside them becomes a change request that you approve or reject.

## How it works

```
 you ──▶ Charter app ──▶ .charter/ (markdown vault) ◀── Charter MCP server ◀── AI assistant
         write PRD/BRD     source of truth, in git       read scope, check changes,
         approve changes                                 propose changes, link work
```

- **Vault (`.charter/`)**: plain markdown with YAML frontmatter, like an Obsidian vault. It is readable without Charter and versioned with your code.
- **MCP server**: the layer the assistant goes through. It can read and propose changes, but only you can approve scope.
- **Desktop app**: a Tauri + React + CodeMirror editor for the vault: open a project, edit documents, approve or reject change requests.

No API key is needed. The assistant connected over MCP does the reasoning, and Charter supplies the scope and records the decisions.

**Charter does not infer.** A change is in scope only when an approved requirement states it explicitly. If it isn't written in a requirement, however small, it's a change or addition, and it becomes a change request.

### Vault layout

```
.charter/
├── charter.yaml        # project name, format version
├── prd.md              # product requirements
├── brd.md              # business requirements
├── topics/             # TOP-001-*.md, parent topics that group requirements
├── requirements/       # REQ-001-*.md, status: draft | approved | done | dropped, topic: TOP-xxx
├── exclusions/         # OOS-001-*.md, things explicitly out of scope
├── changes/            # CR-001-*.md, status: proposed | approved | rejected
└── trace.jsonl         # work ↔ requirement links (append-only)
```

Only `approved` and `done` requirements count as in scope.

### MCP tools

| Tool | Purpose |
|---|---|
| `charter_get_scope` | Approved requirements grouped by topic, exclusions, open change requests and the PRD |
| `charter_get_requirement` | Full text of one REQ, OOS or CR |
| `charter_check_change` | Checks a change against scope. `in_scope` only when the AI cites an approved requirement and quotes the sentence that states the change, which Charter verifies word for word. Otherwise `not_covered` or `conflicts_with_exclusion`, with a conflict table |
| `charter_propose_change` | Records an out-of-scope request as a `proposed` change request under a parent topic (existing, or a new one when none fits), and returns a `waitCommand` |
| `charter_wait_for_decision` | Blocks until a change request is approved, rejected or gets a question (with a timeout) |
| `charter_answer_question` | Submits the user's answer to a reviewer's question and revises the request with it |
| `charter_start_work` | Starts a work session on approved requirements and returns a `watchCommand` that wakes the agent if they change mid-task |
| `charter_acknowledge_changes` | Records the user's decision (continue, or change direction) on mid-task requirement changes |
| `charter_list_intake` / `charter_classify_intake` | Lists waiting intake emails; files one as a change request, a bug or no action |
| `charter_list_bugs` / `charter_resolve_bug` | Lists open bugs with the requirement each breaks; marks one fixed |
| `charter_link_work` | Links finished work to the requirement ids it serves, and ends the work session |

### Approving resumes the agent

When the assistant proposes a change, it doesn't just stop. It waits for your decision:

1. The assistant calls `charter_propose_change` and tells you a change request is waiting.
2. It waits. Claude Code runs the returned `charter wait CR-xxx` command as a background task and ends its turn. Other clients call `charter_wait_for_decision`.
3. You click **Approve and add to scope** (or **Reject**) in the app.
4. The wait finishes, and the assistant wakes up and builds the change under the new requirement, or drops it if you rejected it.

This needs the assistant's session to still be open. A closed session is not restarted.

### Topics

Requirements are grouped under parent topics (`topics/TOP-xxx.md`). When the AI proposes a change, it must pick an existing topic, or propose a new one when nothing fits. Charter never picks a topic itself. The reviewer sees the topic on the change request and can change it before approving. Approving files the new requirement under that topic, and creates the topic first if it's new. In the app, the Requirements tab groups requirements under collapsible topic headings, with search. You can also move a requirement to another topic, or right-click a topic to rename or remove it.

**Sub-topics.** A topic can have sub-topics, one level deep (a topic file with `parent: TOP-xxx`). New requests use the most specific fit: an existing sub-topic, then an existing topic, then a new sub-topic (`new_topic_parent`), then a new topic. In the app, sub-topics are nested under their topic. Right-click a topic and choose **New sub-topic** to add one.

### Mid-task requirement changes

Before building, the agent calls `charter_start_work` with the requirements the task implements, and runs the returned `charter watch` command in the background. The watcher wakes the agent if, during the task, someone approves, edits or removes a requirement in the same topic or sub-topic, changes one of the task's own requirements, or adds an exclusion. That includes teammates, through sync. Every Charter reply during the session also carries pending changes as a backstop. The agent then pauses, shows the developer only this table, and asks whether to continue or change direction:

| Requirement | What changed | By |
|---|---|---|
| REQ-021-abc Gift card payments | Approved (same topic: Checkout) | Bea |
| REQ-006 Color scheme | Text: "blue and cream" → "green and cream" | Bea |
| REQ-004 Desktop vault editor | Title: "Vault editor" → "Desktop vault editor"; Status: draft → approved | Bea |

The answer is recorded with `charter_acknowledge_changes`. When a developer says they're working on an area (for example "the UI"), the agent starts a session on those topics right away (`charter_start_work` with `topics`, sub-topics included). In the app, edits stay unsaved until you click **Save** (or press Ctrl+S). Saving is what developers' agents see, so half-typed edits never trigger an alert, and in a shared vault it pushes straight away. Leaving a document with unsaved changes asks whether to save, discard or cancel. Sessions are local to the machine (`.charter/.sessions/`, git-ignored). This is a soft stop: file edits aren't blocked.

### Intake and bugs

The **Intake** tab connects to Gmail **read-only** with an app password (the screen shows how to make one; Charter only opens the inbox read-only and keeps the password in this computer's keychain, never in the vault). Add the client addresses to watch: they're shared with the team in `.charter/intake.yaml`. Every 5 minutes while the app is open (and on **Check now**), emails from those addresses are saved to `.charter/intake/` (the first check looks back 14 days; the same email is never added twice).

Emails wait in Intake until someone clicks **Classify with AI**. That runs your AI tool in the project folder (by default Claude Code, `claude -p`, allowed only Charter's tools; change the command on the Intake tab), which files each email with `charter_list_intake` and `charter_classify_intake`:

- **Change request**: asks to change or add something no approved requirement states. Filed for approval, with the sender as the requester.
- **Bug**: something not working as an approved requirement states, citing it and quoting the sentence. Goes to the **Bugs** tab.
- **No action**: anything else (thanks, scheduling).

Developers' agents pull open bugs with `charter_list_bugs` and close them with `charter_resolve_bug`. Bugs can also be added and edited by hand on the Bugs tab.

### Desktop app

- **Home screen**: every time the app opens it shows the home screen: **New project**, **Open project**, **Join a shared project**, and your recent projects (up to 10). Each recent project shows a count of its waiting change requests and intake emails. A project whose vault is gone shows **Not found**, with **Remove**.
- **Header**: the app icon sits at the left end of the header bar. Next to the sync status, a dot shows whether an AI agent is connected to this project on this computer (**AI connected**, or **2 AI agents connected**; hover for the agent's name). The app checks every 5 seconds, using presence files the MCP server keeps in `.charter/.sessions/agents/`.
- **No AI connected**: click it to open a terminal in the project folder, so you can start your AI agent there. On Linux it tries `$TERMINAL`, then `xdg-terminal-exec` and common terminals; on Windows, Windows Terminal, then `cmd`. If none starts, a warning says so.

### Clarifying questions

A vague request doesn't have to be approved or rejected as is. The reviewer clicks **Ask a question**, and the request moves to `needs_info`. The requester's waiting agent wakes with the question and puts it to the requester, who must answer it themselves. The agent then calls `charter_answer_question`, which records the answer and rewrites the request with it (`revision` goes up by one). The request goes back to the reviewer, who sees the question-and-answer thread above it and can approve, reject or ask again.

### Working as a team

A developer and a business analyst can share one vault from different devices. Git is the transport, and the vault lives on its **own `charter` branch**, so syncing never touches the code.

```
developer's AI ── proposes CR ──▶ charter branch ◀── approves in the app ── analyst
       ▲                                │
       └──── charter wait (fetches) ────┘   resumes as soon as it's approved
```

- **Share**: click **Share…** in the app, or run `charter share` in the project. `.charter/` becomes a worktree of the `charter` branch and is pushed. The code branch stops tracking `.charter/` and ignores it; those changes are staged for you to commit.
- **Join**: on the start screen, choose **Join a shared project** and paste the repo URL (or run `charter join <url>`). Only the vault is downloaded, not the code, and no git knowledge is needed.
- **Sync**: the app commits and pushes edits within seconds and pulls every 7 s. The MCP server pulls before reading scope and pushes new change requests right away, and `charter wait` keeps pulling while it waits.
- **Who did what**: change requests record `requested_by` (for example "Dana's assistant") and `decided_by`, taken from each person's git `user.name`. IDs get a short random suffix (`CR-004-k3f`) so two devices never create the same id.

Approval permissions (for example, only the analyst can approve) are not enforced yet. Use your git host's branch protection if you need that.

## Install

Charter runs on **Linux and Windows** (Windows 10 and 11, x64): the desktop app, the MCP server, the `charter` CLI and team sync. macOS isn't supported.

`npm run package` builds the desktop app's installers for the machine it runs on into `dist/installers/`:

| Platform | Installer | Install | Remove |
|---|---|---|---|
| Arch / Omarchy | `charter-<version>-x86_64.pkg.tar.zst` | `sudo pacman -U <file>` | `sudo pacman -R charter` |
| Any Linux | `Charter-<version>.AppImage` | make it executable and run it | delete the file |
| Debian / Ubuntu | `Charter_<version>_amd64.deb` | `sudo apt install ./<file>` | `sudo apt remove charter` |
| Fedora | `Charter-<version>-1.x86_64.rpm` | `sudo dnf install <file>` | `sudo dnf remove charter` |
| Windows | `Charter-<version>-setup.exe` | run it (installs for the current user, adds Charter to the Start menu) | *Settings › Apps* |

`npm run package -- arch deb` builds only some of the Linux ones. The Arch package needs Arch (`makepkg`); the Windows installer is built on Windows. Pushing a version tag (`git tag v0.1.0 && git push --tags`) builds all of them on GitHub Actions and attaches them to a draft release. The version comes from `apps/desktop/src-tauri/tauri.conf.json`.

The installers contain the desktop app and a bundled copy of the MCP server and CLI, which run with Node.js 22+.

On Windows, team sync needs [Git for Windows](https://git-scm.com/download/win). Shared vaults keep their files LF in git (`* text=auto eol=lf`), so Linux and Windows teammates don't see whole-file changes; vaults shared before this get the rule on their next sync. The commands Charter gives agents (`waitCommand`, `watchCommand`) are quoted for PowerShell on Windows.

## Development

Requirements: Node 22+. The desktop shell also needs Rust (`rustup`) and the Tauri system dependencies.

```bash
npm install
npm test          # builds core + mcp, runs core tests
npm run desktop   # frontend dev server on :1420
npm run tauri -w @charter/desktop dev   # native window (needs Rust)
```

### Use Charter in another project

In the app, **Open…** a folder without a vault and click **Create**. Or from a terminal:

```bash
node /path/to/charter-ai/packages/mcp/dist/cli.js init ~/Projects/my-app --name "My App"
```

Either way, setup does everything, skipping whatever is already done (so it's safe on a folder with code):

- `git init` (branch `main`) if the folder isn't a repository yet;
- creates the vault, puts it on its own `charter` branch checked out at `.charter/`, and adds `.charter/` to `.gitignore`;
- writes `.mcp.json` (keeping other servers) and Charter's rules in `CLAUDE.md`, so AI assistants started in the project are gated from the start;
- makes the first commit on the code branch if it has none;
- pushes `charter` if there's an `origin` remote. Without one, add a remote later and click **Share…** (or run `charter share`).

Git needs a name and email first (`git config --global user.name …` / `user.email …`); without them setup stops before creating anything. The app carries its own copy of the MCP server (bundled into every installer) and keeps it at a stable path in its data folder (`~/.local/share/dev.charter.app/mcp/charter-mcp.js`, or `%APPDATA%\dev.charter.app\mcp\charter-mcp.js` on Windows), so `.mcp.json` points there and nothing has to be located. It needs Node.js 22+; without it the project is still created, and **Set up AI connection** adds the connection once Node.js is installed. `charter init` points at its own location.

This repo uses Charter on itself: see [`.charter/`](.charter) and [`.mcp.json`](.mcp.json).

## Layout

```
packages/core   vault parsing, scope checks, change requests, trace
packages/mcp    MCP server + `charter` CLI
apps/desktop    Tauri + React desktop app
```

## License

Copyright © 2026 dleadmanps.

Charter is free for **non-commercial** use under the [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](LICENSE) (CC BY-NC-SA 4.0). You may:

- use it and modify it;
- share it, as is or modified, **free of charge**, with credit to the author, under this same license.

You may not sell it, or use it primarily for commercial advantage, whether modified or not.

**Commercial use:** commercial licenses are available from the author. Open an issue on this repository to ask.

**Donations:** if Charter is useful to you, donations are welcome: _link coming soon_.

Charter is source-available, not "open source" by the OSI definition, because commercial use is not allowed.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: by contributing, you allow the author to include your work in commercial versions of Charter as well as the free one.
