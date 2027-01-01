use std::time::Duration;

use rusqlite::Connection;

/// Journal mode every application connection must run in. WAL keeps readers on
/// their committed snapshot while a writer holds a long transaction, so a long
/// command no longer parks every other connection behind the rollback journal.
pub const WAL_JOURNAL_MODE: &str = "wal";

/// How long SQLite waits for a lock held by another connection before it
/// reports SQLITE_BUSY. rusqlite already installs a 5 s handler on every
/// connection, so this pins the value the app relies on instead of inheriting
/// it from the driver: a command that meets a foreign lock waits, and only
/// then fails.
pub const BUSY_TIMEOUT: Duration = Duration::from_millis(5_000);

/// Applies the connection-level pragmas an application connection needs and
/// returns the journal mode SQLite actually settled on.
///
/// The busy timeout is installed first because switching the journal mode
/// itself needs a lock: without it the mode switch could fail with SQLITE_BUSY
/// while another connection is mid-transaction. The returned mode is reported
/// instead of asserted so a filesystem that cannot host a WAL (no shared
/// memory) degrades to the previous journal mode with the busy timeout still
/// active, rather than refusing to start.
pub fn apply_connection_pragmas(conn: &Connection) -> rusqlite::Result<String> {
    conn.busy_timeout(BUSY_TIMEOUT)?;
    conn.execute_batch("PRAGMA journal_mode = WAL;")?;
    conn.query_row("PRAGMA journal_mode;", [], |row| row.get::<_, String>(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::ErrorCode;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::thread;
    use std::time::Instant;

    fn temp_db_dir() -> PathBuf {
        std::env::temp_dir().join(format!("epubstart-db-connection-{}", uuid::Uuid::new_v4()))
    }

    fn seed_probe_table(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE probe (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
             INSERT INTO probe (label) VALUES ('seed');",
        )
        .unwrap();
    }

    #[test]
    fn application_connection_runs_in_wal_with_a_busy_timeout() {
        let dir = temp_db_dir();
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("epubstart.db");

        let conn = Connection::open(&db_path).unwrap();
        let driver_mode: String = conn
            .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            driver_mode, "delete",
            "a file database must start in the rollback journal mode these pragmas replace"
        );

        // Drop the driver default first so the assertion below proves this
        // module installs the timeout instead of inheriting it.
        conn.busy_timeout(Duration::ZERO).unwrap();
        let journal_mode = apply_connection_pragmas(&conn).unwrap();
        assert_eq!(journal_mode, WAL_JOURNAL_MODE);

        let busy_timeout: i64 = conn
            .query_row("PRAGMA busy_timeout;", [], |row| row.get(0))
            .unwrap();
        assert_eq!(busy_timeout, BUSY_TIMEOUT.as_millis() as i64);

        seed_probe_table(&conn);

        assert!(
            dir.join("epubstart.db-wal").is_file(),
            "a -wal file must exist next to the database while the connection is open"
        );
        assert!(
            dir.join("epubstart.db-shm").is_file(),
            "a -shm file must exist next to the database while the connection is open"
        );

        drop(conn);
        assert!(
            !dir.join("epubstart.db-wal").exists(),
            "closing the last connection must clean up the -wal file"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn second_writer_waits_for_an_open_transaction_instead_of_failing_with_sqlite_busy() {
        let dir = temp_db_dir();
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("epubstart.db");

        let writer = Connection::open(&db_path).unwrap();
        apply_connection_pragmas(&writer).unwrap();
        seed_probe_table(&writer);

        let reader = Connection::open(&db_path).unwrap();
        apply_connection_pragmas(&reader).unwrap();

        // A second writer prepares its connection, then waits for the long
        // transaction to exist before it touches the database.
        let (ready_tx, ready_rx) = mpsc::channel();
        let (go_tx, go_rx) = mpsc::channel::<()>();
        let (attempted_tx, attempted_rx) = mpsc::channel();
        let finished = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(AtomicBool::new(false));
        let second_writer = {
            let db_path = db_path.clone();
            let finished = Arc::clone(&finished);
            let failed = Arc::clone(&failed);
            thread::spawn(move || -> rusqlite::Result<()> {
                let conn = Connection::open(&db_path)?;
                apply_connection_pragmas(&conn)?;
                ready_tx.send(()).ok();
                go_rx.recv().ok();
                attempted_tx.send(()).ok();
                let result = conn.execute_batch(
                    "BEGIN IMMEDIATE;
                     INSERT INTO probe (label) VALUES ('second-command');
                     COMMIT;",
                );
                match result {
                    Ok(()) => finished.store(true, Ordering::SeqCst),
                    Err(_) => failed.store(true, Ordering::SeqCst),
                }
                result
            })
        };
        ready_rx.recv().unwrap();

        // Long transaction: what a long command does, BEGIN IMMEDIATE with no
        // COMMIT yet.
        writer
            .execute_batch(
                "BEGIN IMMEDIATE;
                 INSERT INTO probe (label) VALUES ('long-transaction');",
            )
            .unwrap();

        // Control: the same contention without a busy handler fails at once,
        // which proves the second writer really is blocked by the open
        // transaction.
        let control = Connection::open(&db_path).unwrap();
        control.busy_timeout(Duration::ZERO).unwrap();
        let control_error = control.execute_batch("BEGIN IMMEDIATE;").unwrap_err();
        assert!(
            matches!(
                control_error,
                rusqlite::Error::SqliteFailure(ref failure, _)
                    if failure.code == ErrorCode::DatabaseBusy
            ),
            "a connection without a busy timeout must report SQLITE_BUSY here, got {control_error:?}"
        );
        drop(control);

        // WAL: a reader keeps reading the committed snapshot meanwhile.
        let visible: i64 = reader
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get(0))
            .unwrap();
        assert_eq!(visible, 1, "a reader must not block on the open writer");

        go_tx.send(()).unwrap();
        attempted_rx.recv().unwrap();
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline
            && !finished.load(Ordering::SeqCst)
            && !failed.load(Ordering::SeqCst)
        {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !failed.load(Ordering::SeqCst),
            "the second writer must wait for the open transaction instead of failing"
        );
        assert!(
            !finished.load(Ordering::SeqCst),
            "the second writer must still be waiting while the long transaction is open"
        );

        writer.execute_batch("COMMIT;").unwrap();
        let outcome = second_writer.join().expect("second writer thread panicked");
        assert!(
            outcome.is_ok(),
            "the second writer must finish without SQLITE_BUSY: {outcome:?}"
        );

        let total: i64 = writer
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            total, 3,
            "seed, long transaction and second writer must all persist"
        );

        drop(reader);
        drop(writer);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writer_commits_while_a_reader_holds_an_open_read_transaction() {
        let dir = temp_db_dir();
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("epubstart.db");

        let writer = Connection::open(&db_path).unwrap();
        apply_connection_pragmas(&writer).unwrap();
        seed_probe_table(&writer);

        let reader = Connection::open(&db_path).unwrap();
        apply_connection_pragmas(&reader).unwrap();
        reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM probe;")
            .unwrap();
        let snapshot: i64 = reader
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get(0))
            .unwrap();
        assert_eq!(snapshot, 1);

        // A rollback journal would need an exclusive lock here and report
        // SQLITE_BUSY; WAL lets the writer commit next to an open reader.
        writer
            .execute_batch(
                "BEGIN IMMEDIATE;
                 INSERT INTO probe (label) VALUES ('committed-next-to-a-reader');
                 COMMIT;",
            )
            .unwrap();

        reader.execute_batch("ROLLBACK;").unwrap();
        let after: i64 = reader
            .query_row("SELECT COUNT(*) FROM probe", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            after, 2,
            "the reader must see the committed row once its snapshot ends"
        );

        drop(reader);
        drop(writer);
        fs::remove_dir_all(&dir).unwrap();
    }
}
