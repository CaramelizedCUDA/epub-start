//! Row-level maintenance for the external-content FTS5 index
//! `search_documents_fts` (content='search_documents', content_rowid='id').
//!
//! An external-content FTS5 table does not derive index entries from the
//! content table on INSERT or DELETE: the index has to be kept in step with
//! `search_documents` using FTS5's incremental commands. A full
//! `VALUES ('rebuild')` re-tokenizes the entire corpus, so writes here only
//! touch the rows of the book being changed:
//! - remove: `INSERT INTO search_documents_fts(search_documents_fts, rowid, title, body)
//!   VALUES ('delete', ...)` with the exact values that were previously indexed;
//! - add: `INSERT INTO search_documents_fts(rowid, title, body) VALUES (...)`.
//!
//! Callers run these statements inside their own transaction, so a failure
//! rolls the FTS shadow tables and `search_documents` back together.

use rusqlite::{params, Connection};

/// Removes every FTS entry currently indexed for `book_id`. The old column
/// values FTS5's `delete` command needs come from the still-present
/// `search_documents` rows; the caller deletes those content rows afterwards.
pub(crate) fn delete_rows_for_book(conn: &Connection, book_id: &str) -> rusqlite::Result<()> {
    let rows = {
        let mut stmt =
            conn.prepare("SELECT id, title, body FROM search_documents WHERE book_id=?1")?;
        let mapped = stmt.query_map([book_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }
    let mut delete = conn.prepare(
        "INSERT INTO search_documents_fts(search_documents_fts, rowid, title, body) VALUES ('delete', ?1, ?2, ?3)",
    )?;
    for (rowid, title, body) in rows {
        delete.execute(params![rowid, title, body])?;
    }
    Ok(())
}

/// Adds one already-inserted `search_documents` row to the FTS index.
pub(crate) fn insert_row(
    conn: &Connection,
    rowid: i64,
    title: &str,
    body: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO search_documents_fts(rowid, title, body) VALUES (?1, ?2, ?3)",
        params![rowid, title, body],
    )?;
    Ok(())
}
