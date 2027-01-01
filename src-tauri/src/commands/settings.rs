use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::{
    BookReadingSettings, BookReadingSettingsInput, ReadingSettings, ReadingSettingsInput,
    ReadingSettingsResult,
};
use crate::services;

#[tauri::command]
pub async fn get_reading_settings(
    state: tauri::State<'_, AppState>,
    book_id: String,
) -> Result<ReadingSettingsResult, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::get_reading_settings(&db, &book_id)).await
}

#[tauri::command]
pub async fn get_global_reading_settings(
    state: tauri::State<'_, AppState>,
) -> Result<ReadingSettings, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::get_global_reading_settings(&db)).await
}

#[tauri::command]
pub async fn save_global_reading_settings(
    state: tauri::State<'_, AppState>,
    settings: ReadingSettingsInput,
) -> Result<ReadingSettings, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::save_global_reading_settings(&db, settings)).await
}

#[tauri::command]
pub async fn save_book_reading_settings(
    state: tauri::State<'_, AppState>,
    settings: BookReadingSettingsInput,
) -> Result<BookReadingSettings, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::save_book_reading_settings(&db, settings)).await
}

#[tauri::command]
pub async fn clear_book_reading_settings(
    state: tauri::State<'_, AppState>,
    book_id: String,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::clear_book_reading_settings(&db, &book_id)).await
}
