use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::db::models::OpenBookResult;
use crate::services;

#[tauri::command]
pub async fn open_book(app: AppHandle, book_id: String) -> Result<OpenBookResult, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::open_book(&app, &state.db, &state.source_manager, &book_id)
    })
    .await
}
