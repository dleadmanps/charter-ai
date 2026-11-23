//! Email intake (REQ-029-f0w): a read-only Gmail connection over IMAP with an app
//! password. Emails from watched senders are written to the vault's `intake/`
//! folder, one file per email, named by a hash of its Message-ID so the same email
//! is never added twice (even when two people are connected).

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager};

const IMAP_HOST: &str = "imap.gmail.com";
const IMAP_PORT: u16 = 993;
const FIRST_CHECK_DAYS: i64 = 14;
const MAX_BODY_CHARS: usize = 20_000;
const KEYRING_SERVICE: &str = "dev.charter.app";
const KEYRING_USER: &str = "gmail";

#[derive(Serialize, Deserialize, Clone)]
struct Credentials {
  email: String,
  password: String,
}

#[derive(Serialize)]
pub struct IntakeStatus {
  connected: bool,
  email: Option<String>,
  /// "keychain" or "file": where the app password is kept on this computer.
  storage: Option<String>,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
  app.path().app_data_dir().map_err(|e| e.to_string())
}

fn cred_file(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(data_dir(app)?.join("gmail.json"))
}

fn keyring_entry() -> Option<keyring::Entry> {
  keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).ok()
}

/// Saved credentials and where they live. Keychain first; a user-only file when there's no keychain.
fn load_credentials(app: &AppHandle) -> Option<(Credentials, &'static str)> {
  if let Some(entry) = keyring_entry() {
    if let Ok(secret) = entry.get_password() {
      if let Ok(c) = serde_json::from_str(&secret) {
        return Some((c, "keychain"));
      }
    }
  }
  let text = fs::read_to_string(cred_file(app).ok()?).ok()?;
  serde_json::from_str(&text).ok().map(|c| (c, "file"))
}

fn save_credentials(app: &AppHandle, creds: &Credentials) -> Result<&'static str, String> {
  let secret = serde_json::to_string(creds).map_err(|e| e.to_string())?;
  if let Some(entry) = keyring_entry() {
    if entry.set_password(&secret).is_ok() && entry.get_password().is_ok() {
      let _ = fs::remove_file(cred_file(app)?);
      return Ok("keychain");
    }
  }
  // No keychain: a file only this user can read.
  let path = cred_file(app)?;
  fs::create_dir_all(path.parent().unwrap_or(Path::new("."))).map_err(|e| e.to_string())?;
  #[cfg(unix)]
  {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&path).map_err(|e| e.to_string())?;
    f.write_all(secret.as_bytes()).map_err(|e| e.to_string())?;
  }
  #[cfg(not(unix))]
  fs::write(&path, secret).map_err(|e| e.to_string())?; // In the user's own AppData profile.
  Ok("file")
}

type Session = imap::Session<native_tls::TlsStream<std::net::TcpStream>>;

fn login(creds: &Credentials) -> Result<Session, String> {
  let tls = native_tls::TlsConnector::builder().build().map_err(|e| e.to_string())?;
  let client = imap::connect((IMAP_HOST, IMAP_PORT), IMAP_HOST, &tls).map_err(|e| format!("Couldn't reach Gmail: {e}"))?;
  client.login(&creds.email, &creds.password).map_err(|(e, _)| {
    format!("Gmail didn't accept that address and app password ({e}). Check both, and that IMAP access is allowed.")
  })
}

#[tauri::command(async)]
pub fn intake_status(app: AppHandle) -> IntakeStatus {
  match load_credentials(&app) {
    Some((c, storage)) => IntakeStatus { connected: true, email: Some(c.email), storage: Some(storage.into()) },
    None => IntakeStatus { connected: false, email: None, storage: None },
  }
}

/// Check the address and app password against Gmail (read-only), then keep them on this computer.
#[tauri::command(async)]
pub fn intake_connect(app: AppHandle, email: String, password: String) -> Result<IntakeStatus, String> {
  let creds = Credentials { email: email.trim().to_string(), password: password.replace(' ', "") };
  let mut session = login(&creds)?;
  session.examine("INBOX").map_err(|e| e.to_string())?;
  let _ = session.logout();
  let storage = save_credentials(&app, &creds)?;
  Ok(IntakeStatus { connected: true, email: Some(creds.email), storage: Some(storage.into()) })
}

#[tauri::command(async)]
pub fn intake_disconnect(app: AppHandle) -> Result<(), String> {
  if let Some(entry) = keyring_entry() {
    let _ = entry.delete_credential();
  }
  let path = cred_file(&app)?;
  if path.exists() {
    fs::remove_file(path).map_err(|e| e.to_string())?;
  }
  Ok(())
}

/// When each vault was last checked, on this computer.
fn state_file(app: &AppHandle) -> Result<PathBuf, String> {
  Ok(data_dir(app)?.join("intake-state.json"))
}

fn imap_date(days_ago: i64) -> String {
  let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0) - days_ago * 86_400;
  let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
  const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  format!("{d}-{}-{y}", MONTHS[(m - 1) as usize])
}

/// Days since 1970-01-01 to (year, month, day). Howard Hinnant's algorithm.
fn civil_from_days(z: i64) -> (i64, i64, i64) {
  let z = z + 719_468;
  let era = z.div_euclid(146_097);
  let doe = z - era * 146_097;
  let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
  let y = yoe + era * 400;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = doy - (153 * mp + 2) / 5 + 1;
  let m = if mp < 10 { mp + 3 } else { mp - 9 };
  (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn intake_id(message_id: &str) -> String {
  let hash = Sha256::digest(message_id.trim().as_bytes());
  let hex: String = hash.iter().take(5).map(|b| format!("{b:02x}")).collect();
  format!("INT-{hex}")
}

fn yaml_str(s: &str) -> String {
  serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// Plain text of an email: the text/plain part, or the HTML part with tags removed.
fn body_text(mail: &mailparse::ParsedMail) -> String {
  fn find<'a>(m: &'a mailparse::ParsedMail<'a>, mime: &str) -> Option<&'a mailparse::ParsedMail<'a>> {
    if m.subparts.is_empty() {
      return (m.ctype.mimetype == mime).then_some(m);
    }
    m.subparts.iter().find_map(|p| find(p, mime))
  }
  let text = if let Some(p) = find(mail, "text/plain") {
    p.get_body().unwrap_or_default()
  } else if let Some(p) = find(mail, "text/html") {
    let html = p.get_body().unwrap_or_default();
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
      match c {
        '<' => in_tag = true,
        '>' => {
          in_tag = false;
          out.push(' ');
        }
        _ if !in_tag => out.push(c),
        _ => {}
      }
    }
    out
  } else {
    mail.get_body().unwrap_or_default()
  };
  let text = text.replace("\r\n", "\n");
  if text.chars().count() > MAX_BODY_CHARS {
    text.chars().take(MAX_BODY_CHARS).collect::<String>() + "\n…"
  } else {
    text
  }
}

/// The intake file for one email, or None if it isn't from a watched sender.
pub fn intake_file(raw: &[u8], watch: &HashSet<String>) -> Option<(String, String)> {
  use mailparse::MailHeaderMap;
  let mail = mailparse::parse_mail(raw).ok()?;
  let from_header = mail.headers.get_first_value("From").unwrap_or_default();
  let from = mailparse::addrparse(&from_header).ok().and_then(|list| {
    list.iter().find_map(|a| match a {
      mailparse::MailAddr::Single(s) => Some(s.addr.to_lowercase()),
      _ => None,
    })
  })?;
  if !watch.contains(&from) {
    return None;
  }
  let message_id = mail.headers.get_first_value("Message-ID").unwrap_or_else(|| format!("{from}-{}", mail.headers.get_first_value("Date").unwrap_or_default()));
  let id = intake_id(&message_id);
  let subject = mail.headers.get_first_value("Subject").unwrap_or_else(|| "(no subject)".into());
  let date = mail
    .headers
    .get_first_value("Date")
    .and_then(|d| mailparse::dateparse(&d).ok())
    .map(|ts| {
      let (y, m, d) = civil_from_days(ts.div_euclid(86_400));
      let s = ts.rem_euclid(86_400);
      format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", s / 3600, s % 3600 / 60, s % 60)
    })
    .unwrap_or_default();
  let content = format!(
    "---\nid: {id}\ntitle: {}\nfrom: {}\ndate: {}\nmessage_id: {}\nstatus: waiting\n---\n\n{}\n",
    yaml_str(&subject),
    yaml_str(&from),
    yaml_str(&date),
    yaml_str(message_id.trim()),
    body_text(&mail).trim()
  );
  Some((id, content))
}

#[derive(Serialize)]
pub struct CheckResult {
  added: usize,
}

/// Fetch new emails from watched senders into `intake/` (read-only: EXAMINE and BODY.PEEK).
#[tauri::command(async)]
pub fn intake_check(app: AppHandle, dir: String, watch: Vec<String>) -> Result<CheckResult, String> {
  let watch: HashSet<String> = watch.iter().map(|w| w.trim().to_lowercase()).filter(|w| !w.is_empty()).collect();
  if watch.is_empty() {
    return Ok(CheckResult { added: 0 });
  }
  let (creds, _) = load_credentials(&app).ok_or("Connect Gmail first.")?;
  let intake_dir = PathBuf::from(&dir).join("intake");

  // Since the last check (a day of overlap), or the last 14 days the first time.
  let state_path = state_file(&app)?;
  let mut state: BTreeMap<String, i64> = fs::read_to_string(&state_path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
  let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
  let days = state.get(&dir).map(|last| ((now - last) / 86_400 + 1).max(1)).unwrap_or(FIRST_CHECK_DAYS);

  let mut session = login(&creds)?;
  session.examine("INBOX").map_err(|e| e.to_string())?;
  let since = imap_date(days);
  let mut uids: Vec<u32> = Vec::new();
  for addr in &watch {
    let query = format!("FROM {} SINCE {since}", yaml_str(addr));
    uids.extend(session.uid_search(&query).map_err(|e| e.to_string())?);
  }
  uids.sort_unstable();
  uids.dedup();

  let mut added = 0;
  for chunk in uids.chunks(50) {
    let set = chunk.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let messages = session.uid_fetch(&set, "BODY.PEEK[]").map_err(|e| e.to_string())?;
    for m in messages.iter() {
      let Some(raw) = m.body() else { continue };
      let Some((id, content)) = intake_file(raw, &watch) else { continue };
      let path = intake_dir.join(format!("{id}.md"));
      if path.exists() {
        continue;
      }
      fs::create_dir_all(&intake_dir).map_err(|e| e.to_string())?;
      fs::write(&path, content).map_err(|e| e.to_string())?;
      added += 1;
    }
  }
  let _ = session.logout();
  state.insert(dir, now);
  if let Some(parent) = state_path.parent() {
    let _ = fs::create_dir_all(parent);
  }
  let _ = fs::write(&state_path, serde_json::to_string(&state).unwrap_or_default());
  Ok(CheckResult { added })
}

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

#[cfg(test)]
mod tests {
  use super::*;

  const RAW: &str = "From: Client Person <Client@Acme.test>\r\nTo: me@x.test\r\nSubject: Export please\r\nDate: Mon, 23 Nov 2026 09:00:00 +0000\r\nMessage-ID: <abc@acme.test>\r\nContent-Type: multipart/alternative; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nCan you add CSV export?\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>Can you add <b>CSV</b> export?</p>\r\n--b--\r\n";

  #[test]
  fn only_watched_senders_become_intake_files() {
    let watch: HashSet<String> = ["client@acme.test".to_string()].into();
    let (id, content) = intake_file(RAW.as_bytes(), &watch).unwrap();
    assert_eq!(id, intake_id("<abc@acme.test>"));
    assert!(content.contains("title: \"Export please\""));
    assert!(content.contains("from: \"client@acme.test\""));
    assert!(content.contains("date: \"2026-11-23T09:00:00Z\""));
    assert!(content.contains("status: waiting"));
    assert!(content.trim_end().ends_with("Can you add CSV export?"));
    let other: HashSet<String> = ["someone@else.test".to_string()].into();
    assert!(intake_file(RAW.as_bytes(), &other).is_none());
  }

  #[test]
  fn same_message_id_same_file() {
    assert_eq!(intake_id("<abc@acme.test>"), intake_id(" <abc@acme.test> "));
    assert_ne!(intake_id("<abc@acme.test>"), intake_id("<abd@acme.test>"));
    assert!(intake_id("<x>").starts_with("INT-") && intake_id("<x>").len() == 14);
  }

  #[test]
  fn imap_dates() {
    assert_eq!(civil_from_days(0), (1970, 1, 1));
    assert_eq!(civil_from_days(20_780), (2026, 11, 23));
  }
}
