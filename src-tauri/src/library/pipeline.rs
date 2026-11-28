//! The incremental scan: walks the inputs, processes the new and changed images in parallel and
//! brings the index and the thumbnails folder in line with the files.
//!
//! One run does, in order:
//!
//! 1. **Scanning**: [`scan::scan_inputs`] lists the supported files with their size and
//!    modification time.
//! 2. **Indexing**: a file whose row has the same path, size and modification time (and whose
//!    thumbnail file still exists) is *unchanged* and not read at all. The others are decoded one
//!    image at a time per worker of a bounded `rayon` pool (cores - 1, at least 1): EXIF,
//!    orientation, thumbnail, perceptual hash. The results are written to the index in batches by
//!    the calling thread, which is also the only one that calls the progress callback.
//! 3. **Pruning** (only when the run was not cancelled): rows whose file is gone are deleted with
//!    their thumbnail, except below a folder that could not be read during this run; thumbnail
//!    files that no row refers to are removed.
//!
//! A file that cannot be read or decoded gets an `error` recorded in its row and never aborts the
//! run. The input folders are only read.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use rayon::iter::{IntoParallelRefIterator, ParallelIterator};
use serde::Serialize;

use super::error::LibraryError;
use super::index::{ExistingRow, ImageData, IndexStore};
use super::scan::{self, ScanWarning, ScannedFile, is_under};
use super::{CancelToken, Phase, Progress, decode, hash, thumbnail};

/// Results are written to the index at least this often...
const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
/// ...and as soon as this many are waiting.
const FLUSH_BATCH: usize = 64;

/// Tuning of a run.
#[derive(Debug, Clone, Default)]
pub struct Options {
    /// Number of worker threads. `None`: the number of cores minus one, at least one.
    pub threads: Option<usize>,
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
            Some(row) if is_unchanged(file, row, thumbnails_dir) => summary.unchanged += 1,
            row => jobs.push(Job {
                file,
                previous: row,
            }),
        }
    }
    let total = summary.found;
    on_progress(Progress {
        phase: Phase::Indexing,
        done: summary.unchanged,
        total: Some(total),
    });

    let processed = process_jobs(
        &jobs,
        thumbnails_dir,
        index,
        options,
        cancel,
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

/// A file to process, with the row it replaces if any.
struct Job<'a> {
    file: &'a ScannedFile,
    previous: Option<&'a ExistingRow>,
}

/// The result of processing one file.
struct Outcome {
    data: ImageData,
    thumbnail_written: bool,
    was_known: bool,
    previous_thumbnail: Option<String>,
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
    options: &Options,
    cancel: &CancelToken,
    summary: &mut Summary,
    on_done: &mut dyn FnMut(u64),
) -> Result<usize, LibraryError> {
    if jobs.is_empty() {
        return Ok(0);
    }
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(options.threads.unwrap_or_else(default_threads).max(1))
        .thread_name(|n| format!("skarzh-library-{n}"))
        .build()
        .map_err(|error| LibraryError::Io(format!("cannot start the worker pool: {error}")))?;
    let abort = std::sync::atomic::AtomicBool::new(false);
    let (sender, receiver) = mpsc::channel::<Outcome>();

    let mut processed = 0usize;
    let mut failure = None;
    std::thread::scope(|scope| {
        scope.spawn(|| {
            pool.install(|| {
                jobs.par_iter().for_each_with(sender, |sender, job| {
                    if cancel.is_cancelled() || abort.load(std::sync::atomic::Ordering::Relaxed) {
                        return;
                    }
                    let _ = sender.send(process_one(job, thumbnails_dir));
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
                        on_done(summary.unchanged + processed as u64);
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
            store.upsert(&outcome.data)?;
        }
        Ok(())
    })?;
    for outcome in batch {
        if outcome.was_known {
            summary.updated += 1;
        } else {
            summary.new += 1;
        }
        if outcome.data.error.is_some() {
            summary.failed += 1;
        }
        if outcome.thumbnail_written {
            summary.thumbnails_written += 1;
        }
        if let Some(previous) = &outcome.previous_thumbnail
            && outcome.data.thumbnail.as_ref() != Some(previous)
        {
            remove_thumbnail(thumbnails_dir, previous);
        }
    }
    Ok(())
}

fn process_one(job: &Job<'_>, thumbnails_dir: &Path) -> Outcome {
    let (data, thumbnail_written) = analyze(job.file, thumbnails_dir);
    Outcome {
        data,
        thumbnail_written,
        was_known: job.previous.is_some(),
        previous_thumbnail: job.previous.and_then(|row| row.thumbnail.clone()),
    }
}

/// Decodes one file and derives its row: EXIF, dimensions, thumbnail, hash. Returns the row and
/// whether a thumbnail file was written. The decoded image is dropped before returning.
fn analyze(file: &ScannedFile, thumbnails_dir: &Path) -> (ImageData, bool) {
    let mut data = ImageData {
        path: file.path.clone(),
        size: file.size,
        mtime_ns: file.mtime_ns,
        ..ImageData::default()
    };
    let result = decode::open(Path::new(&file.path)).and_then(|decoded| {
        let thumbnail = thumbnail::render(&decoded.image);
        let hash = hash::dhash(&thumbnail);
        let key = thumbnail::key(&file.path, file.mtime_ns, file.size);
        let (name, written) = thumbnail::store(thumbnails_dir, &key, &thumbnail)?;
        Ok((decoded, hash, name, written))
    });
    match result {
        Ok((decoded, hash, name, written)) => {
            data.width = Some(decoded.image.width());
            data.height = Some(decoded.image.height());
            data.format = Some(decoded.format.name().to_string());
            data.date_taken = decoded.exif.date_taken;
            data.camera_make = decoded.exif.camera_make;
            data.camera_model = decoded.exif.camera_model;
            data.orientation = decoded.exif.orientation;
            data.thumbnail = Some(name);
            data.dhash = Some(hash);
            (data, written)
        }
        Err(error) => {
            data.error = Some(error.to_record());
            (data, false)
        }
    }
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
mod tests;
