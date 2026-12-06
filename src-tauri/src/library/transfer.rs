//! Sending images to the destination folder: copying them, or moving them, to the **output
//! folder** of the session, laid out by the session's path template.
//!
//! **The output folder is the only place, besides the session directory, where the application
//! creates files** (the Recycle Bin move of [`deletion`](super::deletion) removes files from the
//! input folders; nothing else writes there). Everything is **additive**: the transfer never
//! overwrites, replaces, renames or deletes anything in the destination, and never modifies a
//! source. Two operations, chosen per call:
//!
//! - `copy`: the file is copied, the source stays where it is;
//! - `move`: the file is copied **and verified**, then the source goes to the Windows Recycle Bin
//!   through [`recycle_bin::Trash`] and the image leaves the library exactly as after
//!   `library_delete` (rows, cluster membership, thumbnail, preview, similarity cache: the code of
//!   [`deletion`](super::deletion) does it). A permanent delete exists nowhere.
//!
//! Two functions, both plain (the Tauri commands are `library_transfer_plan` and
//! `library_transfer`):
//!
//! - [`plan`]: **read only**. For each image, the path it would get and a status: `ready`,
//!   `alreadyThere` (a file with the same SHA-256 already sits at the target), `conflict`
//!   (another file sits there) or `error` with a stable code. It writes nothing, not even the
//!   output folder.
//! - [`transfer`]: does it. `conflict_choices` maps an image id to [`ConflictChoice::Skip`] or
//!   [`ConflictChoice::KeepBoth`] (the file is written next to the other one under a free name,
//!   `IMG_0042 (1).jpg`); a conflict without a choice is skipped.
//!
//! # What is accepted
//!
//! Only images the user can see (`image_not_found` per image otherwise: unknown, removed from the
//! session, already deleted or moved). The **source** goes through the checks of
//! [`deletion::checked_file`](super::deletion): the path comes from the index, is inside an input
//! folder once resolved, is a regular file (never a link, a junction, a folder) and is not in a
//! system folder. The **target** is made by the template ([`target`]) and is checked to stay under
//! the output folder: no `..`, no link or junction on the way, an output folder that overlaps an
//! input folder is refused, a missing output folder is created by the first file that needs it.
//!
//! A status is never trusted from an earlier call: [`transfer`] looks at the disk again for every
//! image, one file after the other, so what happened in the destination since the plan (or
//! between two images of the same call: two images with the same target) is handled like any
//! other state.
//!
//! # A file at the target
//!
//! The target holds a file with the same size and the same SHA-256 as the source (the index's
//! `content_hash` in the plan; the file itself, read again, in the transfer): `alreadyThere`.
//! Nothing is written; for `move` the source goes to the Recycle Bin (its identical copy is
//! there), and the image is reported in `transferred` with `existing: true` for both operations.
//! Anything else at the target (another file, a folder, a link) is a `conflict`: `skip` leaves
//! the image alone, `keepBoth` writes the copy under the first free `name (n).ext` (and, when
//! such a name already holds the very same file from an earlier run, reports that one as
//! `existing` instead of writing a third copy).
//!
//! # Writing a file
//!
//! See [`copy`]: a uniquely named temporary file in the folder of the target, the source's
//! modification time, a flush, a verification of the size and of the SHA-256 read back from the
//! disk, then a rename that never replaces. A failed copy leaves no partial file (every error
//! return removes the temporary file; a crash, or a panic in a release build, which aborts, can
//! leave a `.skarzh-<pid>-<n>.part` file, which is never swept: nothing is deleted in the
//! destination). The source must still be the file that was checked (same size and modification
//! time) when it is opened, and again just before the copy is published: a source that changed
//! meanwhile is `copy_verification_failed`, nothing is written. For `move`, the source is moved
//! to the Recycle Bin only after that, and only if it still has the size and modification time it
//! had when it was checked (a source that changed after the copy is kept and reported, the copy
//! stays).
//!
//! # Is the target the source?
//!
//! A path is not an identity. Before a file at the target is taken for an earlier copy (same
//! size, same hash) or stepped over, it is compared with the source by the **identity the file
//! system gives a file** ([`file_id`]): an output folder reached through an alias of an input
//! folder (an administrative share, a host alias, a hard link) holds the source itself, and a
//! `move` would send the only copy to the Recycle Bin. The same file is `outside_output_folder`,
//! for the plan and for the transfer. An alias to a folder where nothing exists yet cannot be
//! seen this way (there is no file to compare); the session refuses an output that overlaps an
//! input, and the output folder is resolved like the inputs are.
//!
//! # Answer and failures
//!
//! [`Transfer`]: `transferred` (the image is at the destination: `target`, `existing`, and
//! `sourceError` when, for `move`, the copy is there but the source could not be moved to the
//! Recycle Bin and **stays in the library**: a copied file is never reported as failed),
//! `skipped` (`conflict` with no choice, `skip` chosen, `cancelled`), `failed` (a code, the image
//! untouched), each in the order of the ids (repeated ids count once). **Files already written
//! are always reported**: the call fails as a whole (`Err`) only when nothing was done
//! (`invalid_argument`, `no_session`, an unusable template, the index codes, or
//! `transfer_cancelled` before the first file).
//!
//! # The gate
//!
//! Reading and writing a file can take any time (a slow disk, a card, a share) and cannot be
//! interrupted, so the read side of [`LibraryJob::read_access`] is **never held while a file is
//! read or written**, exactly as for the Recycle Bin move:
//!
//! 1. under the gate: the rows (and, for the plan, the content hashes) and the cancel token of
//!    [`LibraryJob::preview_cancel_token`] (a reset cancels it before it waits for the gate and
//!    again once it holds it);
//! 2. no gate: the checks, the copies and the moves, one file after the other. The token is
//!    looked at **between two files**, never in the middle of one: once a reset began no further
//!    file is started and the rest is reported `cancelled` (the call is an `Err` only when no
//!    file had been written yet);
//! 3. `move` only, under the gate again: the same step as `library_delete`
//!    ([`deletion::forget_moved`](super::deletion)): when the token was cancelled nothing is
//!    written and the session directory is not recreated, a call that ends after a reset and a
//!    new session cannot write in the new one. A copy (which writes nothing in the session)
//!    needs no third step. The files already written and moved are right whatever happens to the
//!    session.

mod copy;
mod target;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub use self::copy::{Copied, Copier, FileCopier, Snapshot, SourceChanged};
use self::copy::{Published, stage};
use self::target::{Destination, Folder, Rendered};
use super::deletion::{self, CheckedFile, Folders};
use super::error::LibraryError;
use super::index::{ImageRecord, IndexStore, PurgedRow};
use super::job::LibraryJob;
use super::recycle_bin::Trash;
use super::{CancelToken, content_hash, file_id, scan};
use crate::session::paths;
use crate::session::template::{self, PathTemplate, TemplateError};

/// The most images one call takes; more is `invalid_argument`. A file is copied, read back and
/// possibly hashed again, so a call is kept to a size that ends in minutes, not hours: the caller
/// splits a bigger selection (and shows its progress between calls).
pub const MAX_TRANSFERRED_IMAGES: usize = 1000;

/// How many names `keepBoth` tries (`name (1).ext` to `name (9999).ext`) before giving up.
pub(crate) const MAX_ALTERNATIVES: u32 = 9_999;

/// How many of the names `keepBoth` tries may be files of the size of the source, which have to be
/// read and hashed to know whether they are an earlier copy: past that the image fails with
/// `copy_failed`. A name that is free, or a file of another size, costs a `stat` and is stepped
/// over up to [`MAX_ALTERNATIVES`]; a destination full of same-size files cannot make one image
/// cost thousands of full-file reads.
pub(crate) const MAX_HASHED_ALTERNATIVES: usize = 16;

/// What to do with the files, chosen per call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Operation {
    /// Copy; the source is never touched.
    Copy,
    /// Copy and verify, then move the source to the Recycle Bin.
    Move,
}

/// What to do with an image whose target holds another file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictChoice {
    /// Leave the image alone.
    Skip,
    /// Write the copy next to the other file, under a free name.
    KeepBoth,
}

/// What a transfer needs of the session: where the images may be taken from, where they go and
/// how they are laid out (the template is the session's, already validated when it was made, and
/// validated again here).
#[derive(Debug, Clone)]
pub struct Config {
    pub inputs: Vec<PathBuf>,
    pub output_folder: PathBuf,
    pub path_template: String,
}

/// The state of the target of one image, see [`PlannedImage`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlanStatus {
    /// Nothing sits at the target: the file would be written there.
    Ready,
    /// The very same file (same size, same SHA-256) already sits at the target.
    AlreadyThere,
    /// Something else sits at the target.
    Conflict,
    /// The image cannot be sent; `code` says why.
    Error,
}

/// One line of the plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedImage {
    pub id: i64,
    pub status: PlanStatus,
    /// The stable code of an `error` status, `None` otherwise.
    pub code: Option<&'static str>,
    /// The path the file would get (the output folder as configured, the folders of the template,
    /// the file name): `None` when it could not be worked out (an `error` before that).
    pub target: Option<String>,
    /// The date of the path is the modification date of the file: the image has no date taken.
    pub date_fallback: bool,
}

/// An image that is at the destination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transferred {
    pub id: i64,
    /// Where the file is (with `keepBoth`, the name it got).
    pub target: String,
    /// The file was already there (the very same file): nothing was written.
    pub existing: bool,
    /// `move` only: the file is at the destination but the source could not be moved to the
    /// Recycle Bin (`file_in_use`, `permission_denied`, `file_not_found`, `recycle_bin_unavailable`,
    /// `trash_failed`, or `copy_verification_failed` when the source changed meanwhile): the
    /// image stays in the library, its file untouched.
    pub source_error: Option<&'static str>,
}

/// An image the call did not handle, without it being a failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub id: i64,
    /// `conflict` (another file at the target and no choice), `skip` (the choice), `cancelled` (a
    /// session reset began before it was started).
    pub reason: &'static str,
}

/// An image that could not be sent: nothing was written for it and its source is untouched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TransferFailure {
    pub id: i64,
    /// A stable code, see the README ("Library error codes").
    pub code: &'static str,
}

/// What [`transfer`] answers, each list in the order of the ids given.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Transfer {
    pub transferred: Vec<Transferred>,
    pub skipped: Vec<Skipped>,
    pub failed: Vec<TransferFailure>,
}

/// Why a whole call failed (a failure of one image is a [`TransferFailure`] or a plan `error`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TransferError {
    /// No id, or more than [`MAX_TRANSFERRED_IMAGES`] (the code is `invalid_argument`).
    #[error("{0}")]
    InvalidArgument(String),
    /// The session was reset before any file was written.
    #[error("the session was reset before the transfer started")]
    Cancelled,
    /// The template of the session is not valid (it was when the session was made).
    #[error(transparent)]
    Template(#[from] TemplateError),
    #[error(transparent)]
    Library(#[from] LibraryError),
}

impl TransferError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::Cancelled => "transfer_cancelled",
            Self::Template(error) => error.code(),
            Self::Library(error) => error.code(),
        }
    }
}

/// The stable code of an i/o failure while reading or writing a file of a transfer.
pub(crate) fn io_code(error: &io::Error) -> &'static str {
    // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
    if matches!(error.raw_os_error(), Some(32 | 33)) {
        return "file_in_use";
    }
    // ERROR_HANDLE_DISK_FULL, ERROR_DISK_FULL
    if matches!(error.raw_os_error(), Some(39 | 112)) || error.kind() == io::ErrorKind::StorageFull
    {
        return "disk_full";
    }
    match error.kind() {
        io::ErrorKind::NotFound => "file_not_found",
        io::ErrorKind::PermissionDenied => "copy_permission_denied",
        _ => "copy_failed",
    }
}

fn check_ids(ids: &[i64]) -> Result<Vec<i64>, TransferError> {
    if ids.is_empty() {
        return Err(TransferError::InvalidArgument(
            "sending needs at least one image".to_string(),
        ));
    }
    if ids.len() > MAX_TRANSFERRED_IMAGES {
        return Err(TransferError::InvalidArgument(format!(
            "at most {MAX_TRANSFERRED_IMAGES} images can be sent at once, got {}",
            ids.len()
        )));
    }
    let mut seen = HashSet::new();
    Ok(ids.iter().copied().filter(|id| seen.insert(*id)).collect())
}

/// The template of the session, parsed and validated.
fn parse_template(config: &Config) -> Result<PathTemplate, TransferError> {
    Ok(template::validate(&config.path_template)?)
}

/// An image that passed the source checks, with where it goes.
struct Prepared {
    file: CheckedFile,
    /// The size and modification time the source had when it was checked: what is copied, and
    /// what must still be there when the copy is published and when the source is moved.
    snapshot: Snapshot,
    rendered: Rendered,
}

/// Checks the source and works out the target of `record`; `Err` is the code of the image.
fn prepare(
    record: &ImageRecord,
    inputs: &[PathBuf],
    template: &PathTemplate,
    destination: &Result<Destination, &'static str>,
) -> Result<Prepared, &'static str> {
    let file = deletion::checked_file(&record.path, inputs).map_err(|code| match code {
        // The check's own codes for "anything else" and "denied" are about the Recycle Bin: here
        // they are about reading the file.
        "trash_failed" => "copy_failed",
        "permission_denied" => "copy_permission_denied",
        other => other,
    })?;
    let modified = file.metadata.modified().map_err(|error| io_code(&error))?;
    let snapshot = Snapshot::of(&file.metadata).ok_or("io")?;
    let file_name = file
        .path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let folder_name = file
        .folder
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let rendered = target::render(template, record, &file_name, &folder_name, modified)?;
    if let Err(code) = destination {
        return Err(code);
    }
    Ok(Prepared {
        file,
        snapshot,
        rendered,
    })
}

/// The SHA-256 of a source file, read on demand (a transfer reads the file again, the plan starts
/// from the index's hash).
struct SourceHash<'a> {
    path: &'a Path,
    value: Option<String>,
}

impl SourceHash<'_> {
    fn get(&mut self) -> Result<&str, &'static str> {
        if self.value.is_none() {
            let hash = content_hash::hash_file(self.path, &|| false)
                .map_err(|error| io_code(&error))?
                .expect("a hash that is never stopped is complete");
            self.value = Some(hash);
        }
        Ok(self.value.as_deref().unwrap_or_default())
    }
}

/// What sits at one path of the destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Slot {
    /// Nothing.
    Free,
    /// The very same file.
    Same,
    /// Anything else (another file, a folder, a link).
    Taken,
}

/// Looks at `path` (never following a link) and compares what is there with the source, of
/// `size` bytes: the size first, then, for a file of the same size, **whether it is the source
/// itself** (the identity the file system gives it, see [`file_id`]), and only then the hash. The
/// flag says whether the file had to be read to be hashed.
///
/// A path is not an identity: an output folder reached through an alias of an input folder (an
/// administrative share, a host alias, a hard link) holds the source itself, which has the hash
/// of the source and would be taken for an earlier copy, and a `move` would send the only copy to
/// the Recycle Bin. That is `outside_output_folder` (nothing may be written in an input folder).
fn slot(
    path: &Path,
    size: u64,
    source: &mut SourceHash<'_>,
    may_hash: bool,
) -> Result<(Slot, bool), &'static str> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((Slot::Free, false)),
        Err(error) => return Err(io_code(&error)),
    };
    if !metadata.file_type().is_file() || metadata.len() != size {
        return Ok((Slot::Taken, false));
    }
    if file_id::same_file(source.path, path).map_err(|error| io_code(&error))? {
        return Err("outside_output_folder");
    }
    // The caller's budget of full-file reads is spent: the image fails rather than read more.
    if !may_hash {
        return Err("copy_failed");
    }
    let theirs = content_hash::hash_file(path, &|| false)
        .map_err(|error| io_code(&error))?
        .expect("a hash that is never stopped is complete");
    let slot = if theirs == source.get()? {
        Slot::Same
    } else {
        Slot::Taken
    };
    Ok((slot, true))
}

/// The slot of the target of `prepared` and the folder it is in (`None` while it does not exist).
fn locate(
    prepared: &Prepared,
    destination: &Destination,
    source: &mut SourceHash<'_>,
) -> Result<(Slot, Option<PathBuf>), &'static str> {
    match destination.inspect(&prepared.rendered.dirs)? {
        Folder::Missing => Ok((Slot::Free, None)),
        Folder::Exists(dir) => {
            let (slot, _) = slot(
                &dir.join(&prepared.rendered.name),
                prepared.file.metadata.len(),
                source,
                true,
            )?;
            Ok((slot, Some(dir)))
        }
    }
}

/// What the first step reads under the gate.
struct Rows {
    records: HashMap<i64, ImageRecord>,
    /// The content hashes of the images that have one (the plan only).
    hashes: HashMap<i64, String>,
    /// The token a reset cancels.
    cancel: CancelToken,
}

fn read_rows(
    job: &LibraryJob,
    cache: &Path,
    ids: &[i64],
    with_hashes: bool,
) -> Result<Rows, LibraryError> {
    let _access = job.read_access();
    let cancel = job.preview_cancel_token();
    let (records, hashes) = match IndexStore::open_read_only(cache)? {
        Some(index) => {
            let records = index.get_many(ids)?;
            let hashes = if with_hashes {
                index.content_hashes_of(ids)?
            } else {
                HashMap::new()
            };
            (records, hashes)
        }
        None => (Vec::new(), HashMap::new()),
    };
    let records = records
        .into_iter()
        .map(|record| (record.id, record))
        .collect();
    Ok(Rows {
        records,
        hashes,
        cancel,
    })
}

/// Says, for each image, where it would go and what is there (see the module doc). **Reads only**:
/// nothing is written, not even the output folder. `operation` does not change what is found
/// (both need the same source and the same target); it is part of the call so that a plan answers
/// the question that will be asked. The caller must not hold [`LibraryJob::read_access`].
///
/// `invalid_argument` for no id or more than [`MAX_TRANSFERRED_IMAGES`]; `transfer_cancelled`
/// when a session reset began meanwhile; the other failures are per image, in the answer.
pub fn plan(
    job: &LibraryJob,
    cache: &Path,
    config: &Config,
    ids: &[i64],
    _operation: Operation,
) -> Result<Vec<PlannedImage>, TransferError> {
    let distinct = check_ids(ids)?;
    let template = parse_template(config)?;

    // 1. Under the gate: what the index knows.
    let Rows {
        mut records,
        hashes,
        cancel,
    } = read_rows(job, cache, &distinct, true)?;

    // 2. No gate: the checks and the comparisons with what is in the destination.
    let inputs: Vec<PathBuf> = config
        .inputs
        .iter()
        .map(|input| paths::resolve(input))
        .collect();
    let destination = Destination::resolve(config, &inputs);
    // The targets handed out by this call, by lower-case path, with the hash of the image that
    // would be written there: a second image for the same target would find the first one.
    let mut planned: HashMap<String, Option<String>> = HashMap::new();
    let mut answer = Vec::with_capacity(distinct.len());
    for id in distinct {
        if cancel.is_cancelled() {
            return Err(TransferError::Cancelled);
        }
        let failed = |code: &'static str| PlannedImage {
            id,
            status: PlanStatus::Error,
            code: Some(code),
            target: None,
            date_fallback: false,
        };
        let Some(record) = records.remove(&id) else {
            answer.push(failed("image_not_found"));
            continue;
        };
        let prepared = match prepare(&record, &inputs, &template, &destination) {
            Ok(prepared) => prepared,
            Err(code) => {
                answer.push(failed(code));
                continue;
            }
        };
        let Ok(destination) = &destination else {
            unreachable!("`prepare` fails when the destination does")
        };
        let shown = destination.shown(&prepared.rendered.dirs, &prepared.rendered.name);
        // The index's hash only while the file is the one the index describes: same size **and**
        // same modification time (a same-size edit is not seen by the size alone).
        let known = hashes
            .get(&id)
            .filter(|_| {
                prepared.file.metadata.len() == record.data.size
                    && scan::mtime_ns(&prepared.file.metadata) == record.data.mtime_ns
            })
            .cloned();
        let mut source = SourceHash {
            path: &prepared.file.path,
            value: known.clone(),
        };
        let located = locate(&prepared, destination, &mut source);
        let mut status = match located {
            Ok((Slot::Free, _)) => PlanStatus::Ready,
            Ok((Slot::Same, _)) => PlanStatus::AlreadyThere,
            Ok((Slot::Taken, _)) => PlanStatus::Conflict,
            Err(code) => {
                answer.push(PlannedImage {
                    target: Some(shown.to_string_lossy().into_owned()),
                    date_fallback: prepared.rendered.date_fallback,
                    ..failed(code)
                });
                continue;
            }
        };
        let key = shown.to_string_lossy().to_lowercase();
        if status == PlanStatus::Ready {
            match planned.get(&key) {
                None => {
                    planned.insert(key, known);
                }
                // The first image would be written there by the time this one comes.
                Some(first) => {
                    let mine = source.get().ok().map(str::to_string);
                    status = if first.is_some() && *first == mine {
                        PlanStatus::AlreadyThere
                    } else {
                        PlanStatus::Conflict
                    };
                }
            }
        }
        answer.push(PlannedImage {
            id,
            status,
            code: None,
            target: Some(shown.to_string_lossy().into_owned()),
            date_fallback: prepared.rendered.date_fallback,
        });
    }
    Ok(answer)
}

/// What happened to one image that was not a failure.
enum Outcome {
    Placed { target: PathBuf, existing: bool },
    Skipped(&'static str),
}

/// What a transfer does to the file system, behind traits so that the tests use fakes: the
/// Recycle Bin that takes the sources of a `move` (never the real one in a test) and the copy.
#[derive(Clone, Copy)]
pub struct Effects<'a> {
    pub trash: &'a dyn Trash,
    pub copier: &'a dyn Copier,
}

/// What a call asks: which images, what to do with them, and what to do with the conflicts.
#[derive(Clone, Copy)]
pub struct Request<'a> {
    pub ids: &'a [i64],
    pub operation: Operation,
    pub conflict_choices: &'a HashMap<i64, ConflictChoice>,
}

/// Sends the images of `request` to the destination, as the module doc says. `folders` are the
/// session folders (only used to forget the images of a `move`). The caller must **not** hold
/// [`LibraryJob::read_access`]: the function takes it itself, never while a file is read or
/// written.
///
/// `invalid_argument` for no id or more than [`MAX_TRANSFERRED_IMAGES`]; the other failures are per
/// image, in the answer (see "Answer and failures" in the module doc).
pub fn transfer(
    job: &LibraryJob,
    folders: &Folders<'_>,
    config: &Config,
    request: Request<'_>,
    effects: Effects<'_>,
) -> Result<Transfer, TransferError> {
    let Request {
        ids,
        operation,
        conflict_choices,
    } = request;
    let distinct = check_ids(ids)?;
    let template = parse_template(config)?;

    // 1. Under the gate: what the index knows, and the token a reset cancels.
    let Rows {
        mut records,
        cancel,
        ..
    } = read_rows(job, folders.cache, &distinct, false)?;

    // 2. No gate: the checks, the copies and the moves.
    let inputs: Vec<PathBuf> = config
        .inputs
        .iter()
        .map(|input| paths::resolve(input))
        .collect();
    let destination = Destination::resolve(config, &inputs);
    let mut answer = Transfer::default();
    let mut moved: Vec<PurgedRow> = Vec::new();
    for (position, &id) in distinct.iter().enumerate() {
        // Between two files, never in the middle of one.
        if cancel.is_cancelled() {
            if answer.transferred.is_empty() {
                return Err(TransferError::Cancelled);
            }
            answer
                .skipped
                .extend(distinct[position..].iter().map(|&id| Skipped {
                    id,
                    reason: "cancelled",
                }));
            break;
        }
        let Some(record) = records.remove(&id) else {
            answer.failed.push(TransferFailure {
                id,
                code: "image_not_found",
            });
            continue;
        };
        let prepared = match prepare(&record, &inputs, &template, &destination) {
            Ok(prepared) => prepared,
            Err(code) => {
                answer.failed.push(TransferFailure { id, code });
                continue;
            }
        };
        let Ok(destination) = &destination else {
            unreachable!("`prepare` fails when the destination does")
        };
        let outcome = place(
            &prepared,
            destination,
            conflict_choices.get(&id).copied(),
            effects.copier,
        );
        match outcome {
            Err(code) => answer.failed.push(TransferFailure { id, code }),
            Ok(Outcome::Skipped(reason)) => answer.skipped.push(Skipped { id, reason }),
            Ok(Outcome::Placed { target, existing }) => {
                let mut source_error = None;
                if operation == Operation::Move {
                    match take_source(&prepared, effects.trash) {
                        Ok(()) => moved.push(deletion::purged_row(record)),
                        Err(code) => source_error = Some(code),
                    }
                }
                answer.transferred.push(Transferred {
                    id,
                    target: target.to_string_lossy().into_owned(),
                    existing,
                    source_error,
                });
            }
        }
    }

    // 3. Under the gate again (a move only): forget the images whose file is in the Recycle Bin.
    // A reset that began meanwhile only means the index is not written: the files are where they
    // are, and the answer says so.
    if !moved.is_empty() {
        let _ = deletion::forget_moved(job, folders, &cancel, &moved);
    }
    Ok(answer)
}

/// Writes the file of `prepared` at its target, or finds it there already, or leaves it alone:
/// the steps of the module doc. `Err` is the code of the image and nothing is left behind.
fn place(
    prepared: &Prepared,
    destination: &Destination,
    choice: Option<ConflictChoice>,
    copier: &dyn Copier,
) -> Result<Outcome, &'static str> {
    let Rendered { dirs, name, .. } = &prepared.rendered;
    let size = prepared.file.metadata.len();
    // The file is read again: the index may be out of date, and a `move` deletes the source.
    let mut source = SourceHash {
        path: &prepared.file.path,
        value: None,
    };
    let (slot, _) = locate(prepared, destination, &mut source)?;
    let existing = |target: PathBuf| {
        Ok(Outcome::Placed {
            target,
            existing: true,
        })
    };
    let names: Box<dyn Iterator<Item = String>> = match slot {
        Slot::Same => return existing(destination.shown(dirs, name)),
        // With "keep both" chosen, a name taken since it was looked at is not a reason to give up.
        Slot::Free if choice == Some(ConflictChoice::KeepBoth) => {
            Box::new(std::iter::once(name.clone()).chain(target::alternatives(name)))
        }
        Slot::Free => Box::new(std::iter::once(name.clone())),
        Slot::Taken => match choice {
            Some(ConflictChoice::KeepBoth) => {
                // The first free name, or an earlier copy of the very same file.
                let dir = match destination.inspect(dirs)? {
                    Folder::Exists(dir) => dir,
                    // Cannot happen (a folder that is missing holds no conflict); look again.
                    Folder::Missing => return Err("copy_failed"),
                };
                let mut found = None;
                let mut hashed = 0;
                for (n, candidate) in target::alternatives(name).enumerate() {
                    let (slot, read) = self::slot(
                        &dir.join(&candidate),
                        size,
                        &mut source,
                        hashed < MAX_HASHED_ALTERNATIVES,
                    )?;
                    match slot {
                        Slot::Free => {
                            found = Some(n);
                            break;
                        }
                        Slot::Same => return existing(destination.shown(dirs, &candidate)),
                        Slot::Taken => {}
                    }
                    // Bounded (`may_hash`): a hostile destination full of files of this size
                    // must not cost thousands of full-file reads for one image.
                    hashed += usize::from(read);
                }
                let Some(n) = found else {
                    return Err("copy_failed");
                };
                Box::new(target::alternatives(name).skip(n))
            }
            Some(ConflictChoice::Skip) => return Ok(Outcome::Skipped("skip")),
            None => return Ok(Outcome::Skipped("conflict")),
        },
    };

    let dir = destination.ensure_dir(dirs)?;
    let staged = stage(copier, &prepared.file.path, &dir, &prepared.snapshot)?;
    // A source that changed while it was read (or since it was hashed) is not what was asked for.
    if let Some(known) = &source.value
        && *known != staged.copied.hash
    {
        return Err("copy_verification_failed");
    }
    // Nor is one that is not the file that was checked any more when the copy is published: the
    // copy would verify against the bytes it was read from, and be reported as a success. (The
    // staged file is removed by its guard.)
    match fs::symlink_metadata(&prepared.file.path) {
        Ok(now) if prepared.snapshot.matches(&now) => {}
        Ok(_) => return Err("copy_verification_failed"),
        Err(error) => return Err(io_code(&error)),
    }
    // The name of the file as published is told by `publish`; it is shown like the target.
    match copy::publish(staged, &dir, names)? {
        Published::Done(path) => {
            let written = path
                .file_name()
                .map(|file| file.to_string_lossy().into_owned())
                .unwrap_or_else(|| name.clone());
            Ok(Outcome::Placed {
                target: destination.shown(dirs, &written),
                existing: false,
            })
        }
        // Taken while the copy was written (or every alternative is): nothing was written.
        Published::Taken => match choice {
            Some(ConflictChoice::KeepBoth) => Err("copy_failed"),
            Some(ConflictChoice::Skip) => Ok(Outcome::Skipped("skip")),
            None => Ok(Outcome::Skipped("conflict")),
        },
    }
}

/// `move`: the source goes to the Recycle Bin, once its copy is at the destination and only if it
/// is still the file that was copied. `Err` is the code reported as `sourceError`.
fn take_source(prepared: &Prepared, trash: &dyn Trash) -> Result<(), &'static str> {
    let path = &prepared.file.path;
    let now = fs::symlink_metadata(path).map_err(|error| io_code(&error))?;
    if !prepared.snapshot.matches(&now) {
        return Err("copy_verification_failed");
    }
    trash.move_to_trash(path).map_err(|error| error.code())
}

#[cfg(test)]
mod tests;
