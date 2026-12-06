//! Moving the files of images to the Recycle Bin ("Move to the Recycle Bin" on a selection).
//!
//! **This is the only place that removes a file of the user**, and only by moving it to the
//! Windows Recycle Bin (see [`recycle_bin`](super::recycle_bin): never a permanent delete, so the
//! user restores a file from Explorer). It is an explicit user action on chosen images; nothing
//! else in the application writes in an input folder (the output folder is only written by
//! [`transfer`](super::transfer), which never deletes: it moves a source here, through this module).
//!
//! # What is accepted
//!
//! Only images the user can see (unknown ids, removed ones and images already deleted are
//! `image_not_found`, per image). The path always comes from the index, never from the caller, and
//! each image is checked **before** anything is moved (a refused one gets a stable code, see
//! [`DeleteFailure`]):
//!
//! 1. its folder, once resolved by the file system (`..`, links and junctions followed, `\\?\`
//!    prefixes, case ignored), is inside one of the input folders of the session
//!    (`outside_input_folders` otherwise: a junction made later that leads out is refused too);
//! 2. the entry itself, looked at without following links, is a regular file: not a symbolic link,
//!    a junction, a folder (`not_a_regular_file`); a placeholder of a cloud folder (OneDrive) is a
//!    regular file here, as it is for the scan;
//! 3. it exists (`file_not_found`);
//! 4. no component of its folder, once resolved, is one of the system folders of a drive
//!    (`$RECYCLE.BIN`, `RECYCLER`, `System Volume Information`, case ignored, see
//!    [`scan::SYSTEM_FOLDER_NAMES`]): a file already in the Recycle Bin is never handed to the
//!    shell again, whose behaviour on it is unknown (the scan does not index them either, this is
//!    the second line of defence for a row written by an older scan). The code is
//!    `outside_input_folders`: such a folder is not part of the input folders for this purpose.
//!    The rule looks at the whole resolved path, not only below the input folder, so an input
//!    folder that lies inside one of these names is refused too (the safe side).
//!
//! The checks and the move are **not atomic**: the shell crate resolves the parent folder again
//! right before it moves the file, so a process that can write in that folder could replace a
//! folder by a junction between the check and the move. The outcome is still the Recycle Bin (the
//! application never deletes for good), and such a process already has the rights of the user, so
//! the window is accepted rather than closed.
//!
//! The file may have changed since the scan (the row holds an older size or modification time):
//! it is moved all the same, the path being the identity the user chose; the row is out of date
//! anyway. A file that does not exist any more stays in the library as a failure
//! (`file_not_found`) until a scan finds it gone.
//!
//! # Order and effects
//!
//! The file moves **first**; only then does the image leave the index. For the files that were
//! moved, in one `BEGIN IMMEDIATE` transaction ([`IndexStore::purge_paths`]): the row of the image,
//! its cluster membership (and the clusters left without an image), its row of excluded paths (a
//! file that comes back at that path is a plain new file, and the undo of an earlier removal cannot
//! bring it back); then its thumbnail and preview files are removed from the session folders, and
//! the similarity cache is bumped. An image whose file could not be moved is left exactly as it
//! was. One failure never stops the others.
//!
//! **A file that moved is reported as deleted whatever happens to the index.** If the index
//! cannot be written after the files moved (a locked or damaged index), the call still answers
//! `Ok` with those ids in `deleted`: answering an error would hide which files are gone (a retry
//! would only say `file_not_found`). Their rows then stay, with their cluster membership and
//! derived files, until the next scan or prune finds the files gone; the front end refreshes the
//! library after every call and treats the ids as deleted. The similarity cache is bumped all the
//! same, and the error is reserved for the cases where nothing was moved.
//!
//! The thumbnail and preview files are named from the rows read **before** the move (path, size,
//! time, thumbnail name), not from the rows the purge finds: a scan that already deleted the row
//! meanwhile must not leave the preview behind until the next reset.
//!
//! A scan that runs meanwhile is not stopped: it may still write the row of a file it had read
//! before the move (an image whose file is in the Recycle Bin, until the next scan deletes the row
//! like any other vanished file; moving it again fails with `file_not_found`), and the deletion of
//! the row is by path and idempotent when the scan was faster.
//!
//! # The gate
//!
//! Moving a file can take any time (a slow disk, a network share, an antivirus) and cannot be
//! interrupted, so the read side of [`LibraryJob::read_access`] is **never held while a file
//! moves**: a reset waits for the write side without a timeout and, on Windows, the queries that
//! come after it queue behind it. Like [`preview`](super::preview):
//!
//! 1. under the gate: the rows (path, size, time, thumbnail) of the images, and the cancel token of
//!    [`LibraryJob::preview_cancel_token`] (a reset cancels it before it waits for the gate and
//!    again once it holds it);
//! 2. no gate: the checks and the moves, one file after the other. The token is looked at **between
//!    two files** (never in the middle of one): once a reset began no further file is started, and
//!    the call answers [`DeletionError::Cancelled`];
//! 3. under the gate again: the token is checked, then the index is written and the derived files
//!    removed (local, short). A reset that began meanwhile has cancelled the token: nothing is
//!    written, the session directory is not recreated, and a late call that ends after a reset and
//!    a new session cannot write into it (its token stays cancelled). The files already moved are
//!    in the Recycle Bin, which is right whatever happens to the session.
//!
//! The same applies to a reset that gave up (`scan_cancel_timeout`): the call ends as cancelled, its
//! files stay in the bin and their rows are deleted by the next scan.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::CancelToken;
use super::error::LibraryError;
use super::index::{INDEX_FILE_NAME, ImageRecord, IndexStore, PurgedRow};
use super::job::LibraryJob;
use super::recycle_bin::Trash;
use super::{preview, scan, thumbnail};
use crate::session::paths;

/// The most images one call takes; more is `invalid_argument`. Each file is a separate trip to
/// the shell (a few milliseconds to a second on a slow disk), so a call is kept to a size that
/// ends in minutes at worst, not hours: the caller splits a bigger selection.
pub const MAX_DELETED_IMAGES: usize = 10_000;

/// Why one image was not moved to the Recycle Bin; it stays in the library, untouched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeleteFailure {
    pub id: i64,
    /// A stable code: `image_not_found`, `file_not_found`, `outside_input_folders`,
    /// `not_a_regular_file`, `permission_denied`, `file_in_use`, `recycle_bin_unavailable` or
    /// `trash_failed`.
    pub code: &'static str,
}

/// What [`delete`] answers: the ids that were moved to the Recycle Bin (they are not in the
/// library any more, or, if the index could not be written, their rows stay until the next scan:
/// see the module doc), and, for each of the others, why not. Both in the order of the ids given
/// (repeated ids count once).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Deleted {
    pub deleted: Vec<i64>,
    pub failed: Vec<DeleteFailure>,
}

/// Why a whole call failed (a failure of one image is a [`DeleteFailure`]).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DeletionError {
    /// No id, or more than [`MAX_DELETED_IMAGES`] (the code is `invalid_argument`).
    #[error("{0}")]
    InvalidArgument(String),
    /// The session was reset while the files were moved: the files moved so far are in the
    /// Recycle Bin and nothing was written.
    #[error("the session was reset while the files were moved")]
    Cancelled,
    #[error(transparent)]
    Library(#[from] LibraryError),
}

impl DeletionError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::Cancelled => "delete_cancelled",
            Self::Library(error) => error.code(),
        }
    }
}

/// The session folders [`delete`] works in.
#[derive(Debug, Clone, Copy)]
pub struct Folders<'a> {
    pub cache: &'a Path,
    pub thumbnails: &'a Path,
    pub previews: &'a Path,
}

/// Moves the files of the images with these ids to the Recycle Bin and forgets the images, as the
/// module doc says. `inputs` are the input folders of the session (the only place a file may be
/// taken from). The caller must **not** hold [`LibraryJob::read_access`]: the function takes it
/// itself, never while a file moves.
///
/// `invalid_argument` for no id or more than [`MAX_DELETED_IMAGES`]; the other failures are per
/// image, in the answer.
pub fn delete(
    job: &LibraryJob,
    folders: &Folders<'_>,
    inputs: &[PathBuf],
    ids: &[i64],
    trash: &dyn Trash,
) -> Result<Deleted, DeletionError> {
    if ids.is_empty() {
        return Err(DeletionError::InvalidArgument(
            "deleting needs at least one image".to_string(),
        ));
    }
    if ids.len() > MAX_DELETED_IMAGES {
        return Err(DeletionError::InvalidArgument(format!(
            "at most {MAX_DELETED_IMAGES} images can be deleted at once, got {}",
            ids.len()
        )));
    }
    let mut seen = HashSet::new();
    let distinct: Vec<i64> = ids.iter().copied().filter(|id| seen.insert(*id)).collect();

    // 1. Under the gate: what the index knows, and the token a reset cancels.
    let (records, cancel) = {
        let _access = job.read_access();
        let cancel = job.preview_cancel_token();
        let records = match IndexStore::open_read_only(folders.cache)? {
            Some(index) => index.get_many(&distinct)?,
            None => Vec::new(),
        };
        (records, cancel)
    };
    let mut records: HashMap<i64, ImageRecord> = records
        .into_iter()
        .map(|record| (record.id, record))
        .collect();

    // 2. No gate: the checks and the moves.
    let inputs: Vec<PathBuf> = inputs.iter().map(|input| paths::resolve(input)).collect();
    let mut answer = Deleted::default();
    let mut moved: Vec<PurgedRow> = Vec::new();
    for id in distinct {
        let Some(record) = records.remove(&id) else {
            answer.failed.push(DeleteFailure {
                id,
                code: "image_not_found",
            });
            continue;
        };
        // Between two files, never in the middle of one.
        if cancel.is_cancelled() {
            return Err(DeletionError::Cancelled);
        }
        let outcome = checked_path(&record.path, &inputs)
            .and_then(|path| trash.move_to_trash(&path).map_err(|error| error.code()));
        match outcome {
            Ok(()) => {
                answer.deleted.push(id);
                moved.push(purged_row(record));
            }
            Err(code) => answer.failed.push(DeleteFailure { id, code }),
        }
    }
    if moved.is_empty() {
        return Ok(answer);
    }

    // 3. Under the gate again: forget the images whose file is in the Recycle Bin.
    forget_moved(job, folders, &cancel, &moved)?;
    Ok(answer)
}

/// The third step of [`delete`], shared with the transfer that moves its sources (see
/// [`transfer`](super::transfer)): under the read side of the gate, checks that no reset began
/// since `cancel` was taken (`Err(Cancelled)` and nothing written otherwise), forgets the images
/// whose file went to the Recycle Bin (rows, cluster membership, exclusions, in one transaction),
/// bumps the similarity cache and removes their derived files. A failed index write is **not** an
/// error: the files are in the bin whatever the index says (module doc), the rows stay until the
/// next scan.
pub(crate) fn forget_moved(
    job: &LibraryJob,
    folders: &Folders<'_>,
    cancel: &CancelToken,
    moved: &[PurgedRow],
) -> Result<(), DeletionError> {
    let _access = job.read_access();
    if cancel.is_cancelled() || !folders.cache.join(INDEX_FILE_NAME).is_file() {
        return Err(DeletionError::Cancelled);
    }
    let paths: Vec<String> = moved.iter().map(|row| row.path.clone()).collect();
    let forgotten = forget(folders.cache, &paths);
    // Bumped under the gate, after the commit (see `SimilarityCache`): the cached orders hold
    // ids of images that just went. Also when the write failed: it may have changed rows.
    job.similarity().bump();
    // The files are in the Recycle Bin whatever the index says (module doc): a failed write only
    // leaves the rows (and their derived files) for the next scan.
    if forgotten.is_ok() {
        for row in moved {
            remove_derived_files(folders, row);
        }
    }
    Ok(())
}

/// What the index knew about the image of `record`, to forget it after its file moved: named from
/// the row read **before** the move.
pub(crate) fn purged_row(record: ImageRecord) -> PurgedRow {
    PurgedRow {
        path: record.data.path,
        size: record.data.size,
        mtime_ns: record.data.mtime_ns,
        thumbnail: record.data.thumbnail,
    }
}

/// Deletes the rows of the paths in one transaction; `Ok` when there is no index of the current
/// schema (nothing to forget).
fn forget(cache_dir: &Path, paths: &[String]) -> Result<(), LibraryError> {
    let Some(mut index) = IndexStore::open_for_write(cache_dir)? else {
        return Ok(());
    };
    index.transaction(|store| store.purge_paths(paths))?;
    index.close()
}

/// The path to move for the file recorded at `recorded`, or the code of the check it failed (see
/// the module doc). The returned path is the resolved folder plus the file name. The shell
/// resolves the parent again when it moves the file, so check and move are not atomic.
fn checked_path(recorded: &str, inputs: &[PathBuf]) -> Result<PathBuf, &'static str> {
    checked_file(recorded, inputs).map(|file| file.path)
}

/// A file of an input folder that passed the checks of the module doc.
#[derive(Debug)]
pub(crate) struct CheckedFile {
    /// The resolved folder plus the file name.
    pub path: PathBuf,
    /// The resolved folder (links, junctions, `..` and case settled by the file system).
    pub folder: PathBuf,
    /// The metadata of the entry itself (not of what a link would lead to) when it was checked.
    pub metadata: fs::Metadata,
}

/// The checks of the module doc, shared with the transfer (see [`transfer`](super::transfer)):
/// the recorded path, once resolved, is a regular file of an input folder (`inputs` resolved by
/// [`paths::resolve`]), not in a system folder.
pub(crate) fn checked_file(
    recorded: &str,
    inputs: &[PathBuf],
) -> Result<CheckedFile, &'static str> {
    let recorded = Path::new(recorded);
    if !recorded.is_absolute() {
        return Err("outside_input_folders");
    }
    let (Some(folder), Some(name)) = (recorded.parent(), recorded.file_name()) else {
        return Err("not_a_regular_file");
    };
    let folder = fs::canonicalize(folder).map_err(|error| io_code(&error))?;
    if !inputs.iter().any(|input| paths::is_within(&folder, input)) {
        return Err("outside_input_folders");
    }
    // A file in the Recycle Bin or in a volume metadata folder: never handed to the shell.
    if folder
        .components()
        .any(|part| scan::is_system_folder_name(part.as_os_str()))
    {
        return Err("outside_input_folders");
    }
    let path = folder.join(name);
    let metadata = fs::symlink_metadata(&path).map_err(|error| io_code(&error))?;
    // `is_file` of the entry itself: false for a symbolic link, a junction and a folder.
    if metadata.file_type().is_file() {
        Ok(CheckedFile {
            path,
            folder,
            metadata,
        })
    } else {
        Err("not_a_regular_file")
    }
}

fn io_code(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::NotFound => "file_not_found",
        io::ErrorKind::PermissionDenied => "permission_denied",
        _ => "trash_failed",
    }
}

/// Removes the thumbnail and the preview of a forgotten image (named from the row as it was when
/// the call read it). Best effort: a file that stays is
/// only space, and a reset deletes it.
fn remove_derived_files(folders: &Folders<'_>, row: &PurgedRow) {
    if let Some(name) = &row.thumbnail
        && thumbnail::is_thumbnail_file_name(name)
    {
        remove_plain_file(&folders.thumbnails.join(name));
    }
    let name = preview::file_name(&preview::key(&row.path, row.mtime_ns, row.size));
    if preview::is_preview_file_name(&name) {
        remove_plain_file(&folders.previews.join(name));
    }
}

/// Removes `path` only when it is a plain file (never a link, never a folder).
fn remove_plain_file(path: &Path) {
    if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_file()) {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests;
