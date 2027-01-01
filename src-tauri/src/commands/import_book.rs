use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::db::models::{Book, SelectedSource};
use crate::services;

#[tauri::command]
pub async fn import_book(app: AppHandle, source: SelectedSource) -> Result<Book, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::import_book(
            &app,
            &state.db,
            &state.cover_cache,
            &state.source_manager,
            source,
        )
    })
    .await
}
