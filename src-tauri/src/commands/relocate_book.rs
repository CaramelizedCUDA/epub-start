use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::db::models::{Book, SelectedSource};
use crate::services;

#[tauri::command]
pub async fn relocate_book(
    app: AppHandle,
    book_id: String,
    source: SelectedSource,
) -> Result<Book, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::relocate_book(&app, &state.db, &state.source_manager, &book_id, source)
    })
    .await
}
