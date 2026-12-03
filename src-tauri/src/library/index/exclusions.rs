//! The images the user removed from the session: hidden for the rest of the session, their files
//! never touched.
//!
//! An exclusion is stored by the image **path** (`excluded_paths.path` is the primary key), like
//! the cluster membership, so it survives what the id does not: a rescan, the re-indexing of a
//! changed file, and even a file that vanishes and comes back with a new id. The row of the image
//! stays in `images` (the scan keeps working on it, as before, and an undo has something to bring
//! back); every read goes through [`VISIBLE_IMAGES`](super::VISIBLE_IMAGES), which leaves the
//! excluded ones out. Nothing but a session reset (which deletes the index with the rest) makes an
//! excluded image visible again, except [`IndexStore::restore_removal`].
//!
//! **Undo.** Each call of [`IndexStore::exclude_images`] is one *removal*, with a number given by
//! the table `removals` (an `AUTOINCREMENT`, so a number is never reused). The paths it excluded
//! carry that number in `excluded_paths.removal`, and [`IndexStore::restore_removal`] makes exactly
//! those visible again. Only the last removal can be undone: starting a new one makes the
//! previous one final (its paths get `removal = 0`, which no number is). There is no way to list
//! what was removed.
//!
//! **Clusters.** While a removal can be undone, the cluster membership of its images is kept (the
//! member rows stay, the reads ignore them), so an undo gives the clusters back as they were: the
//! same ids, names and members. When the removal becomes final, the member rows of its images are
//! deleted and the clusters left with no image to show are collected (see
//! [`IndexStore::collect_clusters`]).

use rusqlite::params;

use super::IndexStore;
use crate::library::error::LibraryError;

/// What a removal did, as [`IndexStore::exclude_images`] returns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Removal {
    /// The number to give to [`IndexStore::restore_removal`] to undo it (never 0, never reused).
    pub id: i64,
    /// How many images were hidden.
    pub removed: u64,
}

impl IndexStore {
    /// Removes the images with these ids from the session (the caller runs it in one transaction):
    /// they are hidden from every read, in a new removal that can be undone, and the previous
    /// removal becomes final. Repeated ids count once; ids that are not visible (unknown, or
    /// already removed) are skipped. `None` when no id is left (nothing changes then, the previous
    /// removal stays undoable).
    pub fn exclude_images(&self, ids: &[i64]) -> Result<Option<Removal>, LibraryError> {
        let paths = self.paths_of(ids)?;
        if paths.is_empty() {
            return Ok(None);
        }
        // The previous removal can not be undone any more.
        self.conn.execute(
            "UPDATE excluded_paths SET removal = 0 WHERE removal <> 0",
            [],
        )?;
        self.conn.execute("DELETE FROM removals", [])?;
        self.conn
            .execute("INSERT INTO removals DEFAULT VALUES", [])?;
        let id = self.conn.last_insert_rowid();
        {
            let mut statement = self.conn.prepare_cached(
                "INSERT INTO excluded_paths (path, removal) VALUES (?1, ?2) \
                 ON CONFLICT(path) DO UPDATE SET removal = excluded.removal",
            )?;
            for path in &paths {
                statement.execute(params![path, id])?;
            }
        }
        self.collect_clusters()?;
        Ok(Some(Removal {
            id,
            removed: paths.len() as u64,
        }))
    }

    /// Makes visible again the images of a removal that can still be undone (the caller runs it in
    /// one transaction), with the cluster they were in. Returns how many images are visible again
    /// (those whose file is still indexed): 0 for a removal that is final, was undone, or never
    /// existed.
    pub fn restore_removal(&self, removal: i64) -> Result<u64, LibraryError> {
        // 0 is the mark of a final removal, never a number to undo.
        if removal == 0 {
            return Ok(0);
        }
        let restored: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM excluded_paths AS x \
             JOIN images AS i ON i.path = x.path WHERE x.removal = ?1",
            [removal],
            |row| row.get(0),
        )?;
        self.conn
            .execute("DELETE FROM excluded_paths WHERE removal = ?1", [removal])?;
        self.conn
            .execute("DELETE FROM removals WHERE id = ?1", [removal])?;
        Ok(restored as u64)
    }
}
