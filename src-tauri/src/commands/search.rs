use std::sync::Arc;

use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::db::models::{SearchIndexStatus, SearchResult, SearchTaskStatus};
use crate::services;

#[tauri::command]
pub async fn ensure_series_search_index(
    app: AppHandle,
    series_id: String,
) -> Result<SearchTaskStatus, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::ensure_series_search_index(&app, &state.db, &state.search_tasks, series_id, false)
    })
    .await
}

#[tauri::command]
pub async fn rebuild_search_index(
    app: AppHandle,
    series_id: String,
) -> Result<SearchTaskStatus, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::ensure_series_search_index(&app, &state.db, &state.search_tasks, series_id, true)
    })
    .await
}

#[tauri::command]
pub async fn get_search_index_status(
    state: tauri::State<'_, AppState>,
    series_id: String,
) -> Result<SearchIndexStatus, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::get_search_index_status(&db, &series_id)).await
}

#[tauri::command]
pub fn cancel_search_index(
    state: tauri::State<'_, AppState>,
    task_id: String,
) -> Result<(), String> {
    services::cancel_search_index(&state.search_tasks, &task_id)
}

#[tauri::command]
pub async fn search_series(
    state: tauri::State<'_, AppState>,
    series_id: String,
    query: String,
    limit: Option<i64>,
) -> Result<Vec<SearchResult>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::search_series(&db, &series_id, query, limit)).await
}
