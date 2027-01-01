use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::{
    DeleteReadingHistoryResult, LibraryReadingOverview, ReadingActivityReceipt,
    ReadingActivityState, ReadingFootprint, ReadingFootprintScope, ReadingHistoryScope,
    ReadingOverviewPeriod,
};
use crate::services;

#[tauri::command]
pub async fn begin_reading_activity(
    state: tauri::State<'_, AppState>,
    book_id: String,
    utc_offset_minutes: i64,
) -> Result<ReadingActivityReceipt, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::begin_reading_activity(&db, &book_id, utc_offset_minutes)).await
}

#[tauri::command]
pub async fn observe_reading_activity(
    state: tauri::State<'_, AppState>,
    session_id: String,
    sequence: i64,
    activity_state: ReadingActivityState,
    utc_offset_minutes: i64,
) -> Result<ReadingActivityReceipt, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || {
        services::observe_reading_activity(
            &db,
            &session_id,
            sequence,
            activity_state,
            utc_offset_minutes,
        )
    })
    .await
}

#[tauri::command]
pub async fn get_library_reading_overview(
    state: tauri::State<'_, AppState>,
    period: ReadingOverviewPeriod,
    anchor_local_date: String,
    utc_offset_minutes: i64,
) -> Result<LibraryReadingOverview, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || {
        services::get_library_reading_overview(&db, period, &anchor_local_date, utc_offset_minutes)
    })
    .await
}

#[tauri::command]
pub async fn get_reading_footprint(
    state: tauri::State<'_, AppState>,
    scope: ReadingFootprintScope,
) -> Result<ReadingFootprint, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::get_reading_footprint(&db, scope)).await
}

#[tauri::command]
pub async fn delete_reading_history(
    state: tauri::State<'_, AppState>,
    scope: ReadingHistoryScope,
) -> Result<DeleteReadingHistoryResult, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::delete_reading_history(&db, scope)).await
}
