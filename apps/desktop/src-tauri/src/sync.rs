//! Git sync for shared vaults. Mirrors `packages/core/src/sync.ts`: the vault
//! lives on its own `charter` branch, checked out at `.charter/`, so syncing it
//! never touches the project's code or code branches.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const VAULT_DIR: &str = ".charter";
const VAULT_BRANCH: &str = "charter";
const EOL_RULE: &str = "* text=auto eol=lf";
const VAULT_GITATTRIBUTES: &str = "# Vault files stay LF on every platform, so Linux and Windows teammates don't see whole-file changes.\n\
* text=auto eol=lf\n\
# Concurrent appends from different devices keep both lines.\n\
trace.jsonl merge=union\n";

/// Older shared vaults predate the LF rule (REQ-026-5j2): add it on the next sync.
fn ensure_line_endings(dir: &Path) -> Result<(), String> {
  let path = dir.join(".gitattributes");
  let current = fs::read_to_string(&path).unwrap_or_default();
  if current.lines().any(|l| l.trim() == EOL_RULE) {
    return Ok(());
  }
  fs::write(&path, format!("# Vault files stay LF on every platform.\n{EOL_RULE}\n{current}")).map_err(|e| e.to_string())
}

pub(crate) fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
  let mut cmd = Command::new("git");
  // No console window flashing up for each git call on Windows (REQ-026-5j2).
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }
  let out = cmd
    .args(args)
    .current_dir(cwd)
    // Never block on a credential prompt the user cannot see.
    .env("GIT_TERMINAL_PROMPT", "0")
    .output()
    .map_err(|e| format!("Could not run git: {e}"))?;
  if out.status.success() {
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
  } else {
    Err(format!("git {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
  }
}

pub fn is_shared(vault_dir: &Path) -> bool {
  vault_dir.join(".git").exists()
}

fn identity(vault_dir: &Path) -> String {
  git(vault_dir, &["config", "user.name"])
    .ok()
    .filter(|n| !n.is_empty())
    .or_else(|| std::env::var("USER").ok())
    .unwrap_or_else(|| "unknown".into())
}

#[derive(Serialize)]
pub struct VaultInfo {
  shared: bool,
  identity: String,
  /// The project folder is a git repo, so the vault can be shared.
  can_share: bool,
  /// The vault branch has been pushed (it has an upstream).
  published: bool,
}

#[tauri::command(async)]
pub fn vault_info(dir: String) -> VaultInfo {
  let dir = PathBuf::from(dir);
  let project = dir.parent().unwrap_or(&dir).to_path_buf();
  VaultInfo {
    shared: is_shared(&dir),
    identity: identity(&dir),
    can_share: git(&project, &["rev-parse", "--show-toplevel"]).is_ok(),
    published: git(&dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok(),
  }
}

#[derive(Serialize)]
pub struct SyncResult {
  received: bool,
  pushed: bool,
}

/// Commit local edits, rebase onto the remote vault branch, push.
#[tauri::command(async)]
pub fn sync_vault(dir: String) -> Result<SyncResult, String> {
  let dir = PathBuf::from(dir);
  if !is_shared(&dir) {
    return Ok(SyncResult { received: false, pushed: false });
  }
  ensure_line_endings(&dir)?;
  git(&dir, &["add", "-A"])?;
  if !git(&dir, &["status", "--porcelain"])?.is_empty() {
    let msg = format!("Charter: update by {}", identity(&dir));
    git(&dir, &["commit", "-q", "-m", &msg])?;
  }
  if git(&dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_err() {
    return Ok(SyncResult { received: false, pushed: false });
  }
  git(&dir, &["fetch", "-q"])?;
  let incoming: u32 = git(&dir, &["rev-list", "--count", "HEAD..@{u}"])?.parse().unwrap_or(0);
  if incoming > 0 {
    if let Err(err) = git(&dir, &["rebase", "-q", "@{u}"]) {
      let _ = git(&dir, &["rebase", "--abort"]);
      return Err(format!("Sync conflict: two people edited the same document. {err}"));
    }
  }
  let outgoing: u32 = git(&dir, &["rev-list", "--count", "@{u}..HEAD"])?.parse().unwrap_or(0);
  if outgoing > 0 {
    git(&dir, &["push", "-q"])?;
  }
  Ok(SyncResult { received: incoming > 0, pushed: outgoing > 0 })
}

fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
  fs::create_dir_all(to).map_err(|e| e.to_string())?;
  for entry in fs::read_dir(from).map_err(|e| e.to_string())? {
    let entry = entry.map_err(|e| e.to_string())?;
    let target = to.join(entry.file_name());
    if entry.path().is_dir() {
      copy_dir(&entry.path(), &target)?;
    } else {
      fs::copy(entry.path(), &target).map_err(|e| e.to_string())?;
    }
  }
  Ok(())
}

/// Move the vault onto its own `charter` branch, checked out at `.charter/`, and push it.
/// Returns notes about changes staged on the code branch.
#[tauri::command(async)]
pub fn share_vault(project: String) -> Result<Vec<String>, String> {
  let project = PathBuf::from(project);
  let vault = project.join(VAULT_DIR);
  if !vault.join("charter.yaml").is_file() {
    return Err(format!("No Charter vault at {}", vault.display()));
  }
  if is_shared(&vault) {
    return Err("This vault is already shared.".into());
  }
  git(&project, &["rev-parse", "--show-toplevel"]).map_err(|_| "This project is not a git repository.".to_string())?;
  if git(&project, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{VAULT_BRANCH}")]).is_ok() {
    return Err(format!("A '{VAULT_BRANCH}' branch already exists in this repo. Rename or delete it first."));
  }

  // 1. Orphan branch with the current vault contents, built in a temporary worktree.
  let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
  let tmp = std::env::temp_dir().join(format!("charter-share-{}-{nanos}", std::process::id()));
  let tmp_s = tmp.to_string_lossy().into_owned();
  git(&project, &["worktree", "add", "-q", "--orphan", "-b", VAULT_BRANCH, &tmp_s])?;
  copy_dir(&vault, &tmp)?;
  fs::write(tmp.join(".gitattributes"), VAULT_GITATTRIBUTES).map_err(|e| e.to_string())?;
  git(&tmp, &["add", "-A"])?;
  git(&tmp, &["commit", "-q", "-m", "Charter: start shared vault"])?;
  git(&project, &["worktree", "remove", &tmp_s])?;

  // 2. Stop tracking the vault on the code branch and ignore it there.
  let mut notes = Vec::new();
  if git(&project, &["ls-files", "--error-unmatch", VAULT_DIR]).is_ok() {
    git(&project, &["rm", "-r", "-q", "--cached", VAULT_DIR])?;
    notes.push(format!("Stopped tracking {VAULT_DIR}/ on the code branch (staged, not committed)."));
  }
  let ignore = project.join(".gitignore");
  let current = fs::read_to_string(&ignore).unwrap_or_default();
  if !current.lines().any(|l| l.trim() == ".charter/" || l.trim() == ".charter") {
    let sep = if current.is_empty() || current.ends_with('\n') { "" } else { "\n" };
    let line = format!("{current}{sep}# Charter vault lives on the '{VAULT_BRANCH}' branch\n{VAULT_DIR}/\n");
    fs::write(&ignore, line).map_err(|e| e.to_string())?;
    git(&project, &["add", ".gitignore"])?;
    notes.push(format!("Added {VAULT_DIR}/ to .gitignore (staged, not committed)."));
  }

  // 3. Replace the folder with a worktree of the vault branch.
  fs::remove_dir_all(&vault).map_err(|e| e.to_string())?;
  git(&project, &["worktree", "add", "-q", VAULT_DIR, VAULT_BRANCH])?;

  // 4. Publish so teammates can join.
  if git(&project, &["remote", "get-url", "origin"]).is_ok() {
    git(&vault, &["push", "-q", "-u", "origin", VAULT_BRANCH])?;
    notes.push("Pushed the 'charter' branch. Teammates can join with this repo's URL.".into());
  } else {
    notes.push("No 'origin' remote yet: add one, then sync to publish the vault.".into());
  }
  Ok(notes)
}

/// Get a shared vault without the code: clone only the `charter` branch into `<project>/.charter`.
#[tauri::command(async)]
pub fn join_vault(url: String, project: String) -> Result<String, String> {
  let project = PathBuf::from(project);
  let vault = project.join(VAULT_DIR);
  if vault.exists() {
    return Err(format!("{} already exists.", vault.display()));
  }
  fs::create_dir_all(&project).map_err(|e| e.to_string())?;
  let vault_s = vault.to_string_lossy().into_owned();
  git(&project, &["clone", "-q", "--single-branch", "--branch", VAULT_BRANCH, &url, &vault_s])?;
  Ok(project.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn sh(cwd: &Path, args: &[&str]) {
    git(cwd, args).unwrap();
  }

  #[test]
  fn share_join_and_sync_round_trip() {
    let root = std::env::temp_dir().join(format!("charter-sync-rs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let remote = root.join("remote.git");
    let dev = root.join("dev");
    fs::create_dir_all(&dev).unwrap();
    sh(&root, &["init", "-q", "--bare", remote.to_str().unwrap()]);
    sh(&dev, &["init", "-q", "-b", "main"]);
    sh(&dev, &["config", "user.name", "Dana"]);
    sh(&dev, &["config", "user.email", "d@x"]);
    fs::create_dir_all(dev.join(".charter/changes")).unwrap();
    fs::write(dev.join(".charter/charter.yaml"), "name: T\nformat: 1\n").unwrap();
    fs::write(dev.join("app.js"), "1").unwrap();
    sh(&dev, &["add", "-A"]);
    sh(&dev, &["commit", "-qm", "init"]);
    sh(&dev, &["remote", "add", "origin", remote.to_str().unwrap()]);
    fs::write(dev.join("app.js"), "uncommitted work").unwrap();

    let notes = share_vault(dev.to_string_lossy().into()).unwrap();
    assert!(notes.iter().any(|n| n.contains("Pushed")));
    assert!(is_shared(&dev.join(".charter")));
    assert_eq!(fs::read_to_string(dev.join("app.js")).unwrap(), "uncommitted work");

    let ba = root.join("ba");
    join_vault(remote.to_string_lossy().into(), ba.to_string_lossy().into()).unwrap();
    let ba_vault = ba.join(".charter");
    sh(&ba_vault, &["config", "user.name", "Bea"]);
    sh(&ba_vault, &["config", "user.email", "b@x"]);
    assert!(ba_vault.join("charter.yaml").is_file());
    assert!(!ba.join("app.js").exists(), "analyst must not get the code");

    // Dev proposes, analyst receives it.
    fs::create_dir_all(dev.join(".charter/changes")).unwrap();
    fs::write(dev.join(".charter/changes/CR-001-a.md"), "status: proposed").unwrap();
    assert!(sync_vault(dev.join(".charter").to_string_lossy().into()).unwrap().pushed);
    assert!(sync_vault(ba_vault.to_string_lossy().into()).unwrap().received);
    assert!(ba_vault.join("changes/CR-001-a.md").is_file());

    // Analyst approves, dev receives it.
    fs::write(ba_vault.join("changes/CR-001-a.md"), "status: approved").unwrap();
    sync_vault(ba_vault.to_string_lossy().into()).unwrap();
    assert!(sync_vault(dev.join(".charter").to_string_lossy().into()).unwrap().received);
    assert_eq!(fs::read_to_string(dev.join(".charter/changes/CR-001-a.md")).unwrap(), "status: approved");

    fs::remove_dir_all(&root).unwrap();
  }
}
