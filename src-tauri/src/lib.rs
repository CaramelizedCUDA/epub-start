// MSVC 链接器构建 cdylib 时向 stdout 打印 "Creating library ..."，
// cargo 将其作为 linker_messages 警告上抛；该输出无害，按项目惯例静默。
#![allow(linker_messages)]
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::unimplemented,
    )
)]

mod commands;
mod db;
mod formats;
mod platform;
mod protocol;
mod resource_budget;
mod services;
mod source;

use commands::AppState;
use db::migrations;
use protocol::epub_protocol;
use rusqlite::Connection;
use std::sync::{Arc, Mutex};
use tauri::Manager;

// 仅 debug 构建读取 EPUBSTART_DATA_DIR：E2E 把应用数据目录指到工作区内，便于每轮清空。
// release 构建不包含这段逻辑，始终使用平台默认的 app data 目录。
#[cfg(debug_assertions)]
fn debug_data_dir_override() -> Option<std::path::PathBuf> {
    std::env::var_os("EPUBSTART_DATA_DIR")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[allow(clippy::expect_used)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(not(target_os = "android"))]
    let builder = builder.plugin(tauri_plugin_dialog::init());

    builder
        .plugin(platform::init())
        .setup(|app| {
            #[cfg(debug_assertions)]
            let app_data_dir = match debug_data_dir_override() {
                Some(dir) => dir,
                None => app
                    .path()
                    .app_data_dir()
                    .map_err(|e| format!("failed to resolve app data dir: {}", e))?,
            };
            #[cfg(not(debug_assertions))]
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("failed to resolve app data dir: {}", e))?;

            std::fs::create_dir_all(&app_data_dir)
                .map_err(|e| format!("failed to create app data dir: {}", e))?;

            let instance_lock = platform::acquire_instance_lock(&app_data_dir)?;

            let db_path = app_data_dir.join("epubstart.db");
            let conn = Connection::open(&db_path)
                .map_err(|e| format!("failed to open database: {}", e))?;
            let journal_mode = db::connection::apply_connection_pragmas(&conn)
                .map_err(|e| format!("failed to configure database connection: {}", e))?;
            if journal_mode != db::connection::WAL_JOURNAL_MODE {
                eprintln!(
                    "[db] journal_mode is '{journal_mode}' instead of '{}'; WAL is unavailable on this filesystem, busy_timeout still applies",
                    db::connection::WAL_JOURNAL_MODE
                );
            }

            migrations::run_migrations(&conn).map_err(|e| format!("migration failed: {}", e))?;
            let db = Arc::new(Mutex::new(conn));
            let cover_cache =
                services::CoverCache::new(app_data_dir.join("covers"), Arc::clone(&db))?;
            let source_manager =
                source::SourceManager::new(app_data_dir.join("source-cache"), Arc::clone(&db))?;
            services::recover_interrupted_reading_activities(db.as_ref())
                .map_err(|e| format!("reading activity recovery failed: {}", e))?;
            services::recover_interrupted_search_tasks(db.as_ref())
                .map_err(|e| format!("search recovery failed: {}", e))?;

            app.manage(AppState {
                _instance_lock: instance_lock,
                db,
                cover_cache,
                source_manager,
                search_tasks: services::SearchTaskRegistry::default(),
                import_inspections: services::ImportInspectionRegistry::default(),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::select_epub_sources::select_epub_sources,
            commands::import_book::import_book,
            commands::multiformat::select_import_sources,
            commands::multiformat::select_comic_folder,
            commands::multiformat::get_comic_outline,
            commands::multiformat::set_comic_reading_preferences,
            commands::multiformat::inspect_import_sources,
            commands::multiformat::commit_import_candidates,
            commands::multiformat::save_reading_location,
            commands::multiformat::set_txt_book_encoding,
            commands::list_books::list_books,
            commands::open_book::open_book,
            commands::relocate_book::relocate_book,
            commands::delete_book::delete_book,
            commands::get_reading_progress::get_reading_progress,
            commands::save_reading_progress::save_reading_progress,
            commands::reading_activity::begin_reading_activity,
            commands::reading_activity::observe_reading_activity,
            commands::reading_activity::get_library_reading_overview,
            commands::reading_activity::get_reading_footprint,
            commands::reading_activity::delete_reading_history,
            commands::save_book_image::save_book_image,
            commands::notes::list_notes,
            commands::notes::create_note,
            commands::notes::update_note,
            commands::notes::delete_note,
            commands::settings::get_reading_settings,
            commands::settings::get_global_reading_settings,
            commands::settings::save_global_reading_settings,
            commands::settings::save_book_reading_settings,
            commands::settings::clear_book_reading_settings,
            commands::catalog::list_series,
            commands::catalog::create_series,
            commands::catalog::update_series,
            commands::catalog::delete_series,
            commands::catalog::set_book_series,
            commands::catalog::clear_book_series,
            commands::catalog::list_series_books,
            commands::catalog::reorder_series_books,
            commands::catalog::list_tag_groups,
            commands::catalog::create_tag_group,
            commands::catalog::update_tag_group,
            commands::catalog::delete_tag_group,
            commands::catalog::list_tags,
            commands::catalog::create_tag,
            commands::catalog::update_tag,
            commands::catalog::delete_tag,
            commands::catalog::set_book_tags,
            commands::catalog::set_series_tags,
            commands::catalog::list_series_tags,
            commands::catalog::list_book_tags,
            commands::catalog::filter_books_by_tags,
            commands::search::ensure_series_search_index,
            commands::search::get_search_index_status,
            commands::search::cancel_search_index,
            commands::search::search_series,
            commands::search::rebuild_search_index,
            #[cfg(feature = "b3-diagnostics")]
            commands::b3_diagnostics::get_b3_private_data_report,
        ])
        .register_uri_scheme_protocol("epub", epub_protocol)
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
