//! Agent tooling — file/shell/web/git/system/code helpers exposed to the
//! frontend via tauri commands in `lib.rs`. This module is a thin facade
//! that re-exports the per-domain submodules so `agent::read_file`,
//! `agent::run_shell`, etc. resolve unchanged.

// Re-exports preserve the original public surface of the pre-refactor
// `agent.rs`. Not every type is referenced by name in `lib.rs` (some are
// reached only via their parent struct's field types), so suppress the
// unused-import noise rather than narrow the surface.
#![allow(unused_imports)]

pub mod browser;
pub(crate) mod cage;
pub(crate) mod cage_caches;
pub mod cage_writes;
pub mod code;
// Gated macOS desktop "Computer Use" driver. macOS-only (CGEvent); the
// commands that call it (commands/agent.rs) cfg-branch to an error elsewhere.
#[cfg(target_os = "macos")]
pub mod computer;
pub mod covered;
pub(crate) mod debuggers;
pub mod extras;
pub mod format;
pub mod fs;
pub mod fs_watcher;
pub mod full_access;
pub mod git;
pub mod injection_scan;
mod rule_lists;
pub(crate) mod safe_io;
pub mod shell;
pub mod snapshot;
pub mod system;
pub mod web;
pub mod workspace;

// Re-export the public API surface so existing `agent::foo` call-sites in
// lib.rs keep working without churn.

pub use fs::{
    apply_patch, confine_ingest_root, edit_file, file_exists, is_protected_read_path, list_dir,
    multi_edit, read_file, read_files, search_files, write_file, write_files, write_new_env_file,
    ApplyPatchFileResult, DirEntry, DirListing, EditOp, EditResult, ExistsResult, MultiEditResult,
    MultiReadEntry, ReadResult, SearchHit, SearchResult, WriteFileSpec,
};

pub use workspace::{
    change_workspace_root, get_workspace_root, on_restore as on_workspace_restore,
    release_earlier_page_runs, release_window_runs, restore_workspace_root, run_begin, run_end,
    workspace_status, RunLease, WorkspaceStatus,
};

pub use cage_writes::Reach;
pub use shell::{
    cancel_shell, classify_shell_risk, kill_running_children, run_code, run_shell,
    shell_reads_only, ShellOpts, ShellResult,
};

pub use web::{
    call_api, classify_http_risk, fetch_local_app, http_request, web_fetch, web_search,
    CallApiInput, HttpReqInput, HttpResp, WebFetchResult, WebSearchHit, WebSearchResult,
};

pub use git::{git_branches, git_commit, git_diff, git_log, git_show, git_status, GitResult};

pub use system::{
    applescript_run, classify_applescript_risk, clipboard_get, clipboard_set, open_app,
    open_path_in_editor, open_result, resolve_app, resolve_open_target, screenshot,
    show_notification, AppTarget, OpenTarget, Opened, ScreenshotResult,
};

pub use code::{find_definition, find_references, read_pdf, PdfResult};
pub use format::{format_code, FormatResult};

pub use browser::{
    BrowserNavigateResult, BrowserOkResult, BrowserScreenshotResult, BrowserTextResult,
};
