//! The library: the images found in the session's input folders and what is derived from them.
//!
//! For every supported image (JPEG, PNG, WebP, TIFF; extensions `.jpg .jpeg .png .webp .tif
//! .tiff`, case-insensitive) the [`pipeline`] records in an index database: size, modification
//! time, pixel size, format, EXIF fields (date taken, camera make and model, orientation), the
//! thumbnail file name, a 64-bit perceptual hash, a SHA-256 of the file's bytes and, when the file
//! could not be processed, an error text. Duplicates are found by grouping images whose hashes are close
//! ([`hash::group_duplicates`]).
//!
//! Everything is plain Rust, independent of Tauri, and takes directory paths as parameters:
//!
//! - [`scan`]: walks the inputs (read only, links skipped) and lists the supported files.
//! - [`exif`]: reads the few EXIF fields, tolerating missing or garbage data.
//! - [`decode`]: opens an image with size limits and applies its EXIF orientation.
//! - [`thumbnail`]: renders and stores the thumbnails (256 px, JPEG quality 80), named by a
//!   stable key derived from the path, modification time and size.
//! - [`preview`]: the larger image (1600 px) of the side panel, made on demand and stored in the
//!   session `previews/` folder.
//! - [`hash`]: dHash (gradient, 8x8) as a `u64`, Hamming distance and duplicate grouping.
//! - [`content_hash`]: SHA-256 of the bytes of a file, to find the copies that are byte for byte
//!   identical (another thing than the perceptual hash).
//! - [`index`]: the SQLite store, `<session>/cache/index.db`.
//! - [`pipeline`]: orchestrates all of it incrementally, in parallel, with cancellation and
//!   progress reporting.
//! - [`job`]: runs the pipeline in the background, one job at a time, with a status, throttled
//!   progress events and a safe way to cancel it before a session reset.
//! - [`similarity`]: the order that puts near-duplicates next to each other, and the cache of it.
//! - [`cluster`]: the groups the user makes by hand (stored in the index, by image path).
//! - [`removal`]: the images the user removed from the session (hidden by path, undoable once).
//! - [`deletion`] and [`recycle_bin`]: the one action that changes the user's files, moving the
//!   files of chosen images to the Windows Recycle Bin (never a permanent delete).
//! - [`transfer`]: copies, or moves, the files of chosen images to the output folder of the
//!   session, laid out by the path template (the only code that creates user files, never
//!   overwriting or deleting anything there; a move sends the source to the Recycle Bin through
//!   [`deletion`]).
//! - [`query`]: the reads behind the commands (statistics, pages of images with their thumbnail
//!   path, duplicate groups) on short-lived read-only connections.
//!
//! # Where things live
//!
//! Everything is derived data and lives under the session directory (see
//! [`SessionPaths`](crate::session::SessionPaths)): the index in `cache/index.db`, the thumbnails
//! in `thumbnails/<key>.jpg`, the previews made on demand in `previews/<key>.jpg`. The input folders are only ever read, except by [`deletion`] (the Recycle Bin, on an explicit user action); the output folder is only written by [`transfer`]. The index must be closed
//! ([`index::IndexStore::close`] or dropped) before the session is reset, and the pipeline must
//! be cancelled and finished first, otherwise they would recreate files in the directory being
//! wiped.
//!
//! # Incremental rules
//!
//! A row whose path, size and modification time are unchanged is reused as is (no decoding, no
//! perceptual hashing), provided its thumbnail file still exists; if it has no [`content_hash`]
//! yet, the file is read once to give it one and nothing else changes. A changed file is recomputed. A row whose
//! file is no longer found is deleted together with its thumbnail, except below an input folder
//! or sub folder that could not be read this time. A file that cannot be processed gets an
//! `error` recorded and never aborts the run.

pub mod cluster;
pub mod content_hash;
pub mod decode;
pub mod deletion;
pub mod error;
pub mod exif;
pub mod file_id;
pub mod hash;
pub mod index;
pub mod job;
pub mod memory;
pub mod pipeline;
pub mod preview;
pub mod query;
pub mod ram;
pub mod recycle_bin;
pub mod removal;
pub mod scan;
pub mod similarity;
pub mod thumbnail;
pub mod transfer;

#[cfg(test)]
pub(crate) mod testutil;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

pub use error::{ImageError, LibraryError};
pub use hash::{DEFAULT_MAX_DISTANCE, group_duplicates, hamming};
pub use index::{Counts, ImageData, ImageRecord, IndexStore, SortKey};
pub use job::{LibraryJob, ScanStatus};
pub use pipeline::{Options, Summary, run, run_in_dirs};
pub use scan::ScanWarning;

/// Cooperative cancellation flag, cheap to clone and shared between the thread that runs a job
/// and the one that stops it.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    /// Asks the work to stop as soon as possible.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// The step a run is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// Walking the folders: `done` files found, `total` unknown.
    Scanning,
    /// Decoding, thumbnails, hashes and index updates: `done` of `total` files handled.
    Indexing,
}

/// A progress report of a run. `done` never decreases within a phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Progress {
    pub phase: Phase,
    pub done: u64,
    /// `None` while it is not known yet (the scanning phase).
    pub total: Option<u64>,
}
