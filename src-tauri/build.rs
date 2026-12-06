fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "probe_hardware",
                "get_model_catalog",
                "install_model",
                "cancel_model_download",
                "delete_model",
                "activate_model",
                "get_runtime_status",
                "unload_llm_now",
                "open_auxiliary_reader_window",
                "read_settings",
                "save_settings",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
