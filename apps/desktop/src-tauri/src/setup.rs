//! Full project setup (REQ-027-txx). Mirrors `packages/core/src/setup.ts`: git
//! repository, vault on its own `charter` branch, `.gitignore`, `.mcp.json`,
//! `CLAUDE.md`, the first commits, and a push when there's an `origin` remote.
//! Every step is skipped when it's already done.

use crate::sync::{git, is_shared, share_vault};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const VAULT_DIR: &str = ".charter";
const VAULT_BRANCH: &str = "charter";
const VAULT_FOLDERS: [&str; 4] = ["requirements", "exclusions", "changes", "topics"];

const GIT_IDENTITY_HELP: &str = "Git needs your name and email before Charter can set up the project. Run:\n  git config --global user.name \"Your Name\"\n  git config --global user.email \"you@example.com\"";

#[derive(Serialize)]
pub struct SetupResult {
  steps: Vec<String>,
  ai_connected: bool,
}

/// Stops before anything is created if git is missing or has no name and email.
fn check_git_ready(project: &Path) -> Result<(), String> {
  let cwd = if project.is_dir() { project.to_path_buf() } else { std::env::temp_dir() };
  if git(&cwd, &["--version"]).is_err() {
    return Err("Git is not installed. Install it (on Windows: Git for Windows), then try again.".into());
  }
  let set = |key: &str| git(&cwd, &["config", key]).map(|v| !v.is_empty()).unwrap_or(false);
  if !set("user.name") || !set("user.email") {
    return Err(GIT_IDENTITY_HELP.into());
  }
  Ok(())
}

fn has_mcp_entry(project: &Path) -> bool {
  fs::read_to_string(project.join(".mcp.json"))
    .ok()
    .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
    .is_some_and(|v| v.get("mcpServers").and_then(|m| m.get("charter")).is_some())
}

/// Write `.mcp.json` and `CLAUDE.md` so AI assistants started in the project use Charter.
fn connect(project: &Path, cli_path: &str, claude_section: &str, claude_heading: &str) -> Result<Vec<String>, String> {
  let mut steps = Vec::new();
  let mcp_path = project.join(".mcp.json");
  if !has_mcp_entry(project) {
    let mut config: serde_json::Value = match fs::read_to_string(&mcp_path) {
      Ok(text) if !text.trim().is_empty() => {
        serde_json::from_str(&text).map_err(|e| format!(".mcp.json isn't valid JSON, so it was left alone: {e}"))?
      }
      _ => serde_json::json!({}),
    };
    let obj = config.as_object_mut().ok_or(".mcp.json isn't a JSON object, so it was left alone.")?;
    let servers = obj.entry("mcpServers").or_insert_with(|| serde_json::json!({}));
    servers
      .as_object_mut()
      .ok_or("mcpServers in .mcp.json isn't an object, so it was left alone.")?
      .insert("charter".into(), serde_json::json!({ "command": "node", "args": [cli_path, "mcp"] }));
    let text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())? + "\n";
    fs::write(&mcp_path, text).map_err(|e| e.to_string())?;
    steps.push("Added the Charter MCP server to .mcp.json".into());
  }
  let claude_path = project.join("CLAUDE.md");
  let existing = fs::read_to_string(&claude_path).unwrap_or_default();
  if existing.trim().is_empty() {
    fs::write(&claude_path, format!("# Project\n\n{claude_section}")).map_err(|e| e.to_string())?;
    steps.push("Added Charter's rules to CLAUDE.md".into());
  } else if !existing.lines().any(|l| l.trim() == claude_heading) {
    let sep = if existing.ends_with('\n') { "" } else { "\n" };
    fs::write(&claude_path, format!("{existing}{sep}\n{claude_section}")).map_err(|e| e.to_string())?;
    steps.push("Added Charter's rules to CLAUDE.md".into());
  }
  Ok(steps)
}

/// Set up a project completely. `templates` are the vault's starting files
/// (from `vaultTemplates` in core); `cli_path` is Charter's `cli.js`, if known.
#[tauri::command(async)]
pub fn setup_project(
  project: String,
  templates: BTreeMap<String, String>,
  cli_path: Option<String>,
  claude_section: String,
  claude_heading: String,
) -> Result<SetupResult, String> {
  let project = PathBuf::from(project);
  check_git_ready(&project)?;
  let mut steps: Vec<String> = Vec::new();

  if git(&project, &["rev-parse", "--show-toplevel"]).is_err() {
    git(&project, &["init", "-q", "-b", "main"])?;
    steps.push("Created a git repository (branch main)".into());
  }

  let vault = project.join(VAULT_DIR);
  if !vault.join("charter.yaml").is_file() {
    for folder in VAULT_FOLDERS {
      fs::create_dir_all(vault.join(folder)).map_err(|e| e.to_string())?;
    }
    for (rel, content) in &templates {
      let path = vault.join(rel);
      if !path.exists() {
        fs::write(&path, content).map_err(|e| e.to_string())?;
      }
    }
    steps.push("Created the Charter vault".into());
  }
  if !is_shared(&vault) {
    share_vault(project.to_string_lossy().into_owned())?;
    steps.push(format!("Put the vault on its own branch '{VAULT_BRANCH}', ignored by the code branches"));
    if git(&vault, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok() {
      steps.push(format!("Pushed '{VAULT_BRANCH}' to origin, so teammates can join"));
    } else {
      steps.push(format!(
        "No remote yet: '{VAULT_BRANCH}' stays local until you add one and share it (Share in the app, or `charter share`)"
      ));
    }
  }

  if let Some(cli) = cli_path.as_deref() {
    steps.extend(connect(&project, cli, &claude_section, &claude_heading)?);
  }

  if git(&project, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_err() {
    let files: Vec<&str> = [".gitignore", ".mcp.json", "CLAUDE.md"].into_iter().filter(|f| project.join(f).is_file()).collect();
    let mut args = vec!["add", "--"];
    args.extend(&files);
    git(&project, &args)?;
    git(&project, &["commit", "-q", "-m", "Set up Charter"])?;
    steps.push(format!("First commit on the code branch ({})", files.join(", ")));
  }

  Ok(SetupResult { steps, ai_connected: has_mcp_entry(&project) })
}

/// Connect an existing project to Charter's MCP server later ("Set up AI connection").
#[tauri::command(async)]
pub fn connect_ai(project: String, cli_path: String, claude_section: String, claude_heading: String) -> Result<Vec<String>, String> {
  connect(Path::new(&project), &cli_path, &claude_section, &claude_heading)
}

/// Charter's MCP server and CLI, bundled into the app (REQ-028-vtg).
const BUNDLED_SERVER: &str = include_str!("../resources/charter-mcp.js");
const SERVER_FILE: &str = "charter-mcp.js";
const MIN_NODE: u32 = 22;

#[derive(Serialize)]
pub struct AiServer {
  /// Where the bundled server is installed, for `.mcp.json`.
  path: String,
  /// `node` 22+ is available to run it.
  node_ok: bool,
  /// What's wrong with Node.js, if anything.
  node_problem: Option<String>,
}

/// Copy the bundled server to the app's data folder when it's missing or from another version.
/// A stable path, so `.mcp.json` keeps working across updates and AppImage launches.
pub fn install_server(data_dir: &Path) -> Result<PathBuf, String> {
  let dir = data_dir.join("mcp");
  let path = dir.join(SERVER_FILE);
  if fs::read_to_string(&path).ok().as_deref() != Some(BUNDLED_SERVER) {
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(&path, BUNDLED_SERVER).map_err(|e| e.to_string())?;
  }
  Ok(path)
}

fn node_problem() -> Option<String> {
  let mut cmd = std::process::Command::new("node");
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
  }
  let Ok(out) = cmd.arg("--version").output() else {
    return Some(format!("Node.js isn't installed. Install Node.js {MIN_NODE} or newer for the AI connection."));
  };
  let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
  let major: u32 = version.trim_start_matches('v').split('.').next().and_then(|m| m.parse().ok()).unwrap_or(0);
  if major < MIN_NODE {
    return Some(format!("Node.js {version} is too old. Install Node.js {MIN_NODE} or newer for the AI connection."));
  }
  None
}

/// The installed server and whether Node.js can run it.
#[tauri::command(async)]
pub fn ai_server(app: tauri::AppHandle) -> Result<AiServer, String> {
  use tauri::Manager;
  let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
  let path = install_server(&data)?;
  let problem = node_problem();
  Ok(AiServer { path: path.to_string_lossy().into_owned(), node_ok: problem.is_none(), node_problem: problem })
}

/// Push a vault that was set up without a remote, once the repo has an `origin`.
#[tauri::command(async)]
pub fn publish_vault(dir: String) -> Result<String, String> {
  let dir = PathBuf::from(dir);
  if git(&dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok() {
    return Ok("Already published: teammates can join with this repo's URL.".into());
  }
  if git(&dir, &["remote", "get-url", "origin"]).is_err() {
    return Err("Add a remote first, for example: git remote add origin <url>".into());
  }
  git(&dir, &["push", "-q", "-u", "origin", VAULT_BRANCH])?;
  Ok(format!("Pushed '{VAULT_BRANCH}' to origin. Teammates can join with this repo's URL."))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn sets_up_an_empty_repo_and_is_idempotent() {
    let root = std::env::temp_dir().join(format!("charter-setup-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let project = root.join("app");
    fs::create_dir_all(&project).unwrap();
    // An empty repo with its own identity, whatever the machine has (tests share the process env).
    git(&project, &["init", "-q", "-b", "main"]).unwrap();
    git(&project, &["config", "user.name", "Dana"]).unwrap();
    git(&project, &["config", "user.email", "d@x"]).unwrap();
    let templates = BTreeMap::from([("charter.yaml".to_string(), "name: App\nformat: 1\n".to_string()), ("prd.md".to_string(), "# PRD\n".to_string())]);
    let p = project.to_string_lossy().into_owned();
    let run = || setup_project(p.clone(), templates.clone(), Some("/c/cli.js".into()), "## Charter scope gate\n\nRules.\n".into(), "## Charter scope gate".into()).unwrap();
    let first = run();
    assert!(first.ai_connected);
    assert_eq!(first.steps[0], "Created the Charter vault");
    assert!(first.steps.iter().any(|s| s.starts_with("First commit on the code branch")));
    assert!(is_shared(&project.join(VAULT_DIR)));
    assert_eq!(git(&project, &["ls-files"]).unwrap(), ".gitignore\n.mcp.json\nCLAUDE.md");
    assert!(run().steps.is_empty());
    assert!(publish_vault(project.join(VAULT_DIR).to_string_lossy().into_owned()).unwrap_err().contains("Add a remote first"));
    let _ = fs::remove_dir_all(&root);
  }

  #[test]
  fn installs_the_bundled_server_once_and_replaces_other_versions() {
    let data = std::env::temp_dir().join(format!("charter-data-{}", std::process::id()));
    let _ = fs::remove_dir_all(&data);
    let path = install_server(&data).unwrap();
    assert_eq!(path, data.join("mcp").join(SERVER_FILE));
    assert_eq!(fs::read_to_string(&path).unwrap(), BUNDLED_SERVER);
    fs::write(&path, "old version").unwrap();
    install_server(&data).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), BUNDLED_SERVER);
    let _ = fs::remove_dir_all(&data);
  }
}
