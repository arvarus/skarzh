//! The Tauri layer of the library: commands, events, and the places where the library meets the
//! session (creating and resetting one).
//!
//! The work is done by plain functions that take the managed states as parameters, so that they
//! are tested without a Tauri runtime; the `#[tauri::command]` functions only fetch the states
//! and move blocking work off the main thread.
//!
//! Events (`app.emit`, payloads in camelCase):
//!
//! - [`PROGRESS_EVENT`] `scan://progress`: [`Progress`](crate::library::Progress), throttled;
//! - [`FINISHED_EVENT`] `scan://finished`: [`Summary`](crate::library::Summary), also for a
//!   cancelled job (`cancelled: true`);
//! - [`FAILED_EVENT`] `scan://failed`: [`JobFailure`](crate::library::job::JobFailure) `{ code, message }`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde::ser::Serializer;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::SessionState;
use crate::library::cluster::{self, ClusterError, ClusterMembers};
use crate::library::deletion::{self, Deleted, DeletionError};
use crate::library::index::{ClusterInfo, ExtensionCount, ImageFilter, Stats};
use crate::library::job::{
    EventSink, JobError, LibraryJob, RESET_TIMEOUT, ScanEvent, ScanRequest, ScanStatus,
};
use crate::library::preview::{self, PreviewError};
use crate::library::query::{self, IdenticalImage, ImageRef, ImageView, QueryError, Sort};
use crate::library::recycle_bin::{RecycleBin, Trash};
use crate::library::removal::{self, RemovalError, Removed, Restored};
use crate::library::similarity;
use crate::library::transfer::{
    self, ConflictChoice, Effects, FileCopier, Operation, PlannedImage, Request, Transfer,
    TransferError,
};
use crate::library::{LibraryError, Options};
use crate::session::{ErrorContext, Session, SessionConfig, SessionError, serialize_error};

pub const PROGRESS_EVENT: &str = "scan://progress";
pub const FINISHED_EVENT: &str = "scan://finished";
pub const FAILED_EVENT: &str = "scan://failed";

/// What a library or session command can fail with. Serialises to `{ "code", "message" }` like
/// the other errors, plus the `context` of a wrapped session error that has one; the code is the
/// one of the wrapped error.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CommandError {
    #[error(transparent)]
    Session(#[from] SessionError),
    #[error(transparent)]
    Job(#[from] JobError),
    #[error(transparent)]
    Library(#[from] LibraryError),
    #[error(transparent)]
    Query(#[from] QueryError),
    #[error(transparent)]
    Preview(#[from] PreviewError),
    #[error(transparent)]
    Cluster(#[from] ClusterError),
    #[error(transparent)]
    Removal(#[from] RemovalError),
    #[error(transparent)]
    Deletion(#[from] DeletionError),
    #[error(transparent)]
    Transfer(#[from] TransferError),
    /// Something that should not happen (a blocking task that did not complete...).
    #[error("internal error: {0}")]
    Internal(String),
}

impl CommandError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Session(error) => error.code(),
            Self::Job(error) => error.code(),
            Self::Library(error) => error.code(),
            Self::Query(error) => error.code(),
            Self::Preview(error) => error.code(),
            Self::Cluster(error) => error.code(),
            Self::Removal(error) => error.code(),
            Self::Deletion(error) => error.code(),
            Self::Transfer(error) => error.code(),
            Self::Internal(_) => "internal_error",
        }
    }
}

impl Serialize for CommandError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let context = match self {
            Self::Session(error) => error.context(),
            _ => ErrorContext::new(),
        };
        serialize_error(
            serializer,
            "CommandError",
            self.code(),
            &self.to_string(),
            &context,
        )
    }
}

/// The folders the queries read, taken from the session.
#[derive(Debug, Clone)]
pub struct Dirs {
    pub cache: PathBuf,
    pub thumbnails: PathBuf,
    pub previews: PathBuf,
}

impl Dirs {
    fn of(session: &SessionState) -> Self {
        let store = session.lock();
        let paths = store.paths();
        Self {
            cache: paths.cache_dir(),
            thumbnails: paths.thumbnails_dir(),
            previews: paths.previews_dir(),
        }
    }
}

// --- Plain functions ------------------------------------------------------------------------

/// Starts a scan of the current session: its input folders, its cache and thumbnails folders
/// (the front end gives none of them). Fails with `no_session` (or the reading error of an
/// unreadable session) and `scan_already_running`.
///
/// The session lock is held until the job is registered, so that a reset cannot delete the
/// session between reading it and starting the job.
pub fn start_scan(
    session: &SessionState,
    job: &LibraryJob,
    sink: EventSink,
) -> Result<(), CommandError> {
    let store = session.lock();
    let current = store.get()?;
    let paths = store.paths();
    job.start(
        ScanRequest {
            inputs: current.config.input_folders,
            cache_dir: paths.cache_dir(),
            thumbnails_dir: paths.thumbnails_dir(),
            options: Options::default(),
        },
        sink,
    )?;
    Ok(())
}

/// Creates the session; a new session starts with an idle job.
pub fn create_session(
    session: &SessionState,
    job: &LibraryJob,
    config: SessionConfig,
) -> Result<Session, SessionError> {
    let created = session.lock().create(config)?;
    job.mark_idle();
    Ok(created)
}

/// Deletes the session data: first cancels the running job and waits for it (up to `timeout`;
/// on a timeout nothing is deleted and `scan_cancel_timeout` is returned), makes sure no query
/// has the index open, then deletes the session directory. The job status goes back to `idle`.
pub fn reset_session(
    session: &SessionState,
    job: &LibraryJob,
    timeout: Duration,
) -> Result<(), CommandError> {
    let guard = job.begin_reset(timeout)?;
    let result = session.lock().reset();
    drop(guard);
    Ok(result?)
}

/// The counts of the images that pass `filter` and the size of the whole library (see [`Stats`]);
/// `invalid_argument` for a filter that is not valid.
pub fn stats_in(
    job: &LibraryJob,
    dirs: &Dirs,
    filter: Option<&ImageFilter>,
) -> Result<Stats, CommandError> {
    let filter = query::parse_filter(filter)?;
    let _access = job.read_access();
    Ok(query::stats(&dirs.cache, &filter)?)
}

/// The extensions of the visible images with their number of images (see [`query::extensions`]),
/// by extension: what the front end offers as checkboxes of the filter. Holds the read side of the
/// gate for the whole read, like [`stats_in`]; always the whole library.
pub fn extensions_in(job: &LibraryJob, dirs: &Dirs) -> Result<Vec<ExtensionCount>, CommandError> {
    let _access = job.read_access();
    Ok(query::extensions(&dirs.cache)?)
}

/// A page of images. `similarity_distance` (0 to 64, default 5, `invalid_argument` otherwise) is
/// only read for [`Sort::Similarity`], which takes the gate itself (see
/// [`similarity::list_page`]); the other sorts hold it for the whole read. `filter` keeps only the
/// images that pass it (`invalid_argument` when it is not valid): `offset` and `limit` are
/// positions of the filtered order, for every sort (the similarity order is still made for the
/// whole library, and cut, so its page can be shorter than `limit` while a scan runs).
pub fn list_in(
    job: &LibraryJob,
    dirs: &Dirs,
    sort: Sort,
    offset: u64,
    limit: u64,
    similarity_distance: Option<i64>,
    filter: Option<&ImageFilter>,
) -> Result<Vec<ImageView>, CommandError> {
    let filter = query::parse_filter(filter)?;
    let Some(key) = sort.sql_key() else {
        let distance = query::parse_distance("similarityDistance", similarity_distance)?;
        return Ok(similarity::list_page(
            job,
            &dirs.cache,
            &dirs.thumbnails,
            distance,
            &filter,
            offset,
            limit,
        )?);
    };
    let _access = job.read_access();
    Ok(query::list(
        &dirs.cache,
        &dirs.thumbnails,
        key,
        &filter,
        offset,
        limit,
    )?)
}

pub fn get_in(job: &LibraryJob, dirs: &Dirs, id: i64) -> Result<Option<ImageView>, CommandError> {
    let _access = job.read_access();
    Ok(query::get(&dirs.cache, &dirs.thumbnails, id)?)
}

/// The position of an image in the order of [`list_in`] (the `offset` at which a page serves
/// it), `None` when it is not in the library (or, for the `similarity` sort, when the library
/// changed under the request: ask `library_get` before concluding it is gone). The front end uses
/// it to find a selected image again when its page is not loaded.
///
/// With a `filter` the position is in the filtered order, and `None` also means that the image does
/// not pass it (`invalid_argument` when it is not valid).
///
/// The `path`, `dateTaken` and `cluster` sorts hold the read side of the gate for the whole read,
/// `similarity` takes it itself (see [`similarity::position`]).
pub fn position_in(
    job: &LibraryJob,
    dirs: &Dirs,
    id: i64,
    sort: Sort,
    similarity_distance: Option<i64>,
    filter: Option<&ImageFilter>,
) -> Result<Option<u64>, CommandError> {
    let filter = query::parse_filter(filter)?;
    let Some(key) = sort.sql_key() else {
        let distance = query::parse_distance("similarityDistance", similarity_distance)?;
        return Ok(similarity::position(
            job,
            &dirs.cache,
            distance,
            &filter,
            id,
        )?);
    };
    let _access = job.read_access();
    Ok(query::position(&dirs.cache, key, &filter, id)?)
}

/// The other visible images whose file is byte for byte the same as the image `id` (same SHA-256 of
/// the content, see [`query::identical`]): `{ id, path }`, by path then id, at most
/// [`query::MAX_IDENTICAL`]. Empty (not an error) for an image that is unknown, removed from the
/// session, or has no content hash yet, and without an index. Holds the read side of the gate for
/// the whole read, like [`get_in`]; the hash itself is computed by the scan, never here.
pub fn identical_in(
    job: &LibraryJob,
    dirs: &Dirs,
    id: i64,
) -> Result<Vec<IdenticalImage>, CommandError> {
    let _access = job.read_access();
    Ok(query::identical(&dirs.cache, id)?)
}

/// The ids and sizes of a range of the order of [`list_in`]: `limit` (at most
/// [`query::MAX_IDS_PAGE`], a bigger value is lowered to it) images after the first `offset`, same
/// `sort` and `similarity_distance` rules (`invalid_argument` for a distance out of 0 to 64, only
/// read for [`Sort::Similarity`]). The front end selects a range of images, or all of them, that
/// way, without loading their records. Empty past the end of the order; a `similarity` answer can
/// be shorter than `limit` while a scan runs, like a page.
///
/// The same `filter` as [`list_in`] cuts the order, so the ranges are positions of the filtered
/// order (and agree with [`list_in`] and [`position_in`]).
///
/// Gate rules of [`list_in`]: `path`, `dateTaken` and `cluster` hold the read side for the whole
/// read, `similarity` takes it itself (see [`similarity::list_ids`]).
pub fn ids_in(
    job: &LibraryJob,
    dirs: &Dirs,
    sort: Sort,
    offset: u64,
    limit: u64,
    similarity_distance: Option<i64>,
    filter: Option<&ImageFilter>,
) -> Result<Vec<ImageRef>, CommandError> {
    let filter = query::parse_filter(filter)?;
    let Some(key) = sort.sql_key() else {
        let distance = query::parse_distance("similarityDistance", similarity_distance)?;
        return Ok(similarity::list_ids(
            job,
            &dirs.cache,
            distance,
            &filter,
            offset,
            limit,
        )?);
    };
    let _access = job.read_access();
    Ok(query::ids(&dirs.cache, key, &filter, offset, limit)?)
}

/// The preview of an image (see [`preview`]): the absolute path of a JPEG of at most 1600 px under
/// the session `previews/` folder, made now unless it already exists. It takes the read side of
/// the query gate itself, only for the index lookup and for the write (**not** while the original
/// is read and decoded, which may hang on a slow disk: a reset never waits for that), so the caller
/// must not hold it. It uses the memory limiter and the cancel token of the job: a reset cancels a
/// preview in progress, and a preview that ends after a reset writes nothing.
pub fn preview_in(job: &LibraryJob, dirs: &Dirs, id: i64) -> Result<String, CommandError> {
    preview_in_using(job, dirs, id, &|| {})
}

/// [`preview_in`] with the hook of [`preview::for_image_using`] (tests simulate a slow read).
fn preview_in_using(
    job: &LibraryJob,
    dirs: &Dirs,
    id: i64,
    before_read: &dyn Fn(),
) -> Result<String, CommandError> {
    Ok(preview::for_image_using(
        job,
        &dirs.cache,
        &dirs.previews,
        id,
        before_read,
    )?)
}

/// Makes one new cluster of the images with these ids (see [`cluster::create`]): the images move
/// out of the cluster they were in, a cluster left empty disappears. Returns the cluster. Holds the
/// read side of the query gate while the index is open, like a query (a reset waits for it, never
/// the other way round), and waits at most a few seconds for a scan batch that is being written.
pub fn cluster_create_in(
    job: &LibraryJob,
    dirs: &Dirs,
    ids: &[i64],
) -> Result<ClusterInfo, CommandError> {
    let _access = job.read_access();
    Ok(cluster::create(&dirs.cache, ids)?)
}

/// Gives a cluster a name (trimmed, at most 80 characters, `invalid_argument` otherwise), or back
/// its automatic one when `name` is absent or empty. Same gate rules as [`cluster_create_in`].
pub fn cluster_rename_in(
    job: &LibraryJob,
    dirs: &Dirs,
    id: i64,
    name: Option<&str>,
) -> Result<ClusterInfo, CommandError> {
    let _access = job.read_access();
    Ok(cluster::rename(&dirs.cache, id, name)?)
}

/// Dissolves a cluster: the images stay, the grouping goes. Same gate rules as
/// [`cluster_create_in`].
pub fn cluster_dissolve_in(job: &LibraryJob, dirs: &Dirs, id: i64) -> Result<(), CommandError> {
    let _access = job.read_access();
    Ok(cluster::dissolve(&dirs.cache, id)?)
}

/// A cluster and the ids and sizes of its images, by path: one read, so a consistent answer. Holds
/// the read side of the gate for the whole read, like [`list_in`].
pub fn cluster_members_in(
    job: &LibraryJob,
    dirs: &Dirs,
    id: i64,
) -> Result<ClusterMembers, CommandError> {
    let _access = job.read_access();
    Ok(cluster::members(&dirs.cache, id)?)
}

/// Removes images from the session (see [`removal::remove`]): they disappear from every list,
/// count, order, cluster and duplicate group until a session reset, whatever a later scan finds;
/// their files are never touched. Returns what [`restore_in`] needs to undo it. Holds the read side
/// of the query gate while the index is open, like the cluster commands (a reset waits for it,
/// never the other way round), and bumps the similarity cache afterwards: its orders hold ids of
/// the images that just went.
pub fn remove_in(job: &LibraryJob, dirs: &Dirs, ids: &[i64]) -> Result<Removed, CommandError> {
    let _access = job.read_access();
    let result = removal::remove(&dirs.cache, ids);
    // Bumped under the gate, after the commit: a reader that takes the new generation reads the
    // index after the change (see `SimilarityCache`). Not for a call that changed nothing.
    if result
        .as_ref()
        .map_or_else(RemovalError::may_have_changed_rows, |_| true)
    {
        job.similarity().bump();
    }
    Ok(result?)
}

/// Undoes the last removal (see [`removal::restore`]): its images are back, in their clusters.
/// `restored` is 0 for a removal that is not the last one any more. Same gate and cache rules as
/// [`remove_in`].
pub fn restore_in(
    job: &LibraryJob,
    dirs: &Dirs,
    removal_id: i64,
) -> Result<Restored, CommandError> {
    let _access = job.read_access();
    let result = removal::restore(&dirs.cache, removal_id);
    if result
        .as_ref()
        .map_or_else(RemovalError::may_have_changed_rows, |_| true)
    {
        job.similarity().bump();
    }
    Ok(result?)
}

/// Moves the files of images to the Windows Recycle Bin and forgets the images (see
/// [`deletion::delete`]): **the one command that removes a file of the user**, never a permanent
/// delete. `inputs` are the input folders of the current session; the paths come from the index
/// only. It holds the read side of the query gate **only** around the index (never while a file
/// moves, which may hang on a slow disk or share: a reset never waits for it), so the caller must
/// not hold it. A reset that begins meanwhile stops it between two files and makes it write
/// nothing. Bumps the similarity cache after the commit.
pub fn delete_in(
    job: &LibraryJob,
    dirs: &Dirs,
    inputs: &[PathBuf],
    ids: &[i64],
    trash: &dyn Trash,
) -> Result<Deleted, CommandError> {
    let folders = deletion::Folders {
        cache: &dirs.cache,
        thumbnails: &dirs.thumbnails,
        previews: &dirs.previews,
    };
    Ok(deletion::delete(job, &folders, inputs, ids, trash)?)
}

/// Says, for each image, where it would go in the destination folder and what is there (see
/// [`transfer::plan`]): `ready`, `alreadyThere`, `conflict` or `error` with a code. **Writes
/// nothing**, not even the output folder. `config` is the session's (input folders, output folder,
/// path template). Takes the read side of the query gate only around the index, never while a file
/// is read or hashed, so the caller must not hold it.
pub fn transfer_plan_in(
    job: &LibraryJob,
    dirs: &Dirs,
    config: &transfer::Config,
    ids: &[i64],
    operation: Operation,
) -> Result<Vec<PlannedImage>, CommandError> {
    Ok(transfer::plan(job, &dirs.cache, config, ids, operation)?)
}

/// Copies, or moves, the files of images to the destination folder of the session (see
/// [`transfer::transfer`]): **the one command that writes in the output folder**; it never
/// overwrites or deletes anything there, and a `move` sends the source to the Recycle Bin through
/// [`deletion`], never for good. The gate is held only around the index (never while a file is read
/// or written, which may hang on a slow disk or card: a reset never waits for it), so the caller must
/// not hold it. A reset that begins meanwhile stops it between two files and makes it write nothing
/// in the session. Bumps the similarity cache after the commit of a `move`.
pub fn transfer_in(
    job: &LibraryJob,
    dirs: &Dirs,
    config: &transfer::Config,
    request: Request<'_>,
    effects: Effects<'_>,
) -> Result<Transfer, CommandError> {
    let folders = deletion::Folders {
        cache: &dirs.cache,
        thumbnails: &dirs.thumbnails,
        previews: &dirs.previews,
    };
    Ok(transfer::transfer(job, &folders, config, request, effects)?)
}

/// What a transfer needs of the current session: the input folders, the output folder and the path
/// template. A command reads them from the session just before the call.
fn transfer_config(session: &SessionState) -> Result<transfer::Config, CommandError> {
    let config = session.lock().get()?.config;
    Ok(transfer::Config {
        inputs: config.input_folders,
        output_folder: config.output_folder,
        path_template: config.path_template,
    })
}

pub fn duplicates_in(
    job: &LibraryJob,
    dirs: &Dirs,
    max_distance: Option<i64>,
) -> Result<Vec<Vec<i64>>, CommandError> {
    let _access = job.read_access();
    Ok(query::duplicate_groups(&dirs.cache, max_distance)?)
}

// --- Tauri layer ----------------------------------------------------------------------------

/// Forwards the events of a job to the front end.
fn emitter(app: AppHandle) -> EventSink {
    Arc::new(move |event| {
        // A failed emit (window closed...) is of no use to the job.
        let _ = match event {
            ScanEvent::Progress(progress) => app.emit(PROGRESS_EVENT, progress),
            ScanEvent::Finished(summary) => app.emit(FINISHED_EVENT, summary),
            ScanEvent::Failed(failure) => app.emit(FAILED_EVENT, failure),
        };
    })
}

/// Runs blocking work (SQLite, deletion, waiting for the job) on the blocking thread pool, so
/// that neither the main thread nor an async worker waits for it.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, CommandError> + Send + 'static,
) -> Result<T, CommandError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| CommandError::Internal(error.to_string()))?
}

/// Starts the scan job and returns at once: follow it with the `scan://*` events or
/// `scan_status`.
#[tauri::command]
pub fn scan_start(
    app: AppHandle,
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
) -> Result<(), CommandError> {
    start_scan(&session, &job, emitter(app))
}

/// Asks the running scan to stop (it ends with `scan://finished`, `cancelled: true`). Does
/// nothing when no scan runs.
#[tauri::command]
pub fn scan_cancel(job: State<'_, LibraryJob>) {
    job.cancel();
}

/// The status of the scan job: `idle`, `running` (with the latest progress), `finished`, `failed`
/// or `cancelled`.
#[tauri::command]
pub fn scan_status(job: State<'_, LibraryJob>) -> ScanStatus {
    job.status()
}

/// Number of images in the index: `{ total, failed, hashed, libraryTotal }` (all zero before the
/// first scan). `total`, `failed` and `hashed` are the ones of the images that pass `filter` (all of
/// them without one), `libraryTotal` the size of the whole library ("N of M"). `invalid_argument`
/// for a filter that is not valid.
#[tauri::command]
pub async fn library_stats(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    filter: Option<ImageFilter>,
) -> Result<Stats, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || stats_in(&job, &dirs, filter.as_ref())).await
}

/// The extensions of the images of the library with their number of images:
/// `[{ extension, count }]`, lower case without the dot, by extension; what the front end lists as
/// checkboxes of the filter. The whole library, removed images excluded.
#[tauri::command]
pub async fn library_extensions(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
) -> Result<Vec<ExtensionCount>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || extensions_in(&job, &dirs)).await
}

/// A page of images, `sort` being `path` (default), `dateTaken`, `similarity` or `cluster`; at most 1000 per
/// call. `similarityDistance` (0 to 64, default 5) is the Hamming distance under which two images
/// count as similar, only used by the `similarity` sort (near-duplicates grouped first, see
/// [`similarity`]); a page of that sort can be shorter than `limit` while a scan runs. `filter`
/// (see [`ImageFilter`]) keeps only the images that pass it, whatever the sort: `offset` and
/// `limit` are positions of the filtered order.
#[tauri::command]
pub async fn library_list(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    sort: Option<Sort>,
    offset: Option<u64>,
    limit: Option<u64>,
    similarity_distance: Option<i64>,
    filter: Option<ImageFilter>,
) -> Result<Vec<ImageView>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || {
        list_in(
            &job,
            &dirs,
            sort.unwrap_or(Sort::Path),
            offset.unwrap_or(0),
            limit.unwrap_or(query::MAX_PAGE_SIZE),
            similarity_distance,
            filter.as_ref(),
        )
    })
    .await
}

/// One image by id, or `null` when there is none.
#[tauri::command]
pub async fn library_get(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
) -> Result<Option<ImageView>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || get_in(&job, &dirs, id)).await
}

/// Where an image is in the order of `library_list` (same `sort`, `similarityDistance` and
/// `filter`), as the `offset` that returns it, or `null` when it is not in the library or does not
/// pass the filter. Lets the front end keep a selected image when the order changes under it.
#[tauri::command]
pub async fn library_position(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
    sort: Option<Sort>,
    similarity_distance: Option<i64>,
    filter: Option<ImageFilter>,
) -> Result<Option<u64>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || {
        position_in(
            &job,
            &dirs,
            id,
            sort.unwrap_or(Sort::Path),
            similarity_distance,
            filter.as_ref(),
        )
    })
    .await
}

/// The ids and sizes (`[{ id, size }]`) of `limit` images (at most 50 000) after the first `offset`
/// in the order of `library_list` (same `sort`, `similarityDistance` and `filter`): what the front
/// end needs to select a range of images, or all of them, without loading their records.
#[tauri::command]
pub async fn library_ids(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    sort: Option<Sort>,
    offset: Option<u64>,
    limit: Option<u64>,
    similarity_distance: Option<i64>,
    filter: Option<ImageFilter>,
) -> Result<Vec<ImageRef>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || {
        ids_in(
            &job,
            &dirs,
            sort.unwrap_or(Sort::Path),
            offset.unwrap_or(0),
            limit.unwrap_or(query::MAX_IDS_PAGE),
            similarity_distance,
            filter.as_ref(),
        )
    })
    .await
}

/// The other images of the library whose file is byte for byte the same as the image `id`:
/// `[{ id, path }]` by path then id, at most 100, `[]` when there is none (also for an unknown or
/// removed image, or one the scan has not hashed yet). Read only.
#[tauri::command]
pub async fn library_identical(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
) -> Result<Vec<IdenticalImage>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || identical_in(&job, &dirs, id)).await
}

/// The larger preview (1600 px at most, orientation applied) of an image, made on demand and
/// kept until the session is reset: resolves with the absolute path of the JPEG, which the front
/// end shows through the asset protocol. Fails with `image_not_found` and the decoding errors of
/// an image (`io`, `unsupported_format`, `too_large`, `decode`), or `preview_cancelled` when a
/// reset interrupted it.
#[tauri::command]
pub async fn library_preview(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
) -> Result<String, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || preview_in(&job, &dirs, id)).await
}

/// Makes one new cluster of the images with these ids (at most 100 000; unknown ids are skipped,
/// `image_not_found` when none is known, `invalid_argument` for none or too many): they move out
/// of their former cluster, which disappears when it is left empty. Resolves with the cluster
/// `{ id, name, size }` (`name` is `null` while it has none; the id is also its number).
#[tauri::command]
pub async fn cluster_create(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    ids: Vec<i64>,
) -> Result<ClusterInfo, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || cluster_create_in(&job, &dirs, &ids)).await
}

/// Renames a cluster: the name is trimmed and has 1 to 80 characters (`invalid_argument` over 80
/// or with a control character); `null` or an empty text gives it back its automatic name. Fails
/// with `cluster_not_found`. Resolves with the cluster.
#[tauri::command]
pub async fn cluster_rename(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
    name: Option<String>,
) -> Result<ClusterInfo, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || cluster_rename_in(&job, &dirs, id, name.as_deref())).await
}

/// Dissolves a cluster (its images stay in the library). Fails with `cluster_not_found`.
#[tauri::command]
pub async fn cluster_dissolve(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
) -> Result<(), CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || cluster_dissolve_in(&job, &dirs, id)).await
}

/// A cluster and its images: `{ cluster: { id, name, size }, images: [{ id, size }] }`, the images
/// by path, read in one snapshot (`images.length == cluster.size`): what the front end selects to
/// "select the cluster". Fails with `cluster_not_found`.
#[tauri::command]
pub async fn cluster_members(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    id: i64,
) -> Result<ClusterMembers, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || cluster_members_in(&job, &dirs, id)).await
}

/// Removes images from the session until it is reset (at most 100 000 ids; unknown or already
/// removed ids are skipped, `image_not_found` when none is left, `invalid_argument` for none or too
/// many): they are in no list, count, order, cluster or duplicate group any more, and a scan does
/// not bring them back. The files are never touched. Resolves with `{ removalId, removed }`:
/// `removalId` undoes this removal with `library_restore` while it is the last one.
#[tauri::command]
pub async fn library_remove(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    ids: Vec<i64>,
) -> Result<Removed, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || remove_in(&job, &dirs, &ids)).await
}

/// Undoes the last removal: its images are back, in the clusters they were in. Resolves with
/// `{ restored }`, the number of images visible again (0 when `removalId` is not the last removal
/// any more, which is not an error). `invalid_argument` for a number that is not positive.
#[tauri::command]
pub async fn library_restore(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    removal_id: i64,
) -> Result<Restored, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || restore_in(&job, &dirs, removal_id)).await
}

/// Moves the files of images to the Windows Recycle Bin (never a permanent delete: the user
/// restores them from Explorer) and removes the images from the library, their clusters, their
/// thumbnails and previews. At most 10 000 ids (`invalid_argument` for none or more; repeated ids
/// count once). Resolves with `{ deleted: [id], failed: [{ id, code }] }`: a failure of one file
/// (`image_not_found`, `file_not_found`, `outside_input_folders`, `not_a_regular_file`,
/// `permission_denied`, `file_in_use`, `recycle_bin_unavailable`, `trash_failed`) leaves that image
/// untouched in the library and does not stop the others. Fails as a whole with
/// `invalid_argument`, `no_session`, the index codes, or `delete_cancelled` when a session reset
/// began meanwhile (the files already moved are in the Recycle Bin).
#[tauri::command]
pub async fn library_delete(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    ids: Vec<i64>,
) -> Result<Deleted, CommandError> {
    let dirs = Dirs::of(&session);
    let inputs = session.lock().get()?.config.input_folders;
    let job = job.inner().clone();
    blocking(move || delete_in(&job, &dirs, &inputs, &ids, &RecycleBin)).await
}

/// The plan of sending images to the destination folder: for each image (in the order of the ids,
/// repeated ids count once; at most 1000, `invalid_argument` for none or more) its target path,
/// built by the session's path template under the output folder, and a status: `ready`,
/// `alreadyThere` (the very same file, same SHA-256, is already there), `conflict` (another file
/// sits there) or `error` with a `code` (`image_not_found`, `file_not_found`,
/// `outside_input_folders`, `not_a_regular_file`, `outside_output_folder`, ...). `dateFallback`
/// is true when the date of the path is the modification date of the file (no date taken).
/// `operation` is `copy` or `move`. Read only: nothing is written, not even the output folder.
#[tauri::command]
pub async fn library_transfer_plan(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    ids: Vec<i64>,
    operation: Operation,
) -> Result<Vec<PlannedImage>, CommandError> {
    let dirs = Dirs::of(&session);
    let config = transfer_config(&session)?;
    let job = job.inner().clone();
    blocking(move || transfer_plan_in(&job, &dirs, &config, &ids, operation)).await
}

/// Copies (`operation` `copy`) or moves (`move`: the file is copied and verified, then the source
/// goes to the Windows Recycle Bin and the image leaves the library) the images to the destination
/// folder, each at the path the plan gave it. **Never overwrites or deletes anything in the
/// destination.** `conflictChoices` maps an image id to `skip` or `keepBoth` (the copy is written
/// as `IMG_0042 (1).jpg`); a conflict without a choice is skipped. Resolves with
/// `{ transferred: [{ id, target, existing, sourceError }], skipped: [{ id, reason }], failed: [{ id,
/// code }] }`, each in the order of the ids; a copied file is never in `failed` (a `move` whose
/// source could not go to the bin says why in `sourceError` and the image stays in the library).
/// At most 1000 ids (`invalid_argument` for none or more). Fails as a whole only when nothing was
/// done: `invalid_argument`, `no_session`, the index codes, `transfer_cancelled`.
#[tauri::command]
pub async fn library_transfer(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    ids: Vec<i64>,
    operation: Operation,
    conflict_choices: Option<HashMap<i64, ConflictChoice>>,
) -> Result<Transfer, CommandError> {
    let dirs = Dirs::of(&session);
    let config = transfer_config(&session)?;
    let job = job.inner().clone();
    let choices = conflict_choices.unwrap_or_default();
    blocking(move || {
        transfer_in(
            &job,
            &dirs,
            &config,
            Request {
                ids: &ids,
                operation,
                conflict_choices: &choices,
            },
            Effects {
                trash: &RecycleBin,
                copier: &FileCopier,
            },
        )
    })
    .await
}

/// The groups of duplicate images (ids), for a Hamming distance of at most `maxDistance`
/// (0 to 64, default 5).
#[tauri::command]
pub async fn duplicate_groups(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    max_distance: Option<i64>,
) -> Result<Vec<Vec<i64>>, CommandError> {
    let dirs = Dirs::of(&session);
    let job = job.inner().clone();
    blocking(move || duplicates_in(&job, &dirs, max_distance)).await
}

/// Creates the session (refused when one exists); the scan job starts from `idle`.
#[tauri::command]
pub fn session_create(
    session: State<'_, SessionState>,
    job: State<'_, LibraryJob>,
    config: SessionConfig,
) -> Result<Session, SessionError> {
    create_session(&session, &job, config)
}

/// Deletes all the application data of the session. A running scan is cancelled and awaited
/// first (`scan_cancel_timeout` and nothing deleted when it does not stop within
/// [`RESET_TIMEOUT`]).
#[tauri::command]
pub async fn session_reset(app: AppHandle) -> Result<(), CommandError> {
    blocking(move || {
        let session = app.state::<SessionState>();
        let job = app.state::<LibraryJob>();
        reset_session(&session, &job, RESET_TIMEOUT)
    })
    .await
}

#[cfg(test)]
mod tests;
