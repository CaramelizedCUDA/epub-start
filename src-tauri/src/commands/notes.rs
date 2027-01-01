use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::{CreateNoteInput, Note, UpdateNoteInput};
use crate::services;

#[tauri::command]
pub async fn list_notes(
    state: tauri::State<'_, AppState>,
    book_id: String,
) -> Result<Vec<Note>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_notes(&db, &book_id)).await
}

#[tauri::command]
pub async fn create_note(
    state: tauri::State<'_, AppState>,
    note: CreateNoteInput,
) -> Result<Note, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::create_note(&db, note)).await
}

#[tauri::command]
pub async fn update_note(
    state: tauri::State<'_, AppState>,
    note: UpdateNoteInput,
) -> Result<Note, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::update_note(&db, note)).await
}

#[tauri::command]
pub async fn delete_note(state: tauri::State<'_, AppState>, note_id: String) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::delete_note(&db, &note_id)).await
}
