use std::sync::Arc;

use tauri::{AppHandle, Manager};

use crate::commands::{run_blocking, AppState};
use crate::db::models::{
    CommitImportResult, ImportCandidateSelection, ImportInspectionResult, ReadingProgress,
    SelectedSource, TxtBookEncodingState,
};
use crate::platform;
use crate::services;

#[tauri::command]
pub async fn select_import_sources(app: AppHandle) -> Result<Vec<SelectedSource>, String> {
    platform::select_import_sources(&app).await
}

#[tauri::command]
pub async fn select_comic_folder(app: AppHandle) -> Result<Vec<SelectedSource>, String> {
    platform::select_comic_folder(&app).await
}

#[tauri::command]
pub async fn get_comic_outline(
    app: AppHandle,
    book_id: String,
) -> Result<crate::db::models::ComicOutline, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::comic_outline(&app, &state.db, &book_id)
    })
    .await
}

#[tauri::command]
pub async fn set_comic_reading_preferences(
    app: AppHandle,
    book_id: String,
    reading_direction: String,
    page_layout: String,
) -> Result<crate::db::models::ComicOutline, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::set_comic_reading_preferences(
            &app,
            &state.db,
            &book_id,
            &reading_direction,
            &page_layout,
        )
    })
    .await
}

#[tauri::command]
pub async fn inspect_import_sources(
    app: AppHandle,
    sources: Vec<SelectedSource>,
) -> Result<ImportInspectionResult, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::inspect_import_sources(
            &app,
            &state.source_manager,
            &state.import_inspections,
            sources,
        )
    })
    .await
}

#[tauri::command]
pub async fn commit_import_candidates(
    app: AppHandle,
    inspection_id: String,
    selections: Vec<ImportCandidateSelection>,
) -> Result<CommitImportResult, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::commit_import_candidates(
            &app,
            &state.db,
            &state.cover_cache,
            &state.source_manager,
            &state.import_inspections,
            &inspection_id,
            selections,
        )
    })
    .await
}

#[tauri::command]
pub async fn save_reading_location(
    state: tauri::State<'_, AppState>,
    book_id: String,
    location_kind: String,
    location_version: i64,
    location_payload: String,
    content_revision: Option<String>,
    progression: f64,
) -> Result<ReadingProgress, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || {
        services::save_reading_location(
            &db,
            book_id,
            location_kind,
            location_version,
            location_payload,
            content_revision,
            progression,
        )
    })
    .await
}

#[tauri::command]
pub async fn set_txt_book_encoding(
    app: AppHandle,
    book_id: String,
    encoding_override: String,
) -> Result<TxtBookEncodingState, String> {
    run_blocking(move || {
        let state = app.state::<AppState>();
        services::set_txt_book_encoding(
            &app,
            &state.db,
            &state.source_manager,
            &book_id,
            &encoding_override,
        )
    })
    .await
}
