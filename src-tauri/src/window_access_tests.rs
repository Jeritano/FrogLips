//! The per-window command lists in `permissions/` against the registered
//! commands, and the access Tauri enforces with them.

use std::collections::BTreeSet;

fn registered_commands() -> BTreeSet<String> {
    let lib = include_str!("lib.rs");
    let start = lib.find("generate_handler![").expect("handler list");
    let end = start + lib[start..].find("])").expect("handler list end");
    lib[start..end]
        .lines()
        .skip(1)
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("//"))
        .map(|l| {
            l.trim_end_matches(',')
                .rsplit("::")
                .next()
                .unwrap()
                .to_string()
        })
        .collect()
}

fn allowed(file: &str) -> BTreeSet<String> {
    let text = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("permissions")
            .join(file),
    )
    .unwrap();
    // One permission per file, written as `commands.allow = [ "name", ... ]`.
    let list = text.split("commands.allow = [").nth(1).expect("allow list");
    let list = &list[..list.find(']').expect("allow list end")];
    list.split(',')
        .map(|c| c.trim().trim_matches('"').to_string())
        .filter(|c| !c.is_empty())
        .collect()
}

/// Kept for the main window only.
const MAIN_ONLY: &[&str] = &[
    "mcp_start_server",
    "mcp_stop_server",
    "openrouter_set_key",
    "agent_audit_purge",
    "delete_mlx_model",
    "delete_ollama_model",
    "native_delete_gguf",
    "llmpm_install",
    "llmpm_serve",
    "llmpm_stop",
];

#[test]
fn the_main_window_lists_every_registered_command() {
    assert_eq!(allowed("main-window.toml"), registered_commands());
}

#[test]
fn other_windows_get_a_subset_without_main_only_commands() {
    let all = registered_commands();
    for file in ["conversation-window.toml", "quick-prompt-window.toml"] {
        let list = allowed(file);
        assert!(list.is_subset(&all), "{file}: {:?}", list.difference(&all));
        for c in MAIN_ONLY {
            assert!(!list.contains(*c), "{file} allows {c}");
        }
    }
    assert_eq!(
        allowed("quick-prompt-window.toml"),
        [
            "append_diag_log",
            "quick_prompt_hide",
            "quick_prompt_submit"
        ]
        .map(String::from)
        .into()
    );
}

mod enforced {
    use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
    use tauri::webview::InvokeRequest;

    #[tauri::command]
    fn quick_prompt_hide() {}
    #[tauri::command]
    fn mcp_start_server() {}
    #[tauri::command]
    fn start_server() {}

    fn call(window: &tauri::WebviewWindow<tauri::test::MockRuntime>, cmd: &str) -> bool {
        get_ipc_response(
            window,
            InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .is_ok()
    }

    #[test]
    fn each_window_reaches_only_its_own_commands() {
        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![
                quick_prompt_hide,
                mcp_start_server,
                start_server
            ])
            .build(crate::app_context())
            .unwrap();
        let window = |label: &str| {
            tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap()
        };
        let (main, quick, conv) = (window("main"), window("quick"), window("conv-7"));

        for cmd in ["quick_prompt_hide", "mcp_start_server", "start_server"] {
            assert!(call(&main, cmd), "main: {cmd}");
        }
        assert!(call(&quick, "quick_prompt_hide"));
        assert!(!call(&quick, "mcp_start_server"));
        assert!(!call(&quick, "start_server"));
        assert!(call(&conv, "start_server"));
        assert!(!call(&conv, "mcp_start_server"));
        assert!(!call(&conv, "quick_prompt_hide"));
    }
}
