mod intake;
mod setup;
mod git;

use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

const VAULT_DIR: &str = ".charter";
const DOC_FOLDERS: [&str; 6] = ["requirements", "exclusions", "changes", "topics", "intake", "bugs"];
const ALLOWED_EXTENSIONS: [&str; 3] = ["md", "yaml", "jsonl"];

#[derive(Serialize)]
struct VaultFile {
  /// Path relative to the vault directory, always with `/` separators.
  rel: String,
  content: String,
}

#[derive(Serialize)]
struct VaultSnapshot {
  /// Absolute path of the `.charter` directory.
  dir: String,
  /// Absolute path of the project folder that contains it.
  project: String,
  files: Vec<VaultFile>,
}

/// Accept either a project folder or the `.charter` folder itself.
fn vault_dir_for(path: &Path) -> PathBuf {
  if path.file_name().is_some_and(|n| n == VAULT_DIR) {
    path.to_path_buf()
  } else {
    path.join(VAULT_DIR)
  }
}

fn read_text(dir: &Path, rel: &str, files: &mut Vec<VaultFile>) -> Result<(), String> {
  let path = dir.join(rel);
  if path.is_file() {
    let content = fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    files.push(VaultFile { rel: rel.to_string(), content });
  }
  Ok(())
}

/// Read every document in a vault. Errors with `NO_VAULT` if the folder has none.
#[tauri::command]
fn open_vault(path: String) -> Result<VaultSnapshot, String> {
  let dir = vault_dir_for(Path::new(&path));
  if !dir.join("charter.yaml").is_file() {
    return Err("NO_VAULT".into());
  }
  let mut files = Vec::new();
  for rel in ["charter.yaml", "prd.md", "brd.md", "free-build.jsonl"] {
    read_text(&dir, rel, &mut files)?;
  }
  for folder in DOC_FOLDERS {
    let Ok(entries) = fs::read_dir(dir.join(folder)) else { continue };
    let mut names: Vec<String> = entries
      .filter_map(|e| e.ok())
      .map(|e| e.file_name().to_string_lossy().into_owned())
      .filter(|n| n.ends_with(".md"))
      .collect();
    names.sort();
    for name in names {
      read_text(&dir, &format!("{folder}/{name}"), &mut files)?;
    }
  }
  let project = dir.parent().unwrap_or(&dir).to_string_lossy().into_owned();
  Ok(VaultSnapshot { dir: dir.to_string_lossy().into_owned(), project, files })
}

/// AI agents whose Charter MCP server is running for this vault on this computer:
/// a presence file refreshed within the last 30 seconds (REQ-032-ml5).
#[tauri::command]
fn connected_agents(dir: String) -> Vec<String> {
  let agents = Path::new(&dir).join(".sessions").join("agents");
  let Ok(entries) = fs::read_dir(agents) else { return Vec::new() };
  let fresh = std::time::Duration::from_secs(30);
  entries
    .filter_map(|e| e.ok())
    .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
    .filter(|e| e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age <= fresh))
    .filter_map(|e| fs::read_to_string(e.path()).ok())
    .filter_map(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    .map(|v| v.get("name").and_then(|n| n.as_str()).unwrap_or("AI agent").to_string())
    .collect()
}

/// A link the app may open in the browser: https only, no spaces or control characters.
fn safe_link(url: &str) -> bool {
  url.starts_with("https://") && url.len() > 8 && !url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"')
}

/// Open a link in the system's default browser, not inside the app (REQ-043-4ft, REQ-044-b3f).
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
  use std::process::{Command, Stdio};
  if !safe_link(&url) {
    return Err(format!("Not an https link: {url}"));
  }
  let mut cmd = if cfg!(windows) {
    // rundll32 takes the URL as one argument, so `&` in it isn't read as a shell operator (as `cmd /C start` would).
    let mut c = Command::new("rundll32");
    c.args(["url.dll,FileProtocolHandler", &url]);
    c
  } else if cfg!(target_os = "macos") {
    let mut c = Command::new("open");
    c.arg(&url);
    c
  } else {
    let mut c = Command::new("xdg-open");
    c.arg(&url);
    c
  };
  cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
    .spawn()
    .map(|_| ())
    .map_err(|e| format!("Could not open a browser: {e}"))
}

/// Try to open a terminal window in the project folder so the user can start their AI agent
/// there (REQ-033-jxy). Tries the platform's terminals in turn; errors if none could be started.
#[tauri::command]
fn open_terminal(project: String) -> Result<(), String> {
  use std::process::{Command, Stdio};
  let dir = Path::new(&project);
  if !dir.is_dir() {
    return Err(format!("{project} is not a folder"));
  }
  let mut candidates: Vec<(String, Vec<String>)> = Vec::new();
  if cfg!(target_os = "macos") {
    candidates.push(("open".into(), vec!["-a".into(), "Terminal".into(), project.clone()]));
  } else if cfg!(windows) {
    candidates.push(("wt".into(), vec!["-d".into(), project.clone()]));
    candidates.push(("cmd".into(), vec!["/C".into(), "start".into(), "".into(), "cmd".into(), "/K".into()]));
  } else {
    if let Ok(t) = std::env::var("TERMINAL") {
      if !t.trim().is_empty() {
        candidates.push((t.trim().to_string(), Vec::new()));
      }
    }
    for t in [
      "xdg-terminal-exec",
      "x-terminal-emulator",
      "gnome-terminal",
      "konsole",
      "ghostty",
      "alacritty",
      "kitty",
      "foot",
      "wezterm",
      "xfce4-terminal",
      "xterm",
    ] {
      candidates.push((t.into(), Vec::new()));
    }
  }
  for (program, args) in candidates {
    let spawned = Command::new(&program)
      .args(&args)
      .current_dir(dir)
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .spawn();
    if spawned.is_ok() {
      return Ok(());
    }
  }
  Err("No terminal app could be started. Open a terminal in the project folder yourself.".into())
}

/// Resolve `rel` inside the vault, refusing anything that could escape it.
fn safe_path(dir: &str, rel: &str) -> Result<PathBuf, String> {
  let dir = Path::new(dir);
  if dir.file_name().is_none_or(|n| n != VAULT_DIR) {
    return Err(format!("Not a Charter vault directory: {}", dir.display()));
  }
  let rel_path = Path::new(rel);
  if !rel_path.components().all(|c| matches!(c, Component::Normal(_))) {
    return Err(format!("Invalid path: {rel}"));
  }
  let ext = rel_path.extension().and_then(|e| e.to_str()).unwrap_or("");
  if !ALLOWED_EXTENSIONS.contains(&ext) {
    return Err(format!("Refusing to write .{ext} files: {rel}"));
  }
  Ok(dir.join(rel_path))
}

/// Write a vault file. With `create_new`, fails instead of overwriting an existing file.
#[tauri::command]
fn write_vault_file(dir: String, rel: String, content: String, create_new: bool) -> Result<(), String> {
  let path = safe_path(&dir, &rel)?;
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
  }
  let mut options = fs::OpenOptions::new();
  options.write(true);
  if create_new {
    options.create_new(true);
  } else {
    options.create(true).truncate(true);
  }
  let mut file = options.open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
  file.write_all(content.as_bytes()).map_err(|e| e.to_string())
}

/// Delete one entry (requirement, exclusion, change request or topic). The PRD, BRD,
/// config and trace log can never be removed this way.
#[tauri::command]
fn remove_vault_file(dir: String, rel: String) -> Result<(), String> {
  let folder = rel.split('/').next().unwrap_or("");
  if !DOC_FOLDERS.contains(&folder) || !rel.ends_with(".md") {
    return Err(format!("Only requirements, exclusions, change requests and topics can be removed: {rel}"));
  }
  let path = safe_path(&dir, &rel)?;
  fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .invoke_handler(tauri::generate_handler![
      open_vault,
      connected_agents,
      open_terminal,
      open_link,
      write_vault_file,
      remove_vault_file,
      intake::classify_intake,
      setup::setup_project,
      setup::connect_ai,
      setup::ai_server,
      git::vault_info,
      git::convert_vault,
      git::set_vault_storage,
      git::vault_in_history,
      git::remove_vault_history
    ])
    .setup(|app| {
      // Keep the bundled MCP server installed at its stable path (REQ-028-vtg). Best effort:
      // setup and "Set up AI connection" install it again if this fails.
      {
        use tauri::Manager;
        if let Ok(data) = app.path().app_data_dir() {
          let _ = setup::install_server(&data);
        }
      }
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_plain_https_links_open() {
    assert!(safe_link("https://github.com/dleadmanps"));
    assert!(safe_link("https://buy.stripe.com/abc?x=1&y=2"));
    for bad in ["http://example.com", "file:///etc/passwd", "https://", "https://a b", "https://a\"b", "javascript:alert(1)", "--help"] {
      assert!(!safe_link(bad), "{bad}");
    }
  }

  #[test]
  fn safe_path_rejects_escapes_and_bad_types() {
    let dir = "/tmp/project/.charter";
    assert!(safe_path(dir, "requirements/REQ-001-x.md").is_ok());
    assert!(safe_path(dir, "../secret.md").is_err());
    assert!(safe_path(dir, "/etc/passwd.md").is_err());
    assert!(safe_path(dir, "run.sh").is_err());
    assert!(safe_path("/tmp/project", "prd.md").is_err());
  }

  #[test]
  fn remove_only_deletes_entries() {
    let root = std::env::temp_dir().join(format!("charter-rm-{}", std::process::id()));
    let dir = root.join(VAULT_DIR);
    let dir_s = dir.to_string_lossy().into_owned();
    let _ = fs::remove_dir_all(&root);
    write_vault_file(dir_s.clone(), "prd.md".into(), "prd".into(), true).unwrap();
    write_vault_file(dir_s.clone(), "exclusions/OOS-004.md".into(), "x".into(), true).unwrap();
    assert!(remove_vault_file(dir_s.clone(), "prd.md".into()).is_err());
    assert!(remove_vault_file(dir_s.clone(), "trace.jsonl".into()).is_err());
    assert!(remove_vault_file(dir_s.clone(), "exclusions/../prd.md".into()).is_err());
    remove_vault_file(dir_s.clone(), "exclusions/OOS-004.md".into()).unwrap();
    assert!(!dir.join("exclusions/OOS-004.md").exists());
    assert!(dir.join("prd.md").exists());
    fs::remove_dir_all(&root).unwrap();
  }

  #[test]
  fn open_and_write_round_trip() {
    let root = std::env::temp_dir().join(format!("charter-rs-{}", std::process::id()));
    let dir = root.join(VAULT_DIR);
    let dir_s = dir.to_string_lossy().into_owned();
    let _ = fs::remove_dir_all(&root);
    assert_eq!(open_vault(root.to_string_lossy().into()).err().as_deref(), Some("NO_VAULT"));

    write_vault_file(dir_s.clone(), "charter.yaml".into(), "name: T\nformat: 1\n".into(), true).unwrap();
    write_vault_file(dir_s.clone(), "changes/CR-001-a.md".into(), "one".into(), true).unwrap();
    // create_new must not clobber an existing file; a plain write must.
    assert!(write_vault_file(dir_s.clone(), "changes/CR-001-a.md".into(), "x".into(), true).is_err());
    write_vault_file(dir_s.clone(), "changes/CR-001-a.md".into(), "two".into(), false).unwrap();

    let snap = open_vault(root.to_string_lossy().into()).unwrap();
    let rels: Vec<_> = snap.files.iter().map(|f| f.rel.as_str()).collect();
    assert_eq!(rels, ["charter.yaml", "changes/CR-001-a.md"]);
    assert_eq!(snap.files[1].content, "two");
    fs::remove_dir_all(&root).unwrap();
  }
}
