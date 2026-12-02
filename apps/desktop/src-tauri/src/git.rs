//! Git helpers for the vault. Mirrors `packages/core/src/git.ts`. Charter keeps the
//! vault as an ordinary `.charter/` folder (REQ-034-bpn), either committed with the code
//! or kept local and git-ignored (REQ-042-3ly), and never commits, pulls or pushes it.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const VAULT_DIR: &str = ".charter";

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
    // Removing the vault from history (REQ-042-3ly) uses filter-branch without its pause.
    .env("FILTER_BRANCH_SQUELCH_WARNING", "1")
    .output()
    .map_err(|e| format!("Could not run git: {e}"))?;
  if out.status.success() {
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
  } else {
    Err(format!("git {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim()))
  }
}

/// A vault from before REQ-034-bpn: `.charter/` is a git worktree of a separate `charter` branch.
pub fn is_worktree_vault(vault_dir: &Path) -> bool {
  vault_dir.join(".git").is_file()
}

fn identity(vault_dir: &Path) -> String {
  git(vault_dir, &["config", "user.name"])
    .ok()
    .filter(|n| !n.is_empty())
    .or_else(|| std::env::var("USER").ok())
    .or_else(|| std::env::var("USERNAME").ok())
    .unwrap_or_else(|| "unknown".into())
}

#[derive(Serialize)]
pub struct VaultInfo {
  identity: String,
}

#[tauri::command(async)]
pub fn vault_info(dir: String) -> VaultInfo {
  VaultInfo { identity: identity(&PathBuf::from(dir)) }
}

fn copy_dir(from: &Path, to: &Path, skip: &Path) -> Result<(), String> {
  fs::create_dir_all(to).map_err(|e| e.to_string())?;
  for entry in fs::read_dir(from).map_err(|e| e.to_string())? {
    let entry = entry.map_err(|e| e.to_string())?;
    if entry.path() == skip {
      continue;
    }
    let target = to.join(entry.file_name());
    if entry.path().is_dir() {
      copy_dir(&entry.path(), &target, skip)?;
    } else {
      fs::copy(entry.path(), &target).map_err(|e| e.to_string())?;
    }
  }
  Ok(())
}

fn is_vault_line(l: &str) -> bool {
  matches!(l.trim(), ".charter/" | ".charter" | "/.charter/" | "/.charter")
}

/// Comment written above the `.charter/` line for a Keep local vault (REQ-042-3ly).
const VAULT_IGNORE_COMMENT: &str = "# Charter vault: kept on this computer only";

/// `.gitignore` without the lines that ignore `.charter/` (and the Charter comment above them).
fn without_vault_ignore(text: &str) -> String {
  let lines: Vec<&str> = text.split('\n').collect();
  lines
    .iter()
    .enumerate()
    .filter(|(i, l)| {
      if is_vault_line(l) {
        return false;
      }
      !(l.trim().starts_with("# Charter vault") && lines.get(i + 1).is_some_and(|n| is_vault_line(n)))
    })
    .map(|(_, l)| *l)
    .collect::<Vec<_>>()
    .join("\n")
}

/// Turn a worktree vault into an ordinary `.charter/` folder on the code branch (REQ-034-bpn).
/// Keeps every vault file, removes `.charter/` from `.gitignore`, stages both (no commit).
/// The local `charter` branch is left as it is. Returns what was done; empty if nothing to do.
#[tauri::command(async)]
pub fn convert_vault(project: String) -> Result<Vec<String>, String> {
  let project = PathBuf::from(project);
  let vault = project.join(VAULT_DIR);
  if !is_worktree_vault(&vault) {
    return Ok(Vec::new());
  }
  let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
  let tmp = std::env::temp_dir().join(format!("charter-convert-{}-{nanos}", std::process::id()));
  copy_dir(&vault, &tmp, &vault.join(".git"))?;
  git(&project, &["worktree", "remove", "--force", VAULT_DIR])?;
  copy_dir(&tmp, &vault, &tmp.join(".git"))?;
  let _ = fs::remove_dir_all(&tmp);
  // The LF / union-merge rules only mattered for syncing between devices.
  let _ = fs::remove_file(vault.join(".gitattributes"));

  let mut steps = vec![format!("Moved the vault off the 'charter' branch into an ordinary {VAULT_DIR}/ folder (the branch is kept, unchanged)")];
  let ignore = project.join(".gitignore");
  if let Ok(before) = fs::read_to_string(&ignore) {
    let after = without_vault_ignore(&before);
    if after != before {
      fs::write(&ignore, after).map_err(|e| e.to_string())?;
      git(&project, &["add", ".gitignore"])?;
      steps.push(format!("Removed {VAULT_DIR}/ from .gitignore"));
    }
  }
  git(&project, &["add", "--", VAULT_DIR])?;
  steps.push(format!("Staged {VAULT_DIR}/ on the code branch: commit it with your code"));
  Ok(steps)
}

/// `.gitignore` with `.charter/` ignored, or None when it already is.
fn with_vault_ignore(text: &str) -> Option<String> {
  if text.split('\n').any(is_vault_line) {
    return None;
  }
  let sep = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
  Some(format!("{text}{sep}{VAULT_IGNORE_COMMENT}\n{VAULT_DIR}/\n"))
}

fn in_repo(dir: &Path) -> bool {
  git(dir, &["rev-parse", "--show-toplevel"]).is_ok()
}

/// Where the vault goes (REQ-042-3ly), for git: `local` adds `.charter/` to `.gitignore` and
/// stops tracking it (files stay), `repo` removes the entry and stages `.charter/`. Staged, never
/// committed or pushed. `charter.yaml`'s `vault_storage` is written by the app. Mirrors `setVaultStorage`.
pub fn apply_storage(project: &Path, storage: &str) -> Result<Vec<String>, String> {
  let repo = in_repo(project);
  let ignore = project.join(".gitignore");
  let current = fs::read_to_string(&ignore).ok();
  let mut steps = Vec::new();
  if storage == "local" {
    if let Some(next) = with_vault_ignore(current.as_deref().unwrap_or("")) {
      fs::write(&ignore, next).map_err(|e| e.to_string())?;
      if repo {
        git(project, &["add", ".gitignore"])?;
      }
      steps.push(format!("Added {VAULT_DIR}/ to .gitignore"));
    }
    if repo && !git(project, &["ls-files", "--", VAULT_DIR])?.is_empty() {
      // -f: the staged copy may differ from the file; --cached never touches the files on disk.
      git(project, &["rm", "-r", "-q", "-f", "--cached", "--", VAULT_DIR])?;
      steps.push(format!("Stopped tracking {VAULT_DIR}/ (its files stay on this computer): commit this with your code"));
    }
  } else {
    if let Some(before) = current {
      let after = without_vault_ignore(&before);
      if after != before {
        fs::write(&ignore, after).map_err(|e| e.to_string())?;
        if repo {
          git(project, &["add", ".gitignore"])?;
        }
        steps.push(format!("Removed {VAULT_DIR}/ from .gitignore"));
      }
    }
    if repo {
      git(project, &["add", "--", VAULT_DIR])?;
      if !git(project, &["diff", "--cached", "--name-only", "--", VAULT_DIR])?.is_empty() {
        steps.push(format!("Staged {VAULT_DIR}/ on the code branch: commit it with your code"));
      }
    }
  }
  Ok(steps)
}

#[tauri::command(async)]
pub fn set_vault_storage(project: String, storage: String) -> Result<Vec<String>, String> {
  if storage != "local" && storage != "repo" {
    return Err(format!("Unknown vault storage: {storage}"));
  }
  apply_storage(&PathBuf::from(project), &storage)
}

/// Whether any commit (any branch, tag or remote branch) still contains `.charter/`.
#[tauri::command(async)]
pub fn vault_in_history(project: String) -> bool {
  let project = PathBuf::from(project);
  in_repo(&project) && git(&project, &["log", "--all", "-1", "--format=%H", "--", VAULT_DIR]).is_ok_and(|h| !h.is_empty())
}

/// Remove `.charter/` from every commit on the local branches and tags (REQ-042-3ly), keeping
/// the vault's files on disk. Other uncommitted changes must be committed or stashed first.
/// Local only: Charter never pushes. Mirrors `removeVaultFromHistory` in core.
#[tauri::command(async)]
pub fn remove_vault_history(project: String) -> Result<Vec<String>, String> {
  let project = PathBuf::from(project);
  if !in_repo(&project) {
    return Err("This project isn't a git repository.".into());
  }
  let status = git(&project, &["status", "--porcelain", "--untracked-files=no"])?;
  let others: Vec<&str> = status
    .lines()
    .filter(|l| l.len() > 3 && !l[3..].trim_start_matches('"').starts_with(".charter/"))
    .collect();
  if !others.is_empty() {
    return Err(format!("Commit or stash your other changes first, so rewriting history can't lose them:\n{}", others.join("\n")));
  }
  if !vault_in_history(project.to_string_lossy().into_owned()) {
    return Ok(Vec::new());
  }

  let vault = project.join(VAULT_DIR);
  let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
  let backup = std::env::temp_dir().join(format!("charter-history-{}-{nanos}", std::process::id()));
  if vault.is_dir() {
    copy_dir(&vault, &backup, Path::new(""))?;
  }
  // filter-branch needs a clean tree: put the vault's tracked files back as committed for now.
  let _ = git(&project, &["reset", "-q", "--", VAULT_DIR]);
  let _ = git(&project, &["checkout", "HEAD", "--", VAULT_DIR]);
  let filter = format!("git rm -r -q --cached --ignore-unmatch -- {VAULT_DIR}");
  let rewritten = git(&project, &["filter-branch", "--force", "--index-filter", &filter, "--prune-empty", "--tag-name-filter", "cat", "--", "--branches", "--tags"]);
  if backup.is_dir() {
    let _ = fs::remove_dir_all(&vault);
    copy_dir(&backup, &vault, Path::new(""))?;
    let _ = fs::remove_dir_all(&backup);
  }
  rewritten?;
  // Drop filter-branch's backup refs and the reflog so the old vault isn't kept locally.
  for r in git(&project, &["for-each-ref", "--format=%(refname)", "refs/original/"])?.lines().filter(|l| !l.is_empty()) {
    git(&project, &["update-ref", "-d", r])?;
  }
  git(&project, &["reflog", "expire", "--expire=now", "--all"])?;
  git(&project, &["gc", "-q", "--prune=now"])?;

  let mut steps = vec![format!("Removed {VAULT_DIR}/ from every commit on this repository's branches and tags (its files stay on this computer)")];
  if git(&project, &["remote"]).is_ok_and(|r| !r.is_empty()) {
    steps.push("Your remote still has the old history. Charter never pushes: update it yourself with git push --force-with-lease --all (and --tags)".into());
  }
  if git(&project, &["branch", "--list", "charter"]).is_ok_and(|b| !b.is_empty()) {
    steps.push("The 'charter' branch from older Charter versions still holds a copy of the vault: delete it with git branch -D charter if you don't need it".into());
  }
  Ok(steps)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn sh(cwd: &Path, args: &[&str]) {
    git(cwd, args).unwrap();
  }

  #[test]
  fn converts_a_worktree_vault_once_and_keeps_everything() {
    let root = std::env::temp_dir().join(format!("charter-convert-rs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let dev = root.join("dev");
    fs::create_dir_all(&dev).unwrap();
    sh(&dev, &["init", "-q", "-b", "main"]);
    sh(&dev, &["config", "user.name", "Dana"]);
    sh(&dev, &["config", "user.email", "d@x"]);
    fs::write(dev.join("app.js"), "1").unwrap();
    fs::write(dev.join(".gitignore"), "target/\n# Charter vault lives on the 'charter' branch\n.charter/\n").unwrap();
    sh(&dev, &["add", "-A"]);
    sh(&dev, &["commit", "-qm", "init"]);
    sh(&dev, &["worktree", "add", "-q", "--orphan", "-b", "charter", ".charter"]);
    let vault = dev.join(".charter");
    fs::create_dir_all(vault.join("changes")).unwrap();
    fs::write(vault.join("charter.yaml"), "name: T\nformat: 1\n").unwrap();
    fs::write(vault.join(".gitattributes"), "* text=auto eol=lf\n").unwrap();
    sh(&vault, &["add", "-A"]);
    sh(&vault, &["commit", "-qm", "vault"]);
    fs::write(vault.join("changes/CR-001-a.md"), "status: proposed").unwrap();
    fs::write(dev.join("app.js"), "uncommitted work").unwrap();

    let steps = convert_vault(dev.to_string_lossy().into()).unwrap();
    assert_eq!(steps.len(), 3);
    assert!(!vault.join(".git").exists());
    assert!(!vault.join(".gitattributes").exists());
    assert_eq!(fs::read_to_string(vault.join("changes/CR-001-a.md")).unwrap(), "status: proposed");
    assert_eq!(fs::read_to_string(dev.join("app.js")).unwrap(), "uncommitted work");
    assert_eq!(fs::read_to_string(dev.join(".gitignore")).unwrap(), "target/\n");
    assert!(git(&dev, &["diff", "--cached", "--name-only"]).unwrap().contains(".charter/charter.yaml"));
    assert!(!git(&dev, &["branch", "--list", "charter"]).unwrap().is_empty());
    assert!(convert_vault(dev.to_string_lossy().into()).unwrap().is_empty());

    fs::remove_dir_all(&root).unwrap();
  }

  #[test]
  fn keep_local_stops_tracking_and_history_removal_keeps_the_files() {
    let dev = std::env::temp_dir().join(format!("charter-history-rs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dev);
    fs::create_dir_all(dev.join(".charter")).unwrap();
    sh(&dev, &["init", "-q", "-b", "main"]);
    sh(&dev, &["config", "user.name", "Dana"]);
    sh(&dev, &["config", "user.email", "d@x"]);
    fs::write(dev.join("app.js"), "1").unwrap();
    fs::write(dev.join(".charter/prd.md"), "# Secret").unwrap();
    sh(&dev, &["add", "-A"]);
    sh(&dev, &["commit", "-qm", "init"]);
    sh(&dev, &["tag", "-a", "v1", "-m", "release"]);
    let p = dev.to_string_lossy().into_owned();

    assert_eq!(apply_storage(&dev, "local").unwrap().len(), 2);
    assert_eq!(fs::read_to_string(dev.join(".gitignore")).unwrap(), format!("{VAULT_IGNORE_COMMENT}\n.charter/\n"));
    assert!(git(&dev, &["ls-files", "--", ".charter"]).unwrap().is_empty());
    assert!(remove_vault_history(p.clone()).unwrap_err().starts_with("Commit or stash"));
    sh(&dev, &["commit", "-qm", "local", "--", ".gitignore"]);
    fs::write(dev.join(".charter/prd.md"), "# Newer").unwrap();

    assert!(vault_in_history(p.clone()));
    assert_eq!(remove_vault_history(p.clone()).unwrap().len(), 1);
    assert!(!vault_in_history(p.clone()));
    assert!(git(&dev, &["ls-tree", "-r", "--name-only", "v1"]).unwrap().split('\n').all(|f| !f.starts_with(".charter/")));
    assert_eq!(fs::read_to_string(dev.join(".charter/prd.md")).unwrap(), "# Newer");
    assert_eq!(git(&dev, &["status", "--porcelain"]).unwrap(), "");

    assert!(apply_storage(&dev, "repo").unwrap().iter().any(|s| s.starts_with("Removed .charter/")));
    assert!(git(&dev, &["ls-files", "--", ".charter"]).unwrap().contains(".charter/prd.md"));
    let _ = fs::remove_dir_all(&dev);
  }
}
