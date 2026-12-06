use tokio::sync::mpsc::UnboundedSender;

use crate::config::normalize_ui_language;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    ToggleMainWindow,
    UnloadLlm,
    Quit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayLabels {
    pub toggle_window: &'static str,
    pub unload_llm: &'static str,
    pub quit: &'static str,
}

impl TrayLabels {
    pub fn for_lang(lang: &str) -> Self {
        match normalize_ui_language(lang).unwrap_or("en") {
            "pt-BR" => Self {
                toggle_window: "Mostrar / Ocultar DeepEvil",
                unload_llm: "Descarregar LLM da VRAM",
                quit: "Sair",
            },
            "es" => Self {
                toggle_window: "Mostrar / Ocultar DeepEvil",
                unload_llm: "Liberar LLM de la VRAM",
                quit: "Salir",
            },
            "fr" => Self {
                toggle_window: "Afficher / Masquer DeepEvil",
                unload_llm: "Libérer le LLM de la VRAM",
                quit: "Quitter",
            },
            "de" => Self {
                toggle_window: "DeepEvil anzeigen / ausblenden",
                unload_llm: "LLM aus VRAM entladen",
                quit: "Beenden",
            },
            "ja" => Self {
                toggle_window: "DeepEvil を表示 / 非表示",
                unload_llm: "VRAM から LLM を解放",
                quit: "終了",
            },
            "ko" => Self {
                toggle_window: "DeepEvil 표시 / 숨기기",
                unload_llm: "VRAM에서 LLM 해제",
                quit: "종료",
            },
            "zh" => Self {
                toggle_window: "显示 / 隐藏 DeepEvil",
                unload_llm: "释放显存中的 LLM",
                quit: "退出",
            },
            "ru" => Self {
                toggle_window: "Показать / Скрыть DeepEvil",
                unload_llm: "Выгрузить LLM из VRAM",
                quit: "Выход",
            },
            _ => Self {
                toggle_window: "Show / Hide DeepEvil",
                unload_llm: "Unload LLM from VRAM",
                quit: "Quit",
            },
        }
    }
}

/// Raw RGBA icon payload passed from Tauri's embedded default window icon into the Linux `ksni` tray.
#[derive(Debug, Clone)]
pub struct TrayIconRgba {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

#[cfg(target_os = "linux")]
mod linux_tray {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::time::Duration;

    use directories::BaseDirs;
    use ksni::menu::StandardItem;
    use ksni::{Icon, MenuItem, Tray, TrayMethods};
    use tokio::sync::mpsc::UnboundedSender;

    use super::{TrayAction, TrayIconRgba, TrayLabels};

    const EMBEDDED_ICON_SVG: &[u8] = include_bytes!("../../public/favicon.svg");
    const EMBEDDED_ICON_128_PNG: &[u8] = include_bytes!("../icons/128x128.png");
    const EMBEDDED_ICON_256_PNG: &[u8] = include_bytes!("../icons/128x128@2x.png");

    fn rgba_to_argb_icon(src: &TrayIconRgba) -> Icon {
        let mut argb = Vec::with_capacity(src.rgba.len());
        let (chunks, _) = src.rgba.as_chunks::<4>();
        for &[r, g, b, a] in chunks {
            argb.extend_from_slice(&[a, r, g, b]);
        }
        Icon {
            width: src.width as i32,
            height: src.height as i32,
            data: argb,
        }
    }

    fn write_file_if_changed_no_symlink(path: &Path, bytes: &[u8]) -> bool {
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.file_type().is_symlink() {
                return false;
            }
            if let Ok(existing) = fs::read(path) {
                if existing == bytes {
                    return false;
                }
            }
        }
        if let Some(parent) = path.parent() {
            if fs::create_dir_all(parent).is_err() {
                return false;
            }
        }
        fs::write(path, bytes).is_ok()
    }

    /// Ensures Wayland compositors (KDE Plasma `kwin_wayland`, GNOME `mutter`, Hyprland) can resolve
    /// the real DeepEvil icon for `app_id = "deepevil-desktop"` even when running standalone or from
    /// an AppImage without a system-wide `/usr/share/applications/deepevil-desktop.desktop` package.
    pub fn ensure_linux_desktop_integration() {
        let Some(base) = BaseDirs::new() else {
            return;
        };
        let xdg_data: PathBuf = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| base.data_local_dir().to_path_buf());

        let hicolor = xdg_data.join("icons/hicolor");
        let mut changed = false;
        changed |= write_file_if_changed_no_symlink(
            &hicolor.join("scalable/apps/deepevil-desktop.svg"),
            EMBEDDED_ICON_SVG,
        );
        changed |= write_file_if_changed_no_symlink(
            &hicolor.join("128x128/apps/deepevil-desktop.png"),
            EMBEDDED_ICON_128_PNG,
        );
        changed |= write_file_if_changed_no_symlink(
            &hicolor.join("256x256/apps/deepevil-desktop.png"),
            EMBEDDED_ICON_256_PNG,
        );

        let system_desktop = Path::new("/usr/share/applications/deepevil-desktop.desktop");
        if !system_desktop.exists() {
            let exec_path = std::env::var_os("APPIMAGE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(|| std::env::current_exe().ok());

            if let Some(exe) = exec_path {
                let exe_str = exe.to_string_lossy();
                // Sanitize Exec value against newlines/control chars
                if !exe_str.chars().any(|c| c.is_control()) {
                    let desktop_content = format!(
                        "[Desktop Entry]\n\
                         Type=Application\n\
                         Version=1.5\n\
                         Name=DeepEvil\n\
                         GenericName=Sovereign AI Research Engine\n\
                         Comment=Local-first multi-pole AI research engine and sovereign desktop app\n\
                         Exec={exe_str}\n\
                         Icon=deepevil-desktop\n\
                         Terminal=false\n\
                         Categories=Network;Utility;Science;\n\
                         Keywords=AI;Research;Search;Local;LLM;Sovereign;\n\
                         StartupNotify=true\n\
                         StartupWMClass=deepevil-desktop\n"
                    );
                    changed |= write_file_if_changed_no_symlink(
                        &xdg_data.join("applications/deepevil-desktop.desktop"),
                        desktop_content.as_bytes(),
                    );
                }
            }
        }

        if changed {
            // Refresh desktop/icon caches best-effort via immutable system tools (never fails boot)
            if Path::new("/usr/bin/gtk-update-icon-cache").is_file() {
                let _ = Command::new("/usr/bin/gtk-update-icon-cache")
                    .args(["-f", "-t"])
                    .arg(&hicolor)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            if Path::new("/usr/bin/kbuildsycoca6").is_file() {
                let _ = Command::new("/usr/bin/kbuildsycoca6")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }

    struct DeepEvilTray {
        tx: UnboundedSender<TrayAction>,
        icon_pixmap: Vec<Icon>,
        labels: TrayLabels,
    }

    impl Tray for DeepEvilTray {
        fn id(&self) -> String {
            "org.deepevil.desktop".to_string()
        }

        fn title(&self) -> String {
            "DeepEvil".to_string()
        }

        fn icon_name(&self) -> String {
            "deepevil-desktop".to_string()
        }

        fn icon_pixmap(&self) -> Vec<Icon> {
            self.icon_pixmap.clone()
        }

        fn activate(&mut self, _x: i32, _y: i32) {
            let _ = self.tx.send(TrayAction::ToggleMainWindow);
        }

        fn menu(&self) -> Vec<MenuItem<Self>> {
            vec![
                StandardItem {
                    label: self.labels.toggle_window.to_string(),
                    activate: Box::new(|this: &mut Self| {
                        let _ = this.tx.send(TrayAction::ToggleMainWindow);
                    }),
                    ..Default::default()
                }
                .into(),
                StandardItem {
                    label: self.labels.unload_llm.to_string(),
                    activate: Box::new(|this: &mut Self| {
                        let _ = this.tx.send(TrayAction::UnloadLlm);
                    }),
                    ..Default::default()
                }
                .into(),
                MenuItem::Separator,
                StandardItem {
                    label: self.labels.quit.to_string(),
                    icon_name: "application-exit".to_string(),
                    activate: Box::new(|this: &mut Self| {
                        let _ = this.tx.send(TrayAction::Quit);
                    }),
                    ..Default::default()
                }
                .into(),
            ]
        }
    }

    pub struct TrayHandle {
        inner: ksni::Handle<DeepEvilTray>,
    }

    impl TrayHandle {
        pub async fn set_language(&self, lang: &str) {
            let next_labels = TrayLabels::for_lang(lang);
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                self.inner.update(move |tray| {
                    tray.labels = next_labels;
                }),
            )
            .await;
        }

        pub async fn shutdown(&self) {
            let _ = tokio::time::timeout(Duration::from_secs(1), self.inner.shutdown()).await;
        }
    }

    /// Spawns pure-Rust DBus StatusNotifierItem tray (`ksni`) without linking
    /// `libayatana-appindicator3`. Degrades gracefully to `None` if no DBus session
    /// or StatusNotifierWatcher exists (AD-1 / STORY-03 AC-1).
    pub async fn spawn_tray(
        tx: UnboundedSender<TrayAction>,
        icon: Option<TrayIconRgba>,
        ui_lang: &str,
    ) -> Option<TrayHandle> {
        let icon_pixmap = icon.as_ref().map(|i| vec![rgba_to_argb_icon(i)]).unwrap_or_default();
        let tray = DeepEvilTray {
            tx,
            icon_pixmap,
            labels: TrayLabels::for_lang(ui_lang),
        };
        match tokio::time::timeout(Duration::from_secs(2), tray.spawn()).await {
            Ok(Ok(handle)) => {
                tracing::info!("Linux ksni StatusNotifierItem tray active");
                Some(TrayHandle { inner: handle })
            }
            Ok(Err(err)) => {
                tracing::warn!(
                    error = %err,
                    "Linux DBus StatusNotifierWatcher unavailable; continuing without system tray"
                );
                None
            }
            Err(_) => {
                tracing::warn!(
                    "Timed out registering Linux ksni tray; continuing without system tray"
                );
                None
            }
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod fallback_tray {
    use tokio::sync::mpsc::UnboundedSender;

    use super::{TrayAction, TrayIconRgba};

    pub fn ensure_linux_desktop_integration() {}

    pub struct TrayHandle;

    impl TrayHandle {
        pub async fn set_language(&self, _lang: &str) {}

        pub async fn shutdown(&self) {}
    }

    pub async fn spawn_tray(
        _tx: UnboundedSender<TrayAction>,
        _icon: Option<TrayIconRgba>,
        _ui_lang: &str,
    ) -> Option<TrayHandle> {
        None
    }
}

#[cfg(target_os = "linux")]
pub use linux_tray::{ensure_linux_desktop_integration, TrayHandle};
#[cfg(not(target_os = "linux"))]
pub use fallback_tray::{ensure_linux_desktop_integration, TrayHandle};

pub async fn spawn_tray(
    tx: UnboundedSender<TrayAction>,
    icon: Option<TrayIconRgba>,
    ui_lang: &str,
) -> Option<TrayHandle> {
    #[cfg(target_os = "linux")]
    {
        linux_tray::spawn_tray(tx, icon, ui_lang).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        fallback_tray::spawn_tray(tx, icon, ui_lang).await
    }
}

#[cfg(test)]
mod tests {
    use super::TrayLabels;

    #[test]
    fn tray_labels_cover_all_nine_locales() {
        assert_eq!(TrayLabels::for_lang("en").quit, "Quit");
        assert_eq!(TrayLabels::for_lang("pt-BR").quit, "Sair");
        assert_eq!(TrayLabels::for_lang("es").quit, "Salir");
        assert_eq!(TrayLabels::for_lang("fr").quit, "Quitter");
        assert_eq!(TrayLabels::for_lang("de").quit, "Beenden");
        assert_eq!(TrayLabels::for_lang("ja").quit, "終了");
        assert_eq!(TrayLabels::for_lang("ko").quit, "종료");
        assert_eq!(TrayLabels::for_lang("zh").quit, "退出");
        assert_eq!(TrayLabels::for_lang("ru").quit, "Выход");
        assert_eq!(TrayLabels::for_lang("unknown").quit, "Quit");
    }
}
