//! The incremental scan: walks the inputs, processes the new and changed images in parallel and
//! brings the index and the thumbnails folder in line with the files.
//!
//! One run does, in order:
//!
//! 1. **Scanning**: [`scan::scan_inputs`] lists the supported files with their size and
//!    modification time.
//! 2. **Indexing**: a file whose row has the same path, size and modification time (and whose
//!    thumbnail file still exists) is *unchanged* and not decoded. The others are decoded one
//!    image at a time per worker of a bounded `rayon` pool (cores - 1, at least 1): EXIF,
//!    orientation, thumbnail, perceptual hash, and the SHA-256 of the bytes of the file (the
//!    [`content_hash`], streamed, which every file gets whether it decodes or not). An unchanged
//!    row that has no content hash yet (an index of an older schema, or a hash that could not be
//!    read last time) is only **hashed**: no decode, no thumbnail, the row keeps its scan time and
//!    is still counted as unchanged. A file that cannot be hashed keeps a `NULL` hash (the image
//!    is not failed, nothing is shown) and is tried again by the next run. The workers share a memory budget
//!    ([`MemoryLimiter`]): a worker asks for the estimated cost of its image once the header is
//!    read, waits when the decodes already running use up the budget, and gives it back as soon
//!    as the full-size pixels are dropped, so the memory of a run does not grow with the number
//!    of cores. The results are written to the index in batches by the calling thread, which is
//!    also the only one that calls the progress callback.
//! 3. **Pruning** (only when the run was not cancelled): rows whose file is gone are deleted with
//!    their thumbnail, except below a folder that could not be read during this run; thumbnail
//!    files that no row refers to are removed.
//!
//! A file that cannot be read or decoded gets an `error` recorded in its row and never aborts the
//! run. The input folders are only read.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use rayon::iter::{IntoParallelRefIterator, ParallelIterator};
use serde::Serialize;

use super::decode::Decoded;
use super::error::ImageError;
use super::error::LibraryError;
use super::exif::ExifInfo;
use super::index::{ExistingRow, ImageData, IndexStore};
use super::memory::{self, MemoryLimiter};
use super::scan::{self, ScanWarning, ScannedFile, is_under};
use super::{CancelToken, Phase, Progress, content_hash, decode, hash, thumbnail};

/// Results are written to the index at least this often...
const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
/// ...and as soon as this many are waiting.
const FLUSH_BATCH: usize = 64;

/// Tuning of a run.
#[derive(Debug, Clone, Default)]
pub struct Options {
    /// Number of worker threads. `None`: the number of cores minus one, at least one.
    pub threads: Option<usize>,
    /// Memory budget, in bytes, shared by the decodes running at the same time (see
    /// [`memory`]). `None`: a quarter of the physical memory, between 1 and 4 GiB
    /// ([`memory::default_budget`]). An image whose estimated cost is over the budget is still
    /// processed, alone. Tests use a tiny value to decode one image at a time.
    pub memory_budget_bytes: Option<u64>,
    /// A limiter owned by the caller, shared with the other full-size decodes of the application
    /// (the previews of [`preview`](super::preview)): the run uses it as it is and ignores
    /// `memory_budget_bytes`. `None`: the run makes its own.
    pub limiter: Option<Arc<MemoryLimiter>>,
}

/// What the workers of a run share.
struct Workers<'a> {
    threads: usize,
    limiter: &'a MemoryLimiter,
    cancel: &'a CancelToken,
}

/// What a run did.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// Supported image files found in the inputs.
    pub found: u64,
    /// Files that were not in the index and were processed.
    pub new: u64,
    /// Files whose row was recomputed (modified file, or missing thumbnail file).
    pub updated: u64,
    /// Files whose row was reused as is.
    pub unchanged: u64,
    /// Rows deleted because their file is gone.
    pub removed: u64,
    /// Files processed in this run that ended with an error recorded (counted in `new` or
    /// `updated` as well).
    pub failed: u64,
    /// The run was stopped by the cancel token. The index is consistent (every row describes the
    /// file as it was when it was processed) but the run is incomplete and nothing was pruned.
    pub cancelled: bool,
    /// Thumbnail files written in this run (an existing one is reused).
    pub thumbnails_written: u64,
    /// Input folders, sub folders or files that could not be read.
    pub warnings: Vec<ScanWarning>,
}

/// The default number of workers: the number of cores minus one, at least one.
pub fn default_threads() -> usize {
    std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .saturating_sub(1)
        .max(1)
}

/// Opens the index in `cache_dir`, runs, and closes the index again.
pub fn run_in_dirs(
    inputs: &[PathBuf],
    cache_dir: &Path,
    thumbnails_dir: &Path,
    options: &Options,
    cancel: &CancelToken,
    on_progress: &mut dyn FnMut(Progress),
) -> Result<Summary, LibraryError> {
    let mut index = IndexStore::open_in(cache_dir)?;
    let result = run(
        inputs,
        thumbnails_dir,
        &mut index,
        options,
        cancel,
        on_progress,
    );
    let closed = index.close();
    let summary = result?;
    closed?;
    Ok(summary)
}

/// Brings `index` and `thumbnails_dir` up to date with the images below `inputs`.
///
/// `on_progress` is called from the calling thread: during the scanning phase every few hundred
/// files found, then in the indexing phase when the unchanged files are known and after every
/// batch written to the index. `done` never decreases; callers that forward it to a UI should
/// throttle it. `cancel` is checked between files; a cancelled run still returns `Ok`, with
/// [`Summary::cancelled`] set. An input folder that is missing or unreadable is a warning in the
/// summary, not an error, and its rows are kept.
pub fn run(
    inputs: &[PathBuf],
    thumbnails_dir: &Path,
    index: &mut IndexStore,
    options: &Options,
    cancel: &CancelToken,
    on_progress: &mut dyn FnMut(Progress),
) -> Result<Summary, LibraryError> {
    let limiter = options.limiter.clone().unwrap_or_else(|| {
        Arc::new(MemoryLimiter::new(
            options
                .memory_budget_bytes
                .unwrap_or_else(memory::default_budget),
        ))
    });
    run_with_limiter(
        inputs,
        thumbnails_dir,
        index,
        options,
        &limiter,
        cancel,
        on_progress,
    )
}

/// [`run`] with the memory limiter given by the caller (so that tests can look at it).
fn run_with_limiter(
    inputs: &[PathBuf],
    thumbnails_dir: &Path,
    index: &mut IndexStore,
    options: &Options,
    limiter: &MemoryLimiter,
    cancel: &CancelToken,
    on_progress: &mut dyn FnMut(Progress),
) -> Result<Summary, LibraryError> {
    let mut summary = Summary::default();

    // 1. Scanning.
    let report = scan::scan_inputs(inputs, cancel, &mut |done| {
        on_progress(Progress {
            phase: Phase::Scanning,
            done,
            total: None,
        });
    });
    summary.found = report.files.len() as u64;
    if report.cancelled {
        summary.cancelled = true;
        summary.warnings = report.warnings;
        return Ok(summary);
    }

    // 2. Indexing: classify, then process what changed.
    let existing = index.existing()?;
    let mut jobs = Vec::new();
    for file in &report.files {
        match existing.get(&file.path) {
            Some(row) if is_unchanged(file, row, thumbnails_dir) => {
                if row.has_content_hash {
                    summary.unchanged += 1;
                } else {
                    // Counted as unchanged once its hash is written, see `write_batch`.
                    jobs.push(Job {
                        file,
                        previous: Some(row),
                        kind: JobKind::HashOnly,
                    });
                }
            }
            row => jobs.push(Job {
                file,
                previous: row,
                kind: JobKind::Full,
            }),
        }
    }
    let total = summary.found;
    on_progress(Progress {
        phase: Phase::Indexing,
        done: summary.unchanged,
        total: Some(total),
    });

    let workers = Workers {
        threads: options.threads.unwrap_or_else(default_threads).max(1),
        limiter,
        cancel,
    };
    let processed = process_jobs(
        &jobs,
        thumbnails_dir,
        index,
        &workers,
        &mut summary,
        &mut |done| {
            on_progress(Progress {
                phase: Phase::Indexing,
                done,
                total: Some(total),
            });
        },
    )?;
    summary.cancelled = processed < jobs.len();

    // 3. Pruning.
    if !summary.cancelled {
        let found: HashSet<&str> = report.files.iter().map(|f| f.path.as_str()).collect();
        let unreachable = report.unreachable_prefixes();
        let gone: Vec<(&String, &ExistingRow)> = existing
            .iter()
            .filter(|(path, _)| {
                !found.contains(path.as_str())
                    && !unreachable.iter().any(|prefix| is_under(path, prefix))
            })
            .collect();
        if !gone.is_empty() {
            let ids: Vec<i64> = gone.iter().map(|(_, row)| row.id).collect();
            summary.removed = index.transaction(|store| store.delete(&ids))?;
            for (_, row) in &gone {
                if let Some(name) = &row.thumbnail {
                    remove_thumbnail(thumbnails_dir, name);
                }
            }
        }
        remove_orphan_thumbnails(thumbnails_dir, &index.thumbnail_names()?);
    }
    summary.warnings = report.warnings;
    Ok(summary)
}

/// What a job does with its file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobKind {
    /// A new or changed file: decode, thumbnail, hashes.
    Full,
    /// An unchanged file whose row has no content hash: read it once for the hash, nothing else.
    HashOnly,
}

/// A file to process, with the row it replaces if any.
struct Job<'a> {
    file: &'a ScannedFile,
    previous: Option<&'a ExistingRow>,
    kind: JobKind,
}

/// The result of processing one file.
enum Outcome {
    /// A row to write (inserted or replaced).
    Analyzed(Box<Analyzed>),
    /// The content hash of an unchanged row; `None` when the file could not be read.
    Hashed(Hashed),
}

struct Analyzed {
    data: ImageData,
    content_hash: Option<String>,
    thumbnail_written: bool,
    was_known: bool,
    previous_thumbnail: Option<String>,
}

struct Hashed {
    path: String,
    size: u64,
    mtime_ns: i64,
    content_hash: Option<String>,
}

fn is_unchanged(file: &ScannedFile, row: &ExistingRow, thumbnails_dir: &Path) -> bool {
    file.size == row.size
        && file.mtime_ns == row.mtime_ns
        && row
            .thumbnail
            .as_ref()
            .is_none_or(|name| thumbnails_dir.join(name).is_file())
}

/// Processes the jobs on a bounded pool and writes the results to the index in batches; returns
/// how many jobs were processed (fewer than `jobs.len()` when cancelled).
fn process_jobs(
    jobs: &[Job<'_>],
    thumbnails_dir: &Path,
    index: &mut IndexStore,
    workers: &Workers<'_>,
    summary: &mut Summary,
    on_done: &mut dyn FnMut(u64),
) -> Result<usize, LibraryError> {
    if jobs.is_empty() {
        return Ok(0);
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(workers.threads)
        .thread_name(|n| format!("skarzh-library-{n}"))
        .build()
        .map_err(|error| LibraryError::Io(format!("cannot start the worker pool: {error}")))?;
    let abort = std::sync::atomic::AtomicBool::new(false);
    let (sender, receiver) = mpsc::channel::<Outcome>();
    // What is done before the jobs: the unchanged rows that need nothing. The hash-only jobs are
    // counted in `processed`, and in `summary.unchanged` only when they are written.
    let base = summary.unchanged;

    let mut processed = 0usize;
    let mut failure = None;
    std::thread::scope(|scope| {
        scope.spawn(|| {
            pool.install(|| {
                let stop = || {
                    workers.cancel.is_cancelled()
                        || abort.load(std::sync::atomic::Ordering::Relaxed)
                };
                jobs.par_iter().for_each_with(sender, |sender, job| {
                    if stop() {
                        return;
                    }
                    // `None`: stopped while waiting for memory, there is nothing to record.
                    if let Some(outcome) = process_one(job, thumbnails_dir, workers.limiter, &stop)
                    {
                        let _ = sender.send(outcome);
                    }
                });
            });
        });

        let mut batch: Vec<Outcome> = Vec::new();
        let mut last_flush = Instant::now();
        loop {
            let finished = match receiver.recv_timeout(Duration::from_millis(100)) {
                Ok(outcome) => {
                    batch.push(outcome);
                    false
                }
                Err(RecvTimeoutError::Timeout) => false,
                Err(RecvTimeoutError::Disconnected) => true,
            };
            let due = batch.len() >= FLUSH_BATCH || last_flush.elapsed() >= FLUSH_INTERVAL;
            if !batch.is_empty() && (due || finished) {
                match write_batch(index, &batch, thumbnails_dir, summary) {
                    Ok(()) => {
                        processed += batch.len();
                        batch.clear();
                        last_flush = Instant::now();
                        on_done(base + processed as u64);
                    }
                    Err(error) => {
                        failure = Some(error);
                        abort.store(true, std::sync::atomic::Ordering::Relaxed);
                        break;
                    }
                }
            }
            if finished {
                break;
            }
        }
        // Dropping the receiver makes the workers' sends fail, so they stop quickly.
        drop(receiver);
    });
    match failure {
        Some(error) => Err(error),
        None => Ok(processed),
    }
}

/// Writes a batch of results in one transaction, then updates the counters and removes the
/// thumbnails the new rows no longer use.
fn write_batch(
    index: &mut IndexStore,
    batch: &[Outcome],
    thumbnails_dir: &Path,
    summary: &mut Summary,
) -> Result<(), LibraryError> {
    index.transaction(|store| {
        for outcome in batch {
            match outcome {
                Outcome::Analyzed(analyzed) => {
                    store.upsert_with_content_hash(
                        &analyzed.data,
                        analyzed.content_hash.as_deref(),
                    )?;
                }
                Outcome::Hashed(Hashed {
                    path,
                    size,
                    mtime_ns,
                    content_hash: Some(hash),
                }) => {
                    store.set_content_hash(path, *size, *mtime_ns, hash)?;
                }
                // Nothing to write: the row keeps no hash and the next run tries again.
                Outcome::Hashed(_) => {}
            }
        }
        Ok(())
    })?;
    for outcome in batch {
        let analyzed = match outcome {
            Outcome::Analyzed(analyzed) => analyzed,
            Outcome::Hashed(_) => {
                summary.unchanged += 1;
                continue;
            }
        };
        if analyzed.was_known {
            summary.updated += 1;
        } else {
            summary.new += 1;
        }
        if analyzed.data.error.is_some() {
            summary.failed += 1;
        }
        if analyzed.thumbnail_written {
            summary.thumbnails_written += 1;
        }
        if let Some(previous) = &analyzed.previous_thumbnail
            && analyzed.data.thumbnail.as_ref() != Some(previous)
        {
            remove_thumbnail(thumbnails_dir, previous);
        }
    }
    Ok(())
}

fn process_one(
    job: &Job<'_>,
    thumbnails_dir: &Path,
    limiter: &MemoryLimiter,
    stop: &dyn Fn() -> bool,
) -> Option<Outcome> {
    // `None` from `hash_content`: stopped while reading the file, there is nothing to record.
    let content_hash = hash_content(job.file, stop)?;
    if job.kind == JobKind::HashOnly {
        return Some(Outcome::Hashed(Hashed {
            path: job.file.path.clone(),
            size: job.file.size,
            mtime_ns: job.file.mtime_ns,
            content_hash,
        }));
    }
    let (data, thumbnail_written) = analyze(job.file, thumbnails_dir, limiter, stop)?;
    Some(Outcome::Analyzed(Box::new(Analyzed {
        data,
        content_hash,
        thumbnail_written,
        was_known: job.previous.is_some(),
        previous_thumbnail: job.previous.and_then(|row| row.thumbnail.clone()),
    })))
}

/// The content hash of a file, streamed (no memory permit: the file is never held whole):
/// `Some(None)` when it could not be read (the row gets no hash and the image is not failed for
/// it), `None` when `stop()` interrupted the read.
fn hash_content(file: &ScannedFile, stop: &dyn Fn() -> bool) -> Option<Option<String>> {
    match content_hash::hash_file(Path::new(&file.path), stop) {
        Ok(Some(hash)) => Some(Some(hash)),
        Ok(None) => None,
        Err(_) => Some(None),
    }
}

/// What is derived from the pixels of one image.
struct Derived {
    width: u32,
    height: u32,
    format: decode::SourceFormat,
    exif: ExifInfo,
    hash: u64,
    thumbnail: String,
    thumbnail_written: bool,
}

/// Decodes one file and derives its row: EXIF, dimensions, thumbnail, hash. Returns the row and
/// whether a thumbnail file was written, or `None` when `stop()` ended the wait for memory
/// before the image was decoded. The full-size image is dropped, and its share of the memory
/// budget returned, before anything else is done with the thumbnail.
fn analyze(
    file: &ScannedFile,
    thumbnails_dir: &Path,
    limiter: &MemoryLimiter,
    stop: &dyn Fn() -> bool,
) -> Option<(ImageData, bool)> {
    let mut data = ImageData {
        path: file.path.clone(),
        size: file.size,
        mtime_ns: file.mtime_ns,
        ..ImageData::default()
    };
    match derive(file, thumbnails_dir, limiter, stop) {
        Ok(None) => None,
        Ok(Some(derived)) => {
            data.width = Some(derived.width);
            data.height = Some(derived.height);
            data.format = Some(derived.format.name().to_string());
            data.date_taken = derived.exif.date_taken;
            data.camera_make = derived.exif.camera_make;
            data.camera_model = derived.exif.camera_model;
            data.orientation = derived.exif.orientation;
            data.thumbnail = Some(derived.thumbnail);
            data.dhash = Some(derived.hash);
            Some((data, derived.thumbnail_written))
        }
        Err(error) => {
            data.error = Some(error.to_record());
            Some((data, false))
        }
    }
}

fn derive(
    file: &ScannedFile,
    thumbnails_dir: &Path,
    limiter: &MemoryLimiter,
    stop: &dyn Fn() -> bool,
) -> Result<Option<Derived>, ImageError> {
    let Some((decoded, permit)) =
        decode::open_with(Path::new(&file.path), |cost| limiter.acquire(cost, stop))?
    else {
        return Ok(None);
    };
    let Decoded {
        image,
        format,
        exif,
    } = decoded;
    let (width, height) = (image.width(), image.height());
    let thumbnail = thumbnail::render(&image);
    // Nothing needs the full-size pixels any more: give the memory back before hashing and
    // writing the file, which only use the small thumbnail.
    drop(image);
    drop(permit);
    let hash = hash::dhash(&thumbnail);
    let key = thumbnail::key(&file.path, file.mtime_ns, file.size);
    let (name, written) = thumbnail::store(thumbnails_dir, &key, &thumbnail)?;
    Ok(Some(Derived {
        width,
        height,
        format,
        exif,
        hash,
        thumbnail: name,
        thumbnail_written: written,
    }))
}

fn remove_thumbnail(thumbnails_dir: &Path, name: &str) {
    // Names come from the index: never follow one out of the folder.
    if thumbnail::is_managed_file_name(name) {
        let _ = fs::remove_file(thumbnails_dir.join(name));
    }
}

/// Removes the thumbnails (and leftovers of interrupted writes) that no row refers to. Files
/// that were not written by this module are left alone.
fn remove_orphan_thumbnails(thumbnails_dir: &Path, referenced: &HashSet<String>) {
    let Ok(entries) = fs::read_dir(thumbnails_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if thumbnail::is_managed_file_name(name) && !referenced.contains(name) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod perf;
#[cfg(test)]
mod tests;
