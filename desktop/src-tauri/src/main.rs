#![windows_subsystem = "windows"]

use base64::Engine as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Deserialize, Default)]
struct ConfigFile {
    #[serde(default)]
    server: ServerCfg,
    #[serde(default)]
    desktop: DesktopCfg,
}

#[derive(Deserialize)]
#[serde(default)]
struct ServerCfg {
    host: String,
    port: u16,
}

impl Default for ServerCfg {
    fn default() -> Self {
        Self { host: "127.0.0.1".into(), port: 0 }
    }
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct DesktopCfg {
    start_minimized: bool,
    autostart: bool,
}

struct NodeServer {
    child: Arc<Mutex<Option<Child>>>,
    exiting: Arc<AtomicBool>,
}

fn pick_bind(host: &str, want: u16) -> (String, u16) {
    if let Some(p) = probe_port(host, want) {
        return (host.to_string(), p);
    }
    if want != 0 {
        if let Some(p) = probe_port(host, 0) {
            return (host.to_string(), p);
        }
    }
    ("127.0.0.1".to_string(), probe_port("127.0.0.1", 0).unwrap_or(0))
}

fn url_host(bind_host: &str) -> &str {
    match bind_host {
        "0.0.0.0" | "::" | "localhost" => "127.0.0.1",
        other => other,
    }
}

fn log(path: &Path, msg: &str) {
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{msg}");
    }
}

fn probe_port(host: &str, want: u16) -> Option<u16> {
    let l = TcpListener::bind((host, want)).ok()?;
    let p = l.local_addr().ok()?.port();
    drop(l);
    Some(p)
}

fn kill_server(state: &NodeServer) {
    state.exiting.store(true, Ordering::SeqCst);
    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn relaunch_and_exit(log_path: &Path) {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            log(log_path, &format!("current_exe failed: {e}"));
            std::process::exit(1);
        }
    };
    let mut cmd = Command::new(&exe);
    cmd.arg("--await-restart")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.spawn() {
        Ok(child) => log(log_path, &format!("relaunched pid={}", child.id())),
        Err(e) => log(log_path, &format!("relaunch failed: {e}")),
    }
    std::process::exit(0);
}

fn watch_server(state: &NodeServer, log_path: PathBuf) {
    let child = state.child.clone();
    let exiting = state.exiting.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(300));
        if exiting.load(Ordering::SeqCst) {
            break;
        }
        let mut guard = match child.lock() {
            Ok(g) => g,
            Err(_) => break,
        };
        let Some(proc) = guard.as_mut() else { break; };
        match proc.try_wait() {
            Ok(Some(status)) => {
                *guard = None;
                let code = status.code();
                log(&log_path, &format!("server exited: {:?}", status));
                if code == Some(42) {
                    log(&log_path, "restart requested by settings");
                    relaunch_and_exit(&log_path);
                }
                break;
            }
            Ok(None) => {}
            Err(e) => {
                log(&log_path, &format!("wait failed: {e}"));
                break;
            }
        }
    });
}

fn app_data_dir() -> Option<PathBuf> {
    if let Ok(v) = std::env::var("DAVX_APP_DATA") {
        if !v.trim().is_empty() {
            return Some(PathBuf::from(v));
        }
    }
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|v| PathBuf::from(v).join("com.davx.desktop"))
}

fn ps_quote(s: &str) -> String {
    s.replace('\'', "''")
}

fn apply_pending_update() -> bool {
    let Some(dir) = app_data_dir() else { return false; };
    let pending_json = dir.join("pending-update.json");
    let pending_zip = dir.join("pending-update.zip");
    let log_path = dir.join("update.log");
    let _ = fs::create_dir_all(&dir);
    let write_log = |msg: &str| log(&log_path, msg);

    let text = match fs::read_to_string(&pending_json) {
        Ok(v) => v,
        Err(_) => return false,
    };
    let info: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => {
            write_log("pending update json invalid");
            return false;
        }
    };
    let expected = info.get("sha256").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
    let version = info.get("version").and_then(|v| v.as_str()).unwrap_or("");
    if !pending_zip.exists() || expected.is_empty() {
        write_log("pending update missing zip/hash");
        return false;
    }
    let mut hasher = Sha256::new();
    match File::open(&pending_zip) {
        Ok(mut f) => {
            let mut buf = [0u8; 64 * 1024];
            loop {
                match std::io::Read::read(&mut f, &mut buf) {
                    Ok(0) => break,
                    Ok(n) => hasher.update(&buf[..n]),
                    Err(e) => {
                        write_log(&format!("read pending zip failed: {e}"));
                        return false;
                    }
                }
            }
        }
        Err(e) => {
            write_log(&format!("open pending zip failed: {e}"));
            return false;
        }
    }
    let got = format!("{:x}", hasher.finalize());
    if got != expected {
        write_log(&format!("pending update sha mismatch {got} != {expected}"));
        return false;
    }
    let Ok(exe) = std::env::current_exe() else { return false; };
    let Some(app_dir) = exe.parent().map(|p| plain_path(p.to_path_buf())) else { return false; };
    let Some(exe_name) = exe.file_name().and_then(|v| v.to_str()) else { return false; };
    let probe = app_dir.join(".davx-update-probe");
    if fs::write(&probe, b"x").is_err() {
        write_log("app dir is not writable; skipping update");
        return false;
    }
    let _ = fs::remove_file(&probe);

    let script = format!(
        "$ErrorActionPreference='Stop'; $p={pid}; while (Get-Process -Id $p -ErrorAction SilentlyContinue) {{ Start-Sleep -Milliseconds 250 }}; $stage=Join-Path $env:TEMP ('davx-update-'+[guid]::NewGuid().ToString('N')); Expand-Archive -LiteralPath '{zip}' -DestinationPath $stage -Force; Copy-Item -Path (Join-Path $stage '*') -Destination '{app}' -Recurse -Force; Remove-Item -LiteralPath '{zip}' -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath '{json}' -Force -ErrorAction SilentlyContinue; Start-Process -FilePath (Join-Path '{app}' '{exe}')",
        pid = std::process::id(),
        zip = ps_quote(&pending_zip.to_string_lossy()),
        json = ps_quote(&pending_json.to_string_lossy()),
        app = ps_quote(&app_dir.to_string_lossy()),
        exe = ps_quote(exe_name),
    );
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    let spawned = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encoded])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .is_ok();
    if spawned {
        write_log(&format!("applying pending update v{version}"));
    } else {
        write_log("failed to spawn update helper");
    }
    spawned
}

fn plain_path(p: PathBuf) -> PathBuf {
    let text = p.to_string_lossy().to_string();
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix("\\\\?\\") {
        return PathBuf::from(rest);
    }
    p
}

fn main() {
    if apply_pending_update() {
        std::process::exit(0);
    }

    // Give the previous instance time to release the WebView2 profile and port
    // when this process was spawned by the settings restart path.
    if std::env::args().any(|a| a == "--await-restart") {
        thread::sleep(Duration::from_millis(1500));
    }

    let builder = tauri::Builder::default().setup(|app| {
        let data_dir = match std::env::var("DAVX_APP_DATA") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
            _ => app.path().app_local_data_dir()?,
        };
        fs::create_dir_all(&data_dir)?;
        let log_path = data_dir.join("desktop.log");
        let _ = fs::write(&log_path, "");
        log(&log_path, "davx desktop starting");

        let resource_dir = plain_path(app.path().resource_dir().unwrap_or_default());
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .map(plain_path)
            .unwrap_or_default();
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(|p| p.parent())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| manifest_dir.clone());

        let bundled_server = resource_dir.join("server").join("index.js");
        let exe_server = exe_dir.join("server").join("index.js");
        let server_js = if bundled_server.exists() {
            bundled_server
        } else if exe_server.exists() {
            exe_server
        } else {
            repo_root.join("server").join("index.js")
        };
        let server_root = server_js
            .parent()
            .and_then(|p| p.parent())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| repo_root.clone());

        let node_bin = if let Ok(v) = std::env::var("DAVX_NODE_BIN") {
            PathBuf::from(v)
        } else {
            let bundled = resource_dir.join("node.exe");
            let sidecar = exe_dir.join("node.exe");
            if bundled.exists() { bundled } else if sidecar.exists() { sidecar } else { PathBuf::from("node") }
        };

        let config_path = data_dir.join("config.json");
        let cfg: ConfigFile = fs::read_to_string(&config_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let (bind_host, port) = pick_bind(&cfg.server.host, cfg.server.port);
        let token = uuid::Uuid::new_v4().to_string();

        log(&log_path, &format!("server_js={}", server_js.display()));
        log(&log_path, &format!("server_root={}", server_root.display()));
        log(&log_path, &format!("node={}", node_bin.display()));
        log(&log_path, &format!("config={}", config_path.display()));
        log(&log_path, &format!("bind={bind_host}:{port}"));

        let out = File::create(data_dir.join("server.out.log"))?;
        let err = File::create(data_dir.join("server.err.log"))?;
        let child = Command::new(&node_bin)
            .arg(&server_js)
            .current_dir(&server_root)
            .env("PORT", port.to_string())
            .env("DAVX_HOST", &bind_host)
            .env("DAVX_CONFIG", &config_path)
            .env("DAVX_UI_TOKEN", &token)
            .env("DAVX_DESKTOP", "1")
            .env("DAVX_SUPERVISED", "1")
            .env("DAVX_DESKTOP_EXE", plain_path(std::env::current_exe().unwrap_or_default()))
            .stdin(Stdio::null())
            .stdout(Stdio::from(out))
            .stderr(Stdio::from(err))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| {
                log(&log_path, &format!("spawn failed: {e}"));
                e
            })?;

        let state = NodeServer {
            child: Arc::new(Mutex::new(Some(child))),
            exiting: Arc::new(AtomicBool::new(false)),
        };
        watch_server(&state, log_path.clone());
        app.manage(state);

        let loop_host = url_host(&bind_host).to_string();
        let mut ready = false;
        for _ in 0..150 {
            if TcpStream::connect((loop_host.as_str(), port)).is_ok() {
                ready = true;
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        log(&log_path, &format!("ready={ready}"));
        if !ready {
            return Err(Box::new(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "davx server did not start (see desktop.log)",
            )));
        }

        let url = tauri::Url::parse(&format!(
            "http://{loop_host}:{port}/?_davx_token={token}"
        ))?;
        log(&log_path, &format!("opening http://{loop_host}:{port}/"));
        let mut win_w = 1120.0_f64;
        let mut win_h = 720.0_f64;
        if let Ok(Some(monitor)) = app.primary_monitor() {
            let scale = monitor.scale_factor();
            let work = monitor.work_area();
            let avail_w = work.size.width as f64 / scale - 40.0;
            let avail_h = work.size.height as f64 / scale - 72.0;
            win_w = win_w.min(avail_w).max(1000.0);
            win_h = win_h.min(avail_h).max(680.0);
        }
        log(&log_path, &format!("window size={win_w}x{win_h}"));
        let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
            .title("davx · 文件传输")
            .inner_size(win_w, win_h)
            .min_inner_size(1000.0, 680.0)
            .center()
            .build()?;
        if cfg.desktop.start_minimized && std::env::args().any(|a| a == "--autostart") {
            let _ = window.minimize();
            log(&log_path, "started minimized (autostart)");
        }
        log(&log_path, "window created");
        Ok(())
    });

    let builder = builder.on_window_event(|window, event| {
        if let tauri::WindowEvent::CloseRequested { .. } = event {
            if let Some(state) = window.app_handle().try_state::<NodeServer>() {
                kill_server(&state);
            }
        }
    });

    match builder.build(tauri::generate_context!()) {
        Ok(app) => app.run(|handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = handle.try_state::<NodeServer>() {
                    kill_server(&state);
                }
            }
        }),
        Err(e) => {
            let path = std::env::temp_dir().join("davx-desktop-error.log");
            let _ = fs::write(&path, format!("{e:?}"));
            std::process::exit(1);
        }
    }
}
