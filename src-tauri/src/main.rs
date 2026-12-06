#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // AD-1: Prevent WebKitGTK blank/white screen crashes on NVIDIA/Wayland Linux
    // before GTK or WebKit initializes, while honoring explicit user overrides.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    deepevil_desktop_lib::run();
}
