// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::Manager;

const DAEMON_HOST: &str = "127.0.0.1";
const DAEMON_PORT: u16 = 4319;

struct DaemonState {
    child: Mutex<Option<Child>>,
    shutting_down: AtomicBool,
}

fn home_dir() -> PathBuf {
    if let Ok(home) = std::env::var("HOME") {
        if !home.is_empty() {
            return PathBuf::from(home);
        }
    }
    std::env::temp_dir()
}

fn localcode_dir() -> PathBuf {
    home_dir().join(".localcode")
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Safe file logger to `~/.localcode/desktop.log`.
/// Never touches stderr (which is a closed pipe in a macOS `.app` bundle).
fn log_desktop(msg: &str) {
    let dir = localcode_dir();
    let _ = fs::create_dir_all(&dir);
    let path = dir.join("desktop.log");
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{}] {}", now_millis(), msg);
    }
}

/// Panic hook that appends to `~/.localcode/desktop-panics.log` without ever
/// touching stderr or calling `abort()`.
fn install_panic_hook() {
    let main_thread = thread::current().id();
    std::panic::set_hook(Box::new(move |info| {
        let thread = thread::current();
        let is_worker = thread.id() != main_thread;
        let backtrace = std::backtrace::Backtrace::force_capture();
        let msg = format!(
            "[panic-hook] ts={} worker={} thread={:?}\n  {}\n  {}\n",
            now_millis(),
            is_worker,
            thread.name().unwrap_or("<unnamed>"),
            info,
            backtrace
        );
        let dir = localcode_dir();
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("desktop-panics.log");
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "{msg}");
        }
    }));
}

#[inline(never)]
fn isolate_panic(f: impl FnOnce()) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
}

fn daemon_addr() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], DAEMON_PORT))
}

fn is_daemon_listening(timeout: Duration) -> bool {
    TcpStream::connect_timeout(&daemon_addr(), timeout).is_ok()
}

fn parse_semver_key(name: &str) -> (u64, u64, u64) {
    let trimmed = name.trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|s| s.split('-').next())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    (major, minor, patch)
}

fn is_executable_file(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            return meta.is_file() && (meta.permissions().mode() & 0o111 != 0);
        }
        false
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

/// Locate a usable `node` binary even when launched from Finder/Spotlight
/// (where macOS provides a minimal PATH).
fn find_node() -> Option<PathBuf> {
    // 1. $HOME/.nvm/versions/node/*/bin/node — pick the highest semver version.
    let nvm_root = home_dir().join(".nvm/versions/node");
    if let Ok(entries) = fs::read_dir(&nvm_root) {
        let mut versions: Vec<((u64, u64, u64), PathBuf)> = entries
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let bin = e.path().join("bin/node");
                if is_executable_file(&bin) {
                    Some((parse_semver_key(&name), bin))
                } else {
                    None
                }
            })
            .collect();
        versions.sort_by_key(|(ver, _)| *ver);
        if let Some((_, best)) = versions.pop() {
            return Some(best);
        }
    }

    // 2. Well-known macOS / Unix locations.
    for candidate in [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ] {
        let path = PathBuf::from(candidate);
        if is_executable_file(&path) {
            return Some(path);
        }
    }

    // 3. Fallback to PATH.
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("node");
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }

    None
}

/// Locate `daemon.js` in bundle resources first, then dev checkout fallback.
fn find_daemon_js() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("../Resources/resources/daemon/dist/daemon.js"));
            candidates.push(exe_dir.join("../Resources/daemon/dist/daemon.js"));
        }
    }

    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../packages/core/dist/daemon.js"),
    );

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/core/dist/daemon.js"));
        candidates.push(cwd.join("../../packages/core/dist/daemon.js"));
    }

    for path in candidates {
        if path.is_file() {
            return Some(fs::canonicalize(&path).unwrap_or(path));
        }
    }

    None
}

/// Build an enriched PATH so the daemon and any tools it spawns can find
/// `node`, `git`, `ollama`, `python3`, etc. under macOS GUI launches.
fn build_enriched_path(node_bin: &Path) -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            dirs.push(p);
        }
    };

    if let Some(node_dir) = node_bin.parent() {
        push_unique(node_dir.to_path_buf());
    }

    for standard in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        push_unique(PathBuf::from(standard));
    }

    push_unique(home_dir().join(".local/bin"));
    push_unique(home_dir().join(".cargo/bin"));

    if let Ok(existing) = std::env::var("PATH") {
        for dir in std::env::split_paths(&existing) {
            push_unique(dir);
        }
    }

    std::env::join_paths(dirs)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin".to_string())
}

fn spawn_daemon_if_needed(shutting_down: &AtomicBool) -> Option<Child> {
    if shutting_down.load(Ordering::Acquire) {
        return None;
    }

    if is_daemon_listening(Duration::from_millis(250)) {
        log_desktop(&format!(
            "daemon already listening on {DAEMON_HOST}:{DAEMON_PORT}; adopting existing process"
        ));
        return None;
    }

    let node_bin = match find_node() {
        Some(p) => p,
        None => {
            log_desktop("ERROR: could not locate node binary; daemon not started");
            return None;
        }
    };

    let daemon_js = match find_daemon_js() {
        Some(p) => p,
        None => {
            log_desktop("ERROR: could not locate daemon.js; daemon not started");
            return None;
        }
    };

    let enriched_path = build_enriched_path(&node_bin);

    let dir = localcode_dir();
    let _ = fs::create_dir_all(&dir);
    let log_path = dir.join("daemon.log");

    let (stdout_cfg, stderr_cfg) = match OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
    {
        Ok(file) => {
            let err_cfg = file
                .try_clone()
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());
            (Stdio::from(file), err_cfg)
        }
        Err(_) => (Stdio::null(), Stdio::null()),
    };

    log_desktop(&format!(
        "spawning daemon: node={} script={}",
        node_bin.display(),
        daemon_js.display()
    ));

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&daemon_js)
        .env("LOCALCODE_PORT", DAEMON_PORT.to_string())
        .env("LOCALCODE_HOST", DAEMON_HOST)
        .env("PATH", &enriched_path)
        .stdin(Stdio::null())
        .stdout(stdout_cfg)
        .stderr(stderr_cfg);

    if let Some(work_dir) = daemon_js.parent().and_then(|p| p.parent()) {
        if work_dir.is_dir() {
            cmd.current_dir(work_dir);
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            log_desktop(&format!("ERROR: failed to spawn daemon: {err}"));
            return None;
        }
    };

    let pid = child.id();
    log_desktop(&format!("daemon spawned (pid={pid}); waiting for port {DAEMON_PORT}"));

    for _ in 0..30 {
        if shutting_down.load(Ordering::Acquire) {
            log_desktop(&format!(
                "shutdown requested while waiting for daemon (pid={pid}); stopping child"
            ));
            stop_daemon(&mut child);
            return None;
        }
        if is_daemon_listening(Duration::from_millis(100)) {
            log_desktop(&format!(
                "daemon ready on {DAEMON_HOST}:{DAEMON_PORT} (pid={pid})"
            ));
            return Some(child);
        }
        if let Ok(Some(status)) = child.try_wait() {
            log_desktop(&format!(
                "ERROR: daemon exited early (pid={pid}, status={status}); check ~/.localcode/daemon.log"
            ));
            return None;
        }
        thread::sleep(Duration::from_millis(100));
    }

    log_desktop(&format!(
        "WARNING: daemon (pid={pid}) did not open {DAEMON_HOST}:{DAEMON_PORT} within 3s"
    ));
    Some(child)
}

fn stop_daemon(child: &mut Child) {
    let pid = child.id();
    log_desktop(&format!("stopping managed daemon (pid={pid})"));

    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        for _ in 0..15 {
            if let Ok(Some(_)) = child.try_wait() {
                log_desktop(&format!("managed daemon exited gracefully (pid={pid})"));
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        log_desktop(&format!(
            "managed daemon (pid={pid}) did not exit on SIGTERM; escalating to SIGKILL"
        ));
    }

    let _ = child.kill();
    let _ = child.wait();
    log_desktop(&format!("managed daemon stopped (pid={pid})"));
}

#[tauri::command]
async fn ensure_daemon(app_handle: tauri::AppHandle) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        if is_daemon_listening(Duration::from_millis(250)) {
            return true;
        }
        if let Some(state) = app_handle.try_state::<DaemonState>() {
            if let Ok(mut guard) = state.child.lock() {
                if state.shutting_down.load(Ordering::Acquire) {
                    return false;
                }
                if is_daemon_listening(Duration::from_millis(250)) {
                    return true;
                }
                if let Some(mut existing) = guard.take() {
                    if let Ok(Some(_)) = existing.try_wait() {
                        // Already exited and reaped
                    } else {
                        stop_daemon(&mut existing);
                    }
                }
                if let Some(child) = spawn_daemon_if_needed(&state.shutting_down) {
                    *guard = Some(child);
                }
            }
        }
        is_daemon_listening(Duration::from_millis(250))
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
async fn pick_folder(window: tauri::Window, initial_path: Option<String>) -> Option<String> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("Open Project Folder")
        .set_parent(&window);

    if let Some(path) = initial_path {
        if Path::new(&path).is_dir() {
            dialog = dialog.set_directory(&path);
        }
    }

    dialog
        .pick_folder()
        .await
        .map(|handle| handle.path().to_string_lossy().into_owned())
}

fn main() {
    install_panic_hook();
    log_desktop("LocalCode desktop starting");

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![pick_folder, ensure_daemon])
        .setup(|app| {
            app.manage(DaemonState {
                child: Mutex::new(None),
                shutting_down: AtomicBool::new(false),
            });
            let handle = app.handle().clone();
            thread::spawn(move || {
                isolate_panic(|| {
                    if let Some(state) = handle.try_state::<DaemonState>() {
                        if let Ok(mut guard) = state.child.lock() {
                            if !state.shutting_down.load(Ordering::Acquire)
                                && guard.is_none()
                                && !is_daemon_listening(Duration::from_millis(250))
                            {
                                if let Some(child) = spawn_daemon_if_needed(&state.shutting_down) {
                                    *guard = Some(child);
                                }
                            }
                        }
                    }
                });
            });
            Ok(())
        })
        .build(tauri::generate_context!());

    let app = match app {
        Ok(a) => a,
        Err(err) => {
            log_desktop(&format!("FATAL: failed to build LocalCode app: {err}"));
            return;
        }
    };

    app.run(|app_handle, event| {
        isolate_panic(|| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<DaemonState>() {
                    state.shutting_down.store(true, Ordering::Release);
                    if let Ok(mut guard) = state.child.lock() {
                        if let Some(mut child) = guard.take() {
                            stop_daemon(&mut child);
                        }
                    }
                }
                log_desktop("LocalCode desktop exiting");
            }
        });
    });
}
