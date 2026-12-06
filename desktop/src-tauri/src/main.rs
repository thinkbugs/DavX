#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
use base64::Engine as _;
use serde::Deserialize;
#[cfg(windows)]
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::{TcpListener, TcpStream};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_notification::NotificationExt;

#[cfg(windows)]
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

struct DesktopState {
    status_item: Mutex<Option<MenuItem<tauri::Wry>>>,
    last_status: Mutex<String>,
    quitting: AtomicBool,
    close_hint_shown: AtomicBool,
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

#[cfg(windows)]
fn system_proxy() -> Option<String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings", KEY_READ)
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").unwrap_or(0);
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    let host = server.split(';').find_map(|part| {
        let value = part.split('=').last().unwrap_or(part).trim();
        if value.is_empty() { None } else { Some(value.to_string()) }
    })?;
    Some(if host.contains("://") { host } else { format!("http://{host}") })
}

#[cfg(not(windows))]
fn system_proxy() -> Option<String> {
    None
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

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn quit_now(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopState>() {
        state.quitting.store(true, Ordering::SeqCst);
    }
    if let Some(state) = app.try_state::<NodeServer>() {
        kill_server(&state);
    }
    app.exit(0);
}

#[tauri::command]
fn tray_set_status(app: AppHandle, text: String) {
    let state = app.state::<DesktopState>();
    if let Ok(mut last) = state.last_status.lock() {
        *last = text.clone();
    }
    if let Ok(item) = state.status_item.lock() {
        if let Some(item) = item.as_ref() {
            let label = if text.trim().is_empty() { "传输：空闲".to_string() } else { format!("传输：{text}") };
            let _ = item.set_text(label);
        }
    }
    if let Some(tray) = app.tray_by_id("main") {
        let tip = if text.trim().is_empty() { "DavX · 后台运行中".to_string() } else { format!("DavX · {text}") };
        let _ = tray.set_tooltip(Some(tip));
    }
}

#[tauri::command]
fn desktop_state(app: AppHandle) -> serde_json::Value {
    let state = app.state::<DesktopState>();
    let text = state.last_status.lock().map(|s| s.clone()).unwrap_or_default();
    let visible = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "tray": app.tray_by_id("main").is_some(),
        "background": !state.quitting.load(Ordering::SeqCst),
        "visible": visible,
        "status": text,
    })
}

#[tauri::command]
fn desktop_notify(app: AppHandle, title: String, body: String) {
    let _ = app.notification().builder().title(title).body(body).show();
}

#[tauri::command]
fn show_main(app: AppHandle) {
    show_window(&app);
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    quit_now(&app);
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

#[cfg(windows)]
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

#[cfg(windows)]
fn ps_quote(s: &str) -> String {
    s.replace('\'', "''")
}

#[cfg(windows)]
fn apply_pending_update() -> bool {
    let Some(dir) = app_data_dir() else { return false; };
    let pending_json = dir.join("pending-update.json");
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
    let file_name = info
        .get("file")
        .and_then(|v| v.as_str())
        .or_else(|| info.get("zip").and_then(|v| v.as_str()))
        .unwrap_or("pending-update.zip");
    let safe_name = Path::new(file_name)
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("pending-update.zip");
    let pending_file = dir.join(safe_name);
    if !pending_file.exists() || expected.is_empty() {
        write_log("pending update missing payload/hash");
        return false;
    }
    let installer = pending_file
        .extension()
        .and_then(|v| v.to_str())
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    let mut hasher = Sha256::new();
    match File::open(&pending_file) {
        Ok(mut f) => {
            let mut buf = [0u8; 64 * 1024];
            loop {
                match std::io::Read::read(&mut f, &mut buf) {
                    Ok(0) => break,
                    Ok(n) => hasher.update(&buf[..n]),
                    Err(e) => {
                        write_log(&format!("read pending payload failed: {e}"));
                        return false;
                    }
                }
            }
        }
        Err(e) => {
            write_log(&format!("open pending payload failed: {e}"));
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

    let keep_args: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| a == "--autostart" || a == "--background")
        .collect();
    let start = if keep_args.is_empty() {
        format!("Start-Process -FilePath (Join-Path '{app}' '{exe}')", app = ps_quote(&app_dir.to_string_lossy()), exe = ps_quote(exe_name))
    } else {
        let args = keep_args.iter().map(|a| format!("'{}'", ps_quote(a))).collect::<Vec<_>>().join(",");
        format!(
            "Start-Process -FilePath (Join-Path '{app}' '{exe}') -ArgumentList @({args})",
            app = ps_quote(&app_dir.to_string_lossy()),
            exe = ps_quote(exe_name),
            args = args,
        )
    };
    let apply = if installer {
        format!(
            "Start-Process -FilePath '{payload}' -ArgumentList '/S' -Wait; Remove-Item -LiteralPath '{payload}' -Force -ErrorAction SilentlyContinue;",
            payload = ps_quote(&pending_file.to_string_lossy()),
        )
    } else {
        format!(
            "$stage=Join-Path $env:TEMP ('davx-update-'+[guid]::NewGuid().ToString('N')); Expand-Archive -LiteralPath '{payload}' -DestinationPath $stage -Force; Copy-Item -Path (Join-Path $stage '*') -Destination '{app}' -Recurse -Force; Remove-Item -LiteralPath '{payload}' -Force -ErrorAction SilentlyContinue;",
            payload = ps_quote(&pending_file.to_string_lossy()),
            app = ps_quote(&app_dir.to_string_lossy()),
        )
    };
    let script = format!(
        "$ErrorActionPreference='Stop'; $p={pid}; while (Get-Process -Id $p -ErrorAction SilentlyContinue) {{ Start-Sleep -Milliseconds 250 }}; {apply} Remove-Item -LiteralPath '{json}' -Force -ErrorAction SilentlyContinue; {start}",
        pid = std::process::id(),
        apply = apply,
        json = ps_quote(&pending_json.to_string_lossy()),
        start = start,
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

#[cfg(not(windows))]
fn apply_pending_update() -> bool {
    false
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

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            tray_set_status,
            desktop_state,
            desktop_notify,
            show_main,
            quit_app
        ])
        .setup(|app| {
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

        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        let node_bin = if let Ok(v) = std::env::var("DAVX_NODE_BIN") {
            PathBuf::from(v)
        } else {
            let bundled = resource_dir.join(node_name);
            let sidecar = exe_dir.join(node_name);
            if bundled.exists() { bundled } else if sidecar.exists() { sidecar } else { PathBuf::from("node") }
        };
        #[cfg(unix)]
        if node_bin.is_absolute() {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = fs::metadata(&node_bin) {
                let mut perms = meta.permissions();
                perms.set_mode(0o755);
                let _ = fs::set_permissions(&node_bin, perms);
            }
        }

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
        let proxy = system_proxy();
        if let Some(p) = &proxy {
            log(&log_path, &format!("system proxy for updates: {p}"));
        }
        let mut node_cmd = Command::new(&node_bin);
        node_cmd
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
            .stderr(Stdio::from(err));
        #[cfg(windows)]
        node_cmd.creation_flags(CREATE_NO_WINDOW);
        if let Some(p) = &proxy {
            node_cmd.env("DAVX_UPDATE_PROXY", p);
        }
        let child = node_cmd.spawn().map_err(|e| {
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
            .title("DavX · 文件传输")
            .inner_size(win_w, win_h)
            .min_inner_size(1000.0, 680.0)
            .center()
            .build()?;

        let status_item = MenuItem::with_id(app, "status", "传输：空闲", false, None::<&str>)?;
        let show_item = MenuItem::with_id(app, "show", "显示 DavX", true, None::<&str>)?;
        let quit_item = MenuItem::with_id(app, "quit", "退出 DavX", true, None::<&str>)?;
        let sep = PredefinedMenuItem::separator(app)?;
        let menu = Menu::with_items(app, &[&show_item, &status_item, &sep, &quit_item])?;
        let mut tray_builder = TrayIconBuilder::with_id("main")
            .menu(&menu)
            .tooltip("DavX · 后台运行中")
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id.as_ref() {
                "show" => show_window(app),
                "quit" => quit_now(app),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    show_window(tray.app_handle());
                }
            });
        if let Some(icon) = app.default_window_icon() {
            tray_builder = tray_builder.icon(icon.clone());
        }
        tray_builder.build(app)?;
        app.manage(DesktopState {
            status_item: Mutex::new(Some(status_item)),
            last_status: Mutex::new(String::new()),
            quitting: AtomicBool::new(false),
            close_hint_shown: AtomicBool::new(false),
        });

        let background = std::env::args().any(|a| a == "--background");
        let autostart = std::env::args().any(|a| a == "--autostart");
        if background || (autostart && cfg.desktop.start_minimized) {
            let _ = window.hide();
            log(&log_path, "started hidden in tray");
        }
        log(&log_path, "window + tray created");
        Ok(())
    });

    let builder = builder.on_window_event(|window, event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let handle = window.app_handle();
            let quitting = handle
                .try_state::<DesktopState>()
                .map(|s| s.quitting.load(Ordering::SeqCst))
                .unwrap_or(false);
            if quitting {
                if let Some(state) = handle.try_state::<NodeServer>() {
                    kill_server(&state);
                }
                return;
            }
            api.prevent_close();
            let _ = window.hide();
            if let Some(state) = handle.try_state::<DesktopState>() {
                if !state.close_hint_shown.swap(true, Ordering::SeqCst) {
                    let _ = handle
                        .notification()
                        .builder()
                        .title("DavX 仍在后台运行")
                        .body("传输与远程访问继续；双击托盘图标可重新打开，退出请用托盘菜单。")
                        .show();
                }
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
