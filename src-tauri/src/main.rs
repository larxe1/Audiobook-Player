#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use serde::Serialize;
use tauri::{window::Color, App, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const GOOGLE_CLIENT_ID: &str =
    "22283534025-av56s1jjavk740hd5n4i7r10jkjajd1f.apps.googleusercontent.com";
const GOOGLE_OAUTH_REDIRECT_URI: &str =
    "https%3A%2F%2Flarxe1.github.io%2FAudiobook-Player%2Foauth-callback.html";
const GOOGLE_OAUTH_SCOPE: &str =
    "https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.readonly%20https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.appdata%20email%20profile";

struct AppState {
    oauth_path: PathBuf,
    session_path: PathBuf,
    oauth_token: Arc<Mutex<Option<String>>>,
    oauth_code: Arc<Mutex<Option<String>>>,
    oauth_status: Arc<Mutex<String>>,
    oauth_attempt_id: Arc<AtomicU64>,
}

#[derive(Serialize)]
struct OAuthPollResponse {
    status: String,
    #[serde(rename = "accessToken")]
    access_token: Option<String>,
    #[serde(rename = "authCode")]
    auth_code: Option<String>,
    #[serde(rename = "attemptId")]
    attempt_id: Option<u64>,
}

fn app_local_dir() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let dir = PathBuf::from(local).join("com.audiobook.player");
        let _ = fs::create_dir_all(&dir);
        return dir;
    }
    let fallback = std::env::temp_dir().join("com.audiobook.player");
    let _ = fs::create_dir_all(&fallback);
    fallback
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn log_startup(message: &str) {
    let log_path = app_local_dir().join("startup.log");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "[{ts} pid={}] {message}", std::process::id());
    }
}

fn percent_decode_simple(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn extract_ya29_token(s: &str) -> Option<String> {
    let decoded = percent_decode_simple(s);
    for candidate in [s, decoded.as_str()] {
        if let Some(idx) = candidate.find("ya29.") {
            let rest = &candidate[idx..];
            let token: String = rest
                .chars()
                .take_while(|c| {
                    c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.'
                })
                .collect();
            if token.len() > 20 {
                return Some(token);
            }
        }
    }
    None
}

fn extract_oauth_code(url_str: &str) -> Option<String> {
    if url_str.contains("__tauri_oauth_error") {
        return None;
    }
    let parsed = tauri::Url::parse(url_str).ok()?;
    let is_oauth_callback = parsed.path().ends_with("/oauth-callback.html")
        || parsed.path() == "oauth-callback.html";
    let is_loopback_bridge = parsed.host_str() == Some("127.0.0.1")
        && parsed.port() == Some(19877)
        && parsed.path() == "/__tauri_oauth";
    if !is_oauth_callback && !is_loopback_bridge {
        return None;
    }
    let mut found_code: Option<String> = None;
    for (k, v) in parsed.query_pairs() {
        if k == "error" && !v.trim().is_empty() {
            return None;
        }
        if k == "code" {
            let trimmed = v.trim();
            if !trimmed.is_empty() && !trimmed.starts_with("ya29.") {
                found_code = Some(trimmed.to_string());
            }
        }
    }
    found_code
}

fn url_encode_param(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn load_saved_oauth_token(oauth_path: &Path) -> Option<String> {
    let raw = fs::read_to_string(oauth_path).ok()?;
    let json = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let has_appdata = json
        .get("has_appdata_scope")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !has_appdata {
        return None;
    }
    let token = json.get("access_token")?.as_str()?.to_string();
    let saved_at = json.get("saved_at_ms")?.as_u64()?;
    if now_ms().saturating_sub(saved_at) < 52 * 60 * 1000 && token.starts_with("ya29.") {
        Some(token)
    } else {
        None
    }
}

fn save_oauth_token(oauth_path: &Path, token: &str) {
    let payload = serde_json::json!({
        "access_token": token,
        "saved_at_ms": now_ms(),
        "has_appdata_scope": true,
    });
    if let Ok(s) = serde_json::to_string_pretty(&payload) {
        let _ = fs::write(oauth_path, s);
    }
}

const OAUTH_INIT_SCRIPT: &str = r#"
(function() {
  function reportToken(tok) {
    if (!tok || window.__TAURI_TOKEN_SENT__) return;
    window.__TAURI_TOKEN_SENT__ = true;
    try {
      window.location.replace('http://127.0.0.1:19877/__tauri_oauth?token=' + encodeURIComponent(tok));
    } catch (e) {}
  }

  function reportCode(code) {
    if (!code || window.__TAURI_TOKEN_SENT__) return;
    var clean = String(code).trim();
    if (!clean || clean.indexOf('ya29.') === 0) return;
    window.__TAURI_TOKEN_SENT__ = true;
    try {
      window.location.replace('http://127.0.0.1:19877/__tauri_oauth?code=' + encodeURIComponent(clean));
    } catch (e) {}
  }

  function reportError(err) {
    if (window.__TAURI_TOKEN_SENT__) return;
    window.__TAURI_TOKEN_SENT__ = true;
    try {
      window.location.replace('http://127.0.0.1:19877/__tauri_oauth_error?error=' + encodeURIComponent(String(err || 'oauth_error')));
    } catch (e) {}
  }

  function inspectPayload(val) {
    if (!val) return false;
    try {
      var s = '';
      if (typeof val === 'string') {
        s = val;
      } else if (typeof val === 'object') {
        if (val.access_token && typeof val.access_token === 'string') {
          s = val.access_token;
        } else if (val.code && typeof val.code === 'string' && !val.error) {
          reportCode(val.code);
          return true;
        } else {
          try { s = JSON.stringify(val); } catch (e) {}
        }
      }
      if (!s) return false;
      var m = s.match(/ya29\.[A-Za-z0-9_\-\.]+/);
      if (m && m[0] && m[0].length > 20) {
        reportToken(m[0]);
        return true;
      }
      var isCallbackPath = false;
      try {
        isCallbackPath = (window.location && window.location.pathname || '').indexOf('oauth-callback.html') !== -1;
      } catch (e) {}
      if (
        s.indexOf('accounts.google.com') === -1 &&
        s.indexOf('error=') === -1 &&
        (s.indexOf('oauth-callback.html') !== -1 || (isCallbackPath && (s.indexOf('?code=') !== -1 || s.indexOf('&code=') !== -1)))
      ) {
        var qIdx = s.indexOf('?');
        var queryStr = qIdx !== -1 ? s.slice(qIdx + 1).split('#')[0] : s.replace(/^\?/, '');
        try {
          var sp = new URLSearchParams(queryStr);
          var codeVal = sp.get('code');
          if (codeVal && !sp.get('error') && codeVal.indexOf('ya29.') !== 0) {
            reportCode(codeVal);
            return true;
          }
        } catch (e) {}
      }
      if (
        s.indexOf('interaction_required') !== -1 ||
        s.indexOf('login_required') !== -1 ||
        s.indexOf('consent_required') !== -1 ||
        s.indexOf('immediate_failed') !== -1 ||
        s.indexOf('account_selection_required') !== -1
      ) {
        reportError('needs_interactive');
        return true;
      }
    } catch (e) {}
    return false;
  }

  window.addEventListener('message', function(e) {
    try {
      if (e && e.data) inspectPayload(e.data);
    } catch (e) {}
  }, true);

  function checkUrl() {
    try {
      inspectPayload(window.location.href);
      inspectPayload(window.location.hash);
      inspectPayload(window.location.search);
    } catch (e) {}
  }
  window.addEventListener('hashchange', checkUrl);
  setInterval(checkUrl, 350);

  var fakeOpener = {
    closed: false,
    location: { href: 'https://notetaking-app.pages.dev/' },
    postMessage: function(msg) {
      inspectPayload(msg);
    },
    frames: []
  };

  try {
    Object.defineProperty(window, 'opener', {
      value: fakeOpener,
      writable: true,
      configurable: true
    });
  } catch (e) {
    try { window.opener = fakeOpener; } catch (e2) {}
  }
})();
"#;

#[tauri::command]
async fn desktop_start_google_oauth(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    silent: Option<bool>,
    login_hint: Option<String>,
    force_refresh: Option<bool>,
    force_consent: Option<bool>,
    use_code_flow: Option<bool>,
) -> Result<OAuthPollResponse, String> {
    let is_consent = force_consent.unwrap_or(false);
    let is_silent = silent.unwrap_or(false) && !is_consent;
    let is_code_flow = use_code_flow.unwrap_or(false) && !is_silent;
    let is_force = force_refresh.unwrap_or(false);
    let my_attempt_id = state.oauth_attempt_id.fetch_add(1, Ordering::SeqCst) + 1;

    if let Ok(mut c) = state.oauth_code.lock() {
        *c = None;
    }

    if is_silent && !is_force {
        if let Some(saved) = load_saved_oauth_token(&state.oauth_path) {
            if let Ok(mut g) = state.oauth_token.lock() {
                *g = Some(saved.clone());
            }
            if let Ok(mut st) = state.oauth_status.lock() {
                *st = "success".into();
            }
            return Ok(OAuthPollResponse {
                status: "success".into(),
                access_token: Some(saved),
                auth_code: None,
                attempt_id: Some(my_attempt_id),
            });
        }
    }

    if let Ok(mut g) = state.oauth_token.lock() {
        *g = None;
    }
    if let Ok(mut st) = state.oauth_status.lock() {
        *st = "pending".into();
    }

    let win_label = "google-auth";
    if let Some(existing) = app.get_webview_window(win_label) {
        let _ = existing.destroy();
        std::thread::sleep(std::time::Duration::from_millis(60));
    }

    let hint_email = login_hint
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.contains('@'))
        .unwrap_or_default();

    let prompt_param = if is_silent {
        "none"
    } else if is_code_flow || is_consent {
        "select_account%20consent"
    } else {
        "select_account"
    };
    let response_clause = if is_code_flow {
        "response_type=code&access_type=offline"
    } else {
        "response_type=token"
    };
    let hint_clause = if hint_email.is_empty() {
        String::new()
    } else {
        format!("&login_hint={}", url_encode_param(&hint_email))
    };

    let state_param = format!("tauri_{}", now_ms());
    let auth_url_str = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&scope={}&redirect_uri={}&prompt={}{}&{}&include_granted_scopes=true&state={}",
        GOOGLE_CLIENT_ID,
        GOOGLE_OAUTH_SCOPE,
        GOOGLE_OAUTH_REDIRECT_URI,
        prompt_param,
        hint_clause,
        response_clause,
        state_param
    );
    let parsed_url = tauri::Url::parse(&auth_url_str).map_err(|e| e.to_string())?;

    let token_arc = Arc::clone(&state.oauth_token);
    let code_arc = Arc::clone(&state.oauth_code);
    let status_arc = Arc::clone(&state.oauth_status);
    let attempt_arc = Arc::clone(&state.oauth_attempt_id);
    let oauth_path = state.oauth_path.clone();
    let app_for_nav = app.clone();

    let mut builder = WebviewWindowBuilder::new(&app, win_label, WebviewUrl::External(parsed_url))
        .title("Continue with Google — MultiPlayer")
        .inner_size(500.0, 680.0)
        .center()
        .visible(!is_silent)
        .focused(!is_silent)
        .skip_taskbar(is_silent)
        .initialization_script(OAUTH_INIT_SCRIPT);

    builder = builder.on_navigation(move |url| {
        if attempt_arc.load(Ordering::SeqCst) != my_attempt_id {
            return false;
        }
        let url_str = url.as_str();
        if let Some(tok) = extract_ya29_token(url_str) {
            if attempt_arc.load(Ordering::SeqCst) != my_attempt_id {
                return false;
            }
            save_oauth_token(&oauth_path, &tok);
            if let Ok(mut g) = token_arc.lock() {
                *g = Some(tok);
            }
            if let Ok(mut st) = status_arc.lock() {
                *st = "success".into();
            }
            let app_clone = app_for_nav.clone();
            let attempt_arc_close = Arc::clone(&attempt_arc);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(80));
                if attempt_arc_close.load(Ordering::SeqCst) == my_attempt_id {
                    if let Some(w) = app_clone.get_webview_window("google-auth") {
                        let _ = w.close();
                    }
                }
            });
            return false;
        }
        if let Some(code) = extract_oauth_code(url_str) {
            if attempt_arc.load(Ordering::SeqCst) != my_attempt_id {
                return false;
            }
            if let Ok(mut c) = code_arc.lock() {
                *c = Some(code);
            }
            if let Ok(mut st) = status_arc.lock() {
                *st = "success".into();
            }
            let app_clone = app_for_nav.clone();
            let attempt_arc_close = Arc::clone(&attempt_arc);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(80));
                if attempt_arc_close.load(Ordering::SeqCst) == my_attempt_id {
                    if let Some(w) = app_clone.get_webview_window("google-auth") {
                        let _ = w.close();
                    }
                }
            });
            return false;
        }
        if is_silent
            && (url_str.contains("__tauri_oauth_error")
                || url_str.contains("error=")
                || url_str.contains("ServiceLogin")
                || url_str.contains("AccountChooser"))
        {
            if attempt_arc.load(Ordering::SeqCst) != my_attempt_id {
                return false;
            }
            if let Ok(mut st) = status_arc.lock() {
                *st = "needs_interactive".into();
            }
            let app_clone = app_for_nav.clone();
            let attempt_arc_close = Arc::clone(&attempt_arc);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(50));
                if attempt_arc_close.load(Ordering::SeqCst) == my_attempt_id {
                    if let Some(w) = app_clone.get_webview_window("google-auth") {
                        let _ = w.close();
                    }
                }
            });
            return false;
        }
        if url_str.starts_with("http://127.0.0.1:19877/") || url_str.starts_with("storagerelay://") {
            return false;
        }
        true
    });

    builder.build().map_err(|e| e.to_string())?;

    Ok(OAuthPollResponse {
        status: "pending".into(),
        access_token: None,
        auth_code: None,
        attempt_id: Some(my_attempt_id),
    })
}

#[tauri::command]
async fn desktop_poll_google_oauth(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    attempt_id: Option<u64>,
) -> Result<OAuthPollResponse, String> {
    let current_attempt = state.oauth_attempt_id.load(Ordering::SeqCst);
    if let Some(req_id) = attempt_id {
        if current_attempt != req_id {
            return Ok(OAuthPollResponse {
                status: "superseded".into(),
                access_token: None,
                auth_code: None,
                attempt_id: Some(current_attempt),
            });
        }
    }

    let tok_opt = state.oauth_token.lock().ok().and_then(|g| g.clone());
    if let Some(tok) = tok_opt {
        if let Some(w) = app.get_webview_window("google-auth") {
            let _ = w.close();
        }
        return Ok(OAuthPollResponse {
            status: "success".into(),
            access_token: Some(tok),
            auth_code: None,
            attempt_id: Some(current_attempt),
        });
    }

    let code_opt = state.oauth_code.lock().ok().and_then(|c| c.clone());
    if let Some(code) = code_opt {
        if let Some(w) = app.get_webview_window("google-auth") {
            let _ = w.close();
        }
        return Ok(OAuthPollResponse {
            status: "success".into(),
            access_token: None,
            auth_code: Some(code),
            attempt_id: Some(current_attempt),
        });
    }

    let mut status = state
        .oauth_status
        .lock()
        .ok()
        .map(|g| g.clone())
        .unwrap_or_else(|| "idle".into());

    if status == "pending" && app.get_webview_window("google-auth").is_none() {
        status = "closed".into();
        if let Ok(mut st) = state.oauth_status.lock() {
            *st = "closed".into();
        }
    }

    Ok(OAuthPollResponse {
        status,
        access_token: None,
        auth_code: None,
        attempt_id: Some(current_attempt),
    })
}

#[tauri::command]
async fn desktop_clear_google_oauth(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    state.oauth_attempt_id.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut g) = state.oauth_token.lock() {
        *g = None;
    }
    if let Ok(mut c) = state.oauth_code.lock() {
        *c = None;
    }
    if let Ok(mut st) = state.oauth_status.lock() {
        *st = "idle".into();
    }
    let _ = fs::remove_file(&state.oauth_path);
    Ok(true)
}

fn session_backup_path(session_path: &Path) -> PathBuf {
    let mut bak_os = session_path.as_os_str().to_os_string();
    bak_os.push(".bak");
    PathBuf::from(bak_os)
}

fn read_valid_session_json(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    let parsed = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    if !parsed.is_object() {
        return None;
    }
    Some(raw)
}

#[tauri::command]
async fn desktop_save_auth_session(
    state: tauri::State<'_, AppState>,
    session_json: String,
) -> Result<bool, String> {
    serde_json::from_str::<serde_json::Value>(&session_json)
        .map_err(|e| format!("Invalid session JSON: {e}"))?;

    if let Some(parent) = state.session_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    fs::write(&state.session_path, session_json.as_bytes())
        .map_err(|e| format!("Failed to write auth session: {e}"))?;

    let bak_path = session_backup_path(&state.session_path);
    fs::write(&bak_path, session_json.as_bytes())
        .map_err(|e| format!("Failed to write auth session backup: {e}"))?;

    Ok(true)
}

#[tauri::command]
async fn desktop_load_auth_session(
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    if let Some(raw) = read_valid_session_json(&state.session_path) {
        return Ok(Some(raw));
    }
    let bak_path = session_backup_path(&state.session_path);
    Ok(read_valid_session_json(&bak_path))
}

#[tauri::command]
async fn desktop_clear_auth_session(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    let _ = fs::remove_file(&state.session_path);
    let _ = fs::remove_file(session_backup_path(&state.session_path));
    Ok(true)
}

static STAGING_IN_PROGRESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

struct StagingGuard;

impl Drop for StagingGuard {
    fn drop(&mut self) {
        STAGING_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

fn is_allowed_update_url(url: &str) -> bool {
    let allowed_prefixes = [
        "https://github.com/larxe1/Audiobook-Player/",
        "https://objects.githubusercontent.com/",
        "https://release-assets.githubusercontent.com/",
    ];
    if !allowed_prefixes.iter().any(|p| url.starts_with(p)) {
        return false;
    }
    !url.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn validate_staged_exe(path: &Path) -> Result<(), String> {
    use std::io::Read;

    let meta = fs::metadata(path)
        .map_err(|e| format!("Downloaded update binary missing: {e}"))?;
    if meta.len() <= 1_000_000 {
        return Err(format!(
            "Downloaded update binary is unexpectedly small ({} bytes).",
            meta.len()
        ));
    }

    let mut header = [0u8; 2];
    let mut file = fs::File::open(path)
        .map_err(|e| format!("Failed to inspect downloaded update: {e}"))?;
    file.read_exact(&mut header)
        .map_err(|e| format!("Failed to read update header: {e}"))?;
    if &header != b"MZ" {
        return Err("Downloaded file is not a valid Windows executable (missing MZ header).".into());
    }
    Ok(())
}

fn clean_windows_path(path: &Path) -> Result<String, String> {
    let raw = path.to_string_lossy();
    let cleaned = raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string();
    if cleaned.contains('"') || cleaned.contains('\r') || cleaned.contains('\n') {
        return Err("Executable path contains unsupported characters.".into());
    }
    Ok(cleaned)
}

fn stage_update_blocking(url: &str, version: Option<&str>) -> Result<serde_json::Value, String> {
    let trimmed_url = url.trim().to_string();
    if !is_allowed_update_url(&trimmed_url) {
        return Err("Update URL is not from an allowed GitHub release origin.".into());
    }

    let normalized_version = version
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let temp_dir = std::env::temp_dir();
    let staged_exe = temp_dir.join("Audiobook-Player-update.exe");
    let part_exe = temp_dir.join("Audiobook-Player-update.exe.part");
    let meta_path = temp_dir.join("Audiobook-Player-update.json");

    if staged_exe.is_file() && meta_path.is_file() {
        if let Ok(meta_raw) = fs::read_to_string(&meta_path) {
            if let Ok(meta_json) = serde_json::from_str::<serde_json::Value>(&meta_raw) {
                let meta_url = meta_json.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let meta_ver = meta_json
                    .get("version")
                    .and_then(|v| v.as_str())
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty());
                if normalized_version.is_some()
                    && meta_url == trimmed_url
                    && meta_ver == normalized_version
                    && validate_staged_exe(&staged_exe).is_ok()
                {
                    let path_str = clean_windows_path(&staged_exe)?;
                    return Ok(serde_json::json!({
                        "ok": true,
                        "staged": true,
                        "alreadyStaged": true,
                        "version": normalized_version,
                        "path": path_str
                    }));
                }
            }
        }
    }

    if STAGING_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Update download already in progress.".into());
    }
    let _staging_guard = StagingGuard;

    let _ = fs::remove_file(&part_exe);

    let mut curl_cmd = std::process::Command::new("curl.exe");
    curl_cmd
        .arg("-fSL")
        .arg("--retry")
        .arg("2")
        .arg("--connect-timeout")
        .arg("15")
        .arg("-o")
        .arg(&part_exe)
        .arg(&trimmed_url);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        curl_cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = curl_cmd
        .output()
        .map_err(|e| format!("Failed to invoke curl.exe: {e}"))?;
    if !output.status.success() {
        let _ = fs::remove_file(&part_exe);
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Update download failed (exit {}): {}",
            output.status.code().unwrap_or(-1),
            stderr.trim()
        ));
    }

    if let Err(err) = validate_staged_exe(&part_exe) {
        let _ = fs::remove_file(&part_exe);
        return Err(err);
    }

    let _ = fs::remove_file(&meta_path);
    let _ = fs::remove_file(&staged_exe);
    if fs::rename(&part_exe, &staged_exe).is_err() {
        fs::copy(&part_exe, &staged_exe)
            .map_err(|e| format!("Failed to finalize staged update binary: {e}"))?;
        let _ = fs::remove_file(&part_exe);
    }

    let meta_payload = serde_json::json!({
        "version": normalized_version,
        "url": trimmed_url
    });
    fs::write(
        &meta_path,
        serde_json::to_string(&meta_payload)
            .map_err(|e| format!("Failed to serialize update metadata: {e}"))?,
    )
    .map_err(|e| format!("Failed to write update metadata: {e}"))?;

    let path_str = clean_windows_path(&staged_exe)?;
    Ok(serde_json::json!({
        "ok": true,
        "staged": true,
        "alreadyStaged": false,
        "version": normalized_version,
        "path": path_str
    }))
}

async fn apply_staged_update_internal(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let temp_dir = std::env::temp_dir();
        let staged_exe = temp_dir.join("Audiobook-Player-update.exe");
        let meta_path = temp_dir.join("Audiobook-Player-update.json");

        validate_staged_exe(&staged_exe)?;

        let current_exe = std::env::current_exe()
            .map_err(|e| format!("Failed to resolve current executable path: {e}"))?;
        let current_exe_str = clean_windows_path(&current_exe)?;
        let staged_exe_str = clean_windows_path(&staged_exe)?;
        let meta_path_str = clean_windows_path(&meta_path)?;

        let pid = std::process::id();
        let cmd_path = temp_dir.join("audiobook-self-update.cmd");
        let script = format!(
            "@echo off\r\n\
            setlocal\r\n\
            set \"PID={pid}\"\r\n\
            set \"SRC={staged_exe_str}\"\r\n\
            set \"DST={current_exe_str}\"\r\n\
            set \"META={meta_path_str}\"\r\n\
            set /a TRIES=0\r\n\
            :wait_loop\r\n\
            tasklist /NH /FI \"PID eq %PID%\" 2>NUL | find \"%PID%\" >NUL\r\n\
            if errorlevel 1 goto replace_loop\r\n\
            set /a TRIES+=1\r\n\
            if %TRIES% GEQ 20 goto replace_loop\r\n\
            ping -n 2 127.0.0.1 >NUL\r\n\
            goto wait_loop\r\n\
            :replace_loop\r\n\
            set /a MOVETRIES=0\r\n\
            :try_move\r\n\
            move /Y \"%SRC%\" \"%DST%\" >NUL 2>&1\r\n\
            if not errorlevel 1 goto launch\r\n\
            copy /Y \"%SRC%\" \"%DST%\" >NUL 2>&1\r\n\
            if not errorlevel 1 (\r\n\
              del /F /Q \"%SRC%\" >NUL 2>&1\r\n\
              goto launch\r\n\
            )\r\n\
            set /a MOVETRIES+=1\r\n\
            if %MOVETRIES% GEQ 15 goto launch\r\n\
            ping -n 2 127.0.0.1 >NUL\r\n\
            goto try_move\r\n\
            :launch\r\n\
            del /F /Q \"%META%\" >NUL 2>&1\r\n\
            start \"\" \"%DST%\"\r\n\
            (goto) 2>nul & del \"%~f0\"\r\n"
        );
        fs::write(&cmd_path, script.as_bytes())
            .map_err(|e| format!("Failed to write self-update script: {e}"))?;

        let mut updater_cmd = std::process::Command::new("cmd.exe");
        updater_cmd.arg("/C").arg(&cmd_path);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
            updater_cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
        }
        updater_cmd
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to start updater script: {e}"))?;

        Ok(())
    })
    .await
    .map_err(|e| format!("Update worker panicked: {e}"))??;

    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        app_handle.exit(0);
    });

    Ok(serde_json::json!({
        "ok": true,
        "restarting": true
    }))
}

#[tauri::command]
async fn desktop_stage_update(
    url: String,
    version: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || stage_update_blocking(&url, version.as_deref()))
        .await
        .map_err(|e| format!("Update staging worker panicked: {e}"))?
}

#[tauri::command]
async fn desktop_apply_staged_update(
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    apply_staged_update_internal(&app).await
}

#[tauri::command]
async fn desktop_install_update(
    app: tauri::AppHandle,
    url: String,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || stage_update_blocking(&url, None))
        .await
        .map_err(|e| format!("Update staging worker panicked: {e}"))??;
    apply_staged_update_internal(&app).await
}

#[tauri::command]
fn fetch_podcast_rss(url: String) -> Result<String, String> {
    let trimmed = url.trim().to_string();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Podcast RSS URL must start with http:// or https://".into());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Podcast RSS URL contains invalid characters.".into());
    }

    let mut cmd = std::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Invoke-WebRequest -Uri $env:AB_RSS_URL -UseBasicParsing -TimeoutSec 20).Content",
    ])
    .env("AB_RSS_URL", &trimmed);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("Failed to execute PowerShell RSS fetch: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("RSS fetch failed: {}", stderr.trim()));
    }
    let body = String::from_utf8_lossy(&output.stdout).to_string();
    if body.trim().is_empty() {
        return Err("Empty RSS response.".into());
    }
    Ok(body)
}

fn build_main_window(
    app: &App,
    label: &str,
    data_directory: Option<PathBuf>,
) -> tauri::Result<WebviewWindow> {
    let window_icon = tauri::include_image!("icons/icon.ico");
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("MultiPlayer")
        .inner_size(1280.0, 820.0)
        .min_inner_size(900.0, 620.0)
        .resizable(true)
        .background_color(Color(0, 0, 0, 255))
        .visible(true)
        .focused(true)
        .icon(window_icon.clone())?;

    if let Some(dir) = data_directory {
        let _ = fs::create_dir_all(&dir);
        builder = builder.data_directory(dir);
    }

    let win = builder.build()?;
    let _ = win.set_icon(window_icon);
    Ok(win)
}

fn create_main_window_with_fallback(app: &App) -> tauri::Result<WebviewWindow> {
    const MAX_PRIMARY_ATTEMPTS: usize = 5;
    for attempt in 1..=MAX_PRIMARY_ATTEMPTS {
        match build_main_window(app, "main", None) {
            Ok(win) => return Ok(win),
            Err(primary_err) => {
                log_startup(&format!(
                    "Primary WebView2 window attempt {attempt}/{MAX_PRIMARY_ATTEMPTS} failed ({primary_err})"
                ));
                if let Some(leftover) = app.get_webview_window("main") {
                    let _ = leftover.destroy();
                }
                if attempt < MAX_PRIMARY_ATTEMPTS {
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
            }
        }
    }

    let stable_fallback_dir = app_local_dir().join("profiles").join("fallback");
    log_startup(&format!(
        "Primary WebView2 retries exhausted; trying stable fallback profile {}",
        stable_fallback_dir.display()
    ));

    let label = if app.get_webview_window("main").is_none() {
        "main".to_string()
    } else {
        format!("main-{}", std::process::id())
    };

    match build_main_window(app, &label, Some(stable_fallback_dir)) {
        Ok(win) => Ok(win),
        Err(stable_err) => {
            log_startup(&format!(
                "Stable fallback WebView2 window failed ({stable_err}); retrying with isolated session profile"
            ));
            if let Some(leftover) = app.get_webview_window(&label) {
                let _ = leftover.destroy();
            }

            let session_fallback_dir = app_local_dir()
                .join("profiles")
                .join(format!("session-{}", std::process::id()));
            let session_label = if app.get_webview_window("main").is_none() {
                "main".to_string()
            } else {
                format!("main-{}", std::process::id())
            };

            build_main_window(app, &session_label, Some(session_fallback_dir))
        }
    }
}

fn main() {
    std::panic::set_hook(Box::new(|info| {
        log_startup(&format!("PANIC: {info}"));
    }));

    let local_dir = app_local_dir();
    let oauth_path = local_dir.join("google_oauth.json");
    let session_path = local_dir.join("auth_session.json");
    let state = AppState {
        oauth_path,
        session_path,
        oauth_token: Arc::new(Mutex::new(None)),
        oauth_code: Arc::new(Mutex::new(None)),
        oauth_status: Arc::new(Mutex::new("idle".into())),
        oauth_attempt_id: Arc::new(AtomicU64::new(0)),
    };

    tauri::Builder::default()
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            desktop_start_google_oauth,
            desktop_poll_google_oauth,
            desktop_clear_google_oauth,
            desktop_save_auth_session,
            desktop_load_auth_session,
            desktop_clear_auth_session,
            desktop_stage_update,
            desktop_apply_staged_update,
            desktop_install_update,
            fetch_podcast_rss
        ])
        .setup(|app| {
            let win = create_main_window_with_fallback(app)?;
            let _ = win.show();
            let _ = win.set_focus();
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running MultiPlayer");
}
