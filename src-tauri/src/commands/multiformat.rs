use tauri::{AppHandle, State};

use crate::commands::AppState;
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
pub fn get_comic_outline(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
) -> Result<crate::db::models::ComicOutline, String> {
    services::comic_outline(&app, state.db.as_ref(), &book_id)
}

#[tauri::command]
pub fn set_comic_reading_preferences(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
    reading_direction: String,
    page_layout: String,
) -> Result<crate::db::models::ComicOutline, String> {
    services::set_comic_reading_preferences(
        &app,
        state.db.as_ref(),
        &book_id,
        &reading_direction,
        &page_layout,
    )
}

#[tauri::command]
pub fn inspect_import_sources(
    app: AppHandle,
    state: State<'_, AppState>,
    sources: Vec<SelectedSource>,
) -> Result<ImportInspectionResult, String> {
    services::inspect_import_sources(
        &app,
        &state.source_manager,
        &state.import_inspections,
        sources,
    )
}

#[tauri::command]
pub fn commit_import_candidates(
    app: AppHandle,
    state: State<'_, AppState>,
    inspection_id: String,
    selections: Vec<ImportCandidateSelection>,
) -> Result<CommitImportResult, String> {
    services::commit_import_candidates(
        &app,
        state.db.as_ref(),
        &state.cover_cache,
        &state.source_manager,
        &state.import_inspections,
        &inspection_id,
        selections,
    )
}

#[tauri::command]
pub fn save_reading_location(
    state: State<'_, AppState>,
    book_id: String,
    location_kind: String,
    location_version: i64,
    location_payload: String,
    content_revision: Option<String>,
    progression: f64,
) -> Result<ReadingProgress, String> {
    services::save_reading_location(
        state.db.as_ref(),
        book_id,
        location_kind,
        location_version,
        location_payload,
        content_revision,
        progression,
    )
}

#[tauri::command]
pub fn set_txt_book_encoding(
    app: AppHandle,
    state: State<'_, AppState>,
    book_id: String,
    encoding_override: String,
) -> Result<TxtBookEncodingState, String> {
    services::set_txt_book_encoding(
        &app,
        state.db.as_ref(),
        &state.source_manager,
        &book_id,
        &encoding_override,
    )
}
