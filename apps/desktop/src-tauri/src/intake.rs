//! Intake (REQ-029-f0w, REQ-035). Charter has no email connection of its own: the
//! user's AI agent loads emails into the vault's `intake/` folder through the MCP
//! tool `charter_add_intake`. The app only runs the user's AI tool to classify them.

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter};

/// Run the user's AI tool in the project folder to classify waiting intake items.
/// Streams each output line as a `classify-output` event; returns the exit code.
#[tauri::command(async)]
pub fn classify_intake(app: AppHandle, project: String, command: String) -> Result<i32, String> {
  let mut cmd = if cfg!(windows) {
    let mut c = Command::new("cmd");
    c.args(["/C", &command]);
    c
  } else {
    let mut c = Command::new("sh");
    c.args(["-c", &command]);
    c
  };
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
  }
  let mut child = cmd
    .current_dir(&project)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .map_err(|e| format!("Couldn't run the AI command: {e}"))?;
  let stderr = child.stderr.take();
  let app_err = app.clone();
  let err_thread = std::thread::spawn(move || {
    if let Some(err) = stderr {
      for line in BufReader::new(err).lines().map_while(Result::ok) {
        let _ = app_err.emit("classify-output", line);
      }
    }
  });
  if let Some(out) = child.stdout.take() {
    for line in BufReader::new(out).lines().map_while(Result::ok) {
      let _ = app.emit("classify-output", line);
    }
  }
  let _ = err_thread.join();
  let status = child.wait().map_err(|e| e.to_string())?;
  Ok(status.code().unwrap_or(-1))
}
