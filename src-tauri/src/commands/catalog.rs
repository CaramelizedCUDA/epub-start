use std::sync::Arc;

use crate::commands::{run_blocking, AppState};
use crate::db::models::{
    BookSeries, BookSummary, BookTag, CreateSeriesInput, CreateTagGroupInput, CreateTagInput,
    Series, SeriesBookPosition, Tag, TagGroup, UpdateSeriesInput, UpdateTagGroupInput,
    UpdateTagInput,
};
use crate::services;

#[tauri::command]
pub async fn list_series(state: tauri::State<'_, AppState>) -> Result<Vec<Series>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_series(&db)).await
}
#[tauri::command]
pub async fn create_series(
    state: tauri::State<'_, AppState>,
    series: CreateSeriesInput,
) -> Result<Series, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::create_series(&db, series)).await
}
#[tauri::command]
pub async fn update_series(
    state: tauri::State<'_, AppState>,
    series: UpdateSeriesInput,
) -> Result<Series, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::update_series(&db, series)).await
}
#[tauri::command]
pub async fn delete_series(
    state: tauri::State<'_, AppState>,
    series_id: String,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::delete_series(&db, &series_id)).await
}
#[tauri::command]
pub async fn set_book_series(
    state: tauri::State<'_, AppState>,
    assignment: BookSeries,
) -> Result<BookSeries, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::set_book_series(&db, assignment)).await
}
#[tauri::command]
pub async fn clear_book_series(
    state: tauri::State<'_, AppState>,
    book_id: String,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::clear_book_series(&db, &book_id)).await
}
#[tauri::command]
pub async fn list_series_books(
    state: tauri::State<'_, AppState>,
    series_id: String,
) -> Result<Vec<BookSeries>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_series_books(&db, &series_id)).await
}
#[tauri::command]
pub async fn reorder_series_books(
    state: tauri::State<'_, AppState>,
    series_id: String,
    positions: Vec<SeriesBookPosition>,
) -> Result<Vec<BookSeries>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::reorder_series_books(&db, &series_id, positions)).await
}
#[tauri::command]
pub async fn list_tag_groups(state: tauri::State<'_, AppState>) -> Result<Vec<TagGroup>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_tag_groups(&db)).await
}
#[tauri::command]
pub async fn create_tag_group(
    state: tauri::State<'_, AppState>,
    group: CreateTagGroupInput,
) -> Result<TagGroup, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::create_tag_group(&db, group)).await
}
#[tauri::command]
pub async fn update_tag_group(
    state: tauri::State<'_, AppState>,
    group: UpdateTagGroupInput,
) -> Result<TagGroup, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::update_tag_group(&db, group)).await
}
#[tauri::command]
pub async fn delete_tag_group(
    state: tauri::State<'_, AppState>,
    group_id: String,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::delete_tag_group(&db, &group_id)).await
}
#[tauri::command]
pub async fn list_tags(state: tauri::State<'_, AppState>) -> Result<Vec<Tag>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_tags(&db)).await
}
#[tauri::command]
pub async fn create_tag(
    state: tauri::State<'_, AppState>,
    tag: CreateTagInput,
) -> Result<Tag, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::create_tag(&db, tag)).await
}
#[tauri::command]
pub async fn update_tag(
    state: tauri::State<'_, AppState>,
    tag: UpdateTagInput,
) -> Result<Tag, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::update_tag(&db, tag)).await
}
#[tauri::command]
pub async fn delete_tag(state: tauri::State<'_, AppState>, tag_id: String) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::delete_tag(&db, &tag_id)).await
}
#[tauri::command]
pub async fn set_book_tags(
    state: tauri::State<'_, AppState>,
    book_id: String,
    tag_ids: Vec<String>,
) -> Result<Vec<BookTag>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::set_book_tags(&db, &book_id, tag_ids)).await
}
#[tauri::command]
pub async fn set_series_tags(
    state: tauri::State<'_, AppState>,
    series_id: String,
    tag_ids: Vec<String>,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::set_series_tags(&db, &series_id, tag_ids)).await
}
#[tauri::command]
pub async fn list_series_tags(
    state: tauri::State<'_, AppState>,
    series_id: String,
) -> Result<Vec<Tag>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_series_tags(&db, &series_id)).await
}
#[tauri::command]
pub async fn list_book_tags(
    state: tauri::State<'_, AppState>,
    book_id: String,
) -> Result<Vec<BookTag>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::list_book_tags(&db, &book_id)).await
}
#[tauri::command]
pub async fn filter_books_by_tags(
    state: tauri::State<'_, AppState>,
    tag_ids: Vec<String>,
) -> Result<Vec<BookSummary>, String> {
    let db = Arc::clone(&state.db);
    run_blocking(move || services::filter_books_by_tags(&db, tag_ids)).await
}
