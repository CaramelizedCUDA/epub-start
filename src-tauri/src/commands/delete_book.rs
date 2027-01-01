use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::services;

#[tauri::command]
pub async fn delete_book(app: AppHandle, book_id: String) -> Result<String, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::delete_book(
            &app,
            &state.db,
            &state.cover_cache,
            &state.source_manager,
            &book_id,
        )
    })
    .await
}
