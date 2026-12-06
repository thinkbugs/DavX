fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "tray_set_status",
            "desktop_state",
            "desktop_notify",
            "show_main",
            "quit_app",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
