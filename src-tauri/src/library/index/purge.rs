//! Forgetting images for good: what [`IndexStore::purge_paths`] does after their files were moved
//! to the Recycle Bin (see [`deletion`](crate::library::deletion)).
//!
//! Unlike a removal from the session (see [`exclusions`](super::exclusions)), nothing is kept for
//! an undo: the file is not in the input folders any more, so the image has nothing to come back
//! to. Everything the index knows by the **path** goes, hidden or not:
//!
//! - the row of `images` (visible, or removed from the session and still undoable);
//! - its row of `cluster_members` (a dormant member too), and the clusters that are left without
//!   an image to show, collected like after a removal;
//! - its row of `excluded_paths`, so that a file that comes back at that path (restored from the
//!   Recycle Bin, say) is a plain new file, and an undo of an earlier removal cannot bring the
//!   deleted image back (the undo counts the images it finds in `images`).
//!
//! The deletion is by path and idempotent: a path with no row is skipped, so it does not matter
//! that a scan that saw the file vanish already deleted the row.

use rusqlite::{OptionalExtension, params};

use super::IndexStore;
use crate::library::error::LibraryError;

/// What the index knew about a path it forgot: what its derived files (thumbnail, preview) are
/// named after.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgedRow {
    pub path: String,
    pub size: u64,
    pub mtime_ns: i64,
    /// The thumbnail file name recorded in the row, if any.
    pub thumbnail: Option<String>,
}

impl IndexStore {
    /// Forgets the images at these paths (the caller runs it in one transaction), see the module
    /// doc. Returns the rows that existed, to remove their derived files.
    pub fn purge_paths(&self, paths: &[String]) -> Result<Vec<PurgedRow>, LibraryError> {
        let mut purged = Vec::with_capacity(paths.len());
        {
            let mut select = self
                .conn
                .prepare_cached("SELECT size, mtime_ns, thumbnail FROM images WHERE path = ?1")?;
            let mut delete_image = self
                .conn
                .prepare_cached("DELETE FROM images WHERE path = ?1")?;
            let mut delete_member = self
                .conn
                .prepare_cached("DELETE FROM cluster_members WHERE path = ?1")?;
            let mut delete_exclusion = self
                .conn
                .prepare_cached("DELETE FROM excluded_paths WHERE path = ?1")?;
            for path in paths {
                let row = select
                    .query_row([path], |row| {
                        Ok(PurgedRow {
                            path: path.clone(),
                            size: row.get::<_, i64>(0)? as u64,
                            mtime_ns: row.get(1)?,
                            thumbnail: row.get(2)?,
                        })
                    })
                    .optional()?;
                purged.extend(row);
                delete_image.execute(params![path])?;
                delete_member.execute(params![path])?;
                delete_exclusion.execute(params![path])?;
            }
        }
        self.collect_clusters()?;
        Ok(purged)
    }
}
