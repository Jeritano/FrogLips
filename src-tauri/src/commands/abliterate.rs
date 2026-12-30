//! Copies of models that no longer refuse requests.

use super::blocking;
use crate::abliterate::{self, JobStatus, Plan};

#[tauri::command]
pub async fn abliterate_plan(
    source: String,
    bits: Option<u8>,
    size: Option<u64>,
) -> Result<Plan, String> {
    blocking(move || abliterate::plan(&source, bits, size)).await
}

/// Starts making the copy, downloading the model first when it is not here.
/// Its progress goes out as `abliterate-progress` events.
#[tauri::command]
pub async fn abliterate_start(
    app: tauri::AppHandle,
    source: String,
    bits: Option<u8>,
) -> Result<(), String> {
    blocking(move || abliterate::start(app, source, bits)).await
}

/// The running job, or the last one since the app started.
#[tauri::command]
pub fn abliterate_status() -> Option<JobStatus> {
    abliterate::status()
}

#[tauri::command]
pub fn abliterate_stop() -> bool {
    abliterate::stop()
}
