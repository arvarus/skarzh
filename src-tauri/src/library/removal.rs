//! Removing images from the session ("Remove from session" on a selection) and undoing it.
//!
//! A removed image is hidden for the whole session, scans included: it is in no list, count,
//! order, cluster or duplicate group, `library_get` does not find it, and it is never asked for
//! again. **Its file is never touched**, nor is anything in the input folders: only the index
//! changes. A session reset forgets every removal with the rest of the session. See
//! [`index`](super::index) (`exclusions`) for how it is stored (by path, so a rescan or a changed
//! file does not bring an image back) and what happens to the clusters.
//!
//! Only the last removal can be undone, with the number [`remove`] returned. There is no list of
//! the removed images, on purpose.
//!
//! Like [`cluster`](super::cluster), every function opens its own short-lived read-write
//! connection (never creating or migrating anything) and closes it before returning, so the callers
//! hold [`LibraryJob::read_access`](super::job::LibraryJob::read_access) while they run (a session
//! reset waits for them) and bump the similarity cache after a change of rows (see
//! [`library_commands`](crate::library_commands)).

use std::path::Path;

use serde::Serialize;

use super::error::LibraryError;
use super::index::IndexStore;

/// The most images one removal takes; more is `invalid_argument` (the same limit as a cluster).
pub const MAX_REMOVED_IMAGES: usize = 100_000;

/// What [`remove`] answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    /// The number to give to [`restore`] to undo this removal, while it is the last one.
    pub removal_id: i64,
    /// How many images were hidden (the ids that were unknown or already removed are not
    /// counted).
    pub removed: u64,
}

/// What [`restore`] answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Restored {
    /// How many images are visible again: 0 when the removal was not the last one any more (or
    /// was already undone, or the session was reset), fewer than were removed when a scan found
    /// some of the files gone meanwhile.
    pub restored: u64,
}

/// Why removing or restoring failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RemovalError {
    /// A parameter is out of range (the code is `invalid_argument`).
    #[error("{0}")]
    InvalidArgument(String),
    /// None of the images given is in the session (they are unknown, already removed, or there is
    /// no index).
    #[error("image not found")]
    ImageNotFound,
    #[error(transparent)]
    Library(#[from] LibraryError),
}

impl RemovalError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::ImageNotFound => "image_not_found",
            Self::Library(error) => error.code(),
        }
    }

    /// Whether the index may have changed although the call failed (a failure after the commit,
    /// when closing): the caller then treats the rows as changed.
    pub fn may_have_changed_rows(&self) -> bool {
        matches!(self, Self::Library(_))
    }
}

/// Removes the images with these ids from the session, in one transaction: repeated ids count
/// once, ids that are not in the index or are already removed are skipped. The previous removal
/// becomes final (it can not be undone any more), and the clusters of the removed images keep them
/// until then (see the module `exclusions` of the index).
///
/// `invalid_argument` for no id or more than [`MAX_REMOVED_IMAGES`]; `image_not_found` when none
/// of the ids is a visible image (nothing changes then).
pub fn remove(cache_dir: &Path, ids: &[i64]) -> Result<Removed, RemovalError> {
    if ids.is_empty() {
        return Err(RemovalError::InvalidArgument(
            "removing needs at least one image".to_string(),
        ));
    }
    if ids.len() > MAX_REMOVED_IMAGES {
        return Err(RemovalError::InvalidArgument(format!(
            "at most {MAX_REMOVED_IMAGES} images can be removed at once, got {}",
            ids.len()
        )));
    }
    let mut distinct = ids.to_vec();
    distinct.sort_unstable();
    distinct.dedup();
    let Some(mut index) = IndexStore::open_for_write(cache_dir)? else {
        return Err(RemovalError::ImageNotFound);
    };
    let removal = index.transaction(|store| store.exclude_images(&distinct))?;
    index.close()?;
    removal
        .map(|removal| Removed {
            removal_id: removal.id,
            removed: removal.removed,
        })
        .ok_or(RemovalError::ImageNotFound)
}

/// Undoes a removal: its images are visible again, in their clusters. Only the last removal can be
/// undone; for another number, one already undone or a session that has no index, nothing changes
/// and `restored` is 0 (not an error: the user pressed Undo too late). `invalid_argument` for a
/// number that is not positive.
pub fn restore(cache_dir: &Path, removal_id: i64) -> Result<Restored, RemovalError> {
    if removal_id <= 0 {
        return Err(RemovalError::InvalidArgument(format!(
            "removalId must be positive, got {removal_id}"
        )));
    }
    let Some(mut index) = IndexStore::open_for_write(cache_dir)? else {
        return Ok(Restored { restored: 0 });
    };
    let restored = index.transaction(|store| store.restore_removal(removal_id))?;
    index.close()?;
    Ok(Restored { restored })
}

#[cfg(test)]
mod tests;
