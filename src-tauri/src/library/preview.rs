//! Previews: the larger image the side panel shows for the selected photo.
//!
//! A preview is the orientation-corrected image scaled down to at most [`MAX_SIDE`] pixels on its
//! longest side (never upscaled), stored as a JPEG of quality [`JPEG_QUALITY`] in the session
//! `previews/` folder. Its file name is `<key>.jpg` where the key is a stable hash of a fixed
//! prefix, the normalised path, the modification time and the size of the source file (the values
//! the index recorded): a changed file gets a new preview, an unchanged one finds its preview
//! again, and the prefix keeps the keys apart from the thumbnail ones.
//!
//! Previews are made on demand, by the `library_preview` command, one image at a time per call:
//!
//! - the full-size decode goes through [`decode::decode_with`](super::decode::decode_with), so it
//!   has the pixel limit and asks for a memory permit from the limiter the scan shares
//!   ([`LibraryJob::memory_limiter`](super::job::LibraryJob::memory_limiter));
//! - the wait for the permit and the work check the [`CancelToken`]: a session reset cancels it
//!   (see [`LibraryJob::preview_cancel_token`](super::job::LibraryJob::preview_cancel_token));
//! - the file is written under a unique temporary name and renamed, so two calls for the same
//!   image at the same time cannot corrupt each other and a crash never leaves a partial preview.
//!
//! # The gate
//!
//! [`for_image`] takes [`LibraryJob::read_access`](super::job::LibraryJob::read_access) twice and
//! **never while it reads or decodes the original**, which can hang for as long as the disk or the
//! network share wants and cannot be interrupted: a reset (which waits for the write side of the
//! gate, without a timeout) would wait for it, and so would the queries queued behind that reset.
//!
//! 1. under the gate: the index lookup (path, size and modification time of the image), the cache
//!    check, and the preview cancel token is taken (after the gate, see
//!    [`LibraryJob::preview_cancel_token`](super::job::LibraryJob::preview_cancel_token));
//! 2. no gate: open, decode (permit wait included), scale and encode the JPEG in memory;
//! 3. under the gate again: `finish` checks that no reset began since step 1 and that the index
//!    is still there, then writes the file. A reset cancels the token **before** it waits for the
//!    write side and **again once it holds it** (the token a previous reset stored under the gate
//!    may have been taken by a preview meanwhile), and holds that side while it deletes, so the
//!    check cannot miss it: either the
//!    token is cancelled (the result is [`PreviewError::Cancelled`] and nothing is written, not
//!    even the `previews/` folder) or the reset has not begun and waits for the short local write.
//!
//! The token (and not the epoch of the similarity cache) is what step 3 looks at: it moves only
//! for a reset, whereas the epoch also moves when a scan ends, which deletes nothing and must not
//! fail a preview. The token of a reset that gave up (`scan_cancel_timeout`) is replaced, but the
//! previews that were in flight keep the cancelled one and end as cancelled: the user presses
//! Try again (there is no automatic retry).
//!
//! # Cache policy
//!
//! A preview stays on disk until the session is reset (the folder is below the session
//! directory): there is no eviction, and a new version of a changed image does not remove the
//! old one. The cost is bounded by the number of images the user looks at (one JPEG of a few
//! hundred kilobytes each).

use std::fs;
use std::io::{BufReader, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use image::codecs::jpeg::JpegEncoder;
use image::{ExtendedColorType, ImageEncoder, RgbImage};

use super::decode;
use super::error::{ImageError, LibraryError};
use super::index::{INDEX_FILE_NAME, IndexStore};
use super::job::LibraryJob;
use super::memory::MemoryLimiter;
use super::{CancelToken, thumbnail};

/// Longest side of a preview, in pixels.
pub const MAX_SIDE: u32 = 1600;
/// JPEG quality of the stored previews.
pub const JPEG_QUALITY: u8 = 85;

const EXTENSION: &str = "jpg";
const TEMP_SUFFIX: &str = ".tmp";
const KEY_LEN: usize = 32;

/// Why a preview could not be made.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PreviewError {
    /// There is no such image in the index (or no index).
    #[error("no image with this id")]
    NotFound,
    /// The session was reset while the preview was made.
    #[error("the preview was cancelled")]
    Cancelled,
    /// The scan recorded this image as failed (`<code>: <message>`): no preview is attempted.
    #[error("the image could not be processed by the scan")]
    Unprocessed(String),
    /// The original could not be read or decoded (same codes as an image error of a scan).
    #[error(transparent)]
    Image(#[from] ImageError),
    /// The preview file could not be written.
    #[error("{0}")]
    Write(String),
    #[error(transparent)]
    Library(#[from] LibraryError),
}

impl PreviewError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "image_not_found",
            Self::Cancelled => "preview_cancelled",
            Self::Unprocessed(record) => recorded_code(record),
            Self::Image(error) => error.code(),
            Self::Write(_) => "io",
            Self::Library(error) => error.code(),
        }
    }
}

/// The code of the error a scan recorded for an image (`<code>: <message>`), as one of the codes
/// of [`ImageError`]: a failed thumbnail is a write problem (`io`), anything unknown is `decode`.
fn recorded_code(record: &str) -> &'static str {
    match record.split(':').next().unwrap_or_default() {
        "io" | "thumbnail" => "io",
        "unsupported_format" => "unsupported_format",
        "too_large" => "too_large",
        _ => "decode",
    }
}

/// The stable key of a source file: like [`thumbnail::key`] but with a prefix that carries the
/// longest side, so that a preview key never equals a thumbnail key and a change of
/// [`MAX_SIDE`] makes new previews.
pub fn key(path: &str, mtime_ns: i64, size: u64) -> String {
    thumbnail::key(&format!("preview:{MAX_SIDE}\0{path}"), mtime_ns, size)
}

/// The file name of the preview of a key: `<key>.jpg`.
pub fn file_name(key: &str) -> String {
    format!("{key}.{EXTENSION}")
}

/// Tells whether `name` has exactly the shape of a stored preview, `<32 lower-case hex>.jpg`: no
/// separator, no `..`, no temporary suffix. A name that passes can be joined to the previews
/// folder without leaving it.
pub fn is_preview_file_name(name: &str) -> bool {
    name.strip_suffix(&format!(".{EXTENSION}"))
        .is_some_and(|stem| {
            stem.len() == KEY_LEN && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
}

/// The absolute path of a preview, or `None` when `name` is not exactly the name of a stored
/// preview (see [`is_preview_file_name`]): a name that could point outside `previews_dir` never
/// produces a path.
pub fn preview_path(previews_dir: &Path, name: &str) -> Option<String> {
    if !is_preview_file_name(name) {
        return None;
    }
    previews_dir.join(name).to_str().map(str::to_owned)
}

/// What identifies a preview: the file as the index knows it.
#[derive(Debug, Clone, Copy)]
pub struct Source<'a> {
    pub path: &'a str,
    pub size: u64,
    pub mtime_ns: i64,
}

/// The preview of the image `id` of the index in `cache_dir`: looks the image up (the index is
/// opened read only and closed before the decode), then makes the preview unless it exists.
/// Returns the absolute path of the preview file.
///
/// The caller must **not** hold [`LibraryJob::read_access`]: the function takes it itself, around
/// the lookup and around the write only (see the module doc), never while the original is read.
pub fn for_image(
    job: &LibraryJob,
    cache_dir: &Path,
    previews_dir: &Path,
    id: i64,
) -> Result<String, PreviewError> {
    for_image_using(job, cache_dir, previews_dir, id, &|| {})
}

/// [`for_image`] with a hook called right before the original is opened (tests block there to
/// simulate a slow read).
pub fn for_image_using(
    job: &LibraryJob,
    cache_dir: &Path,
    previews_dir: &Path,
    id: i64,
    before_read: &dyn Fn(),
) -> Result<String, PreviewError> {
    let (record, name, cancel) = {
        let _access = job.read_access();
        // After the gate: a token cancelled by a reset in progress is never one from before it.
        let cancel = job.preview_cancel_token();
        let record = {
            let index = IndexStore::open_read_only(cache_dir)?.ok_or(PreviewError::NotFound)?;
            index.get(id)?.ok_or(PreviewError::NotFound)?
        };
        if let Some(error) = &record.error {
            return Err(PreviewError::Unprocessed(error.clone()));
        }
        let name = file_name(&key(&record.path, record.mtime_ns, record.size));
        if previews_dir.join(&name).is_file() {
            return path_of(previews_dir, &name);
        }
        (record, name, cancel)
    };

    // No gate from here to `finish`: the read of the original may take any time.
    let jpeg = render(
        &Source {
            path: &record.path,
            size: record.size,
            mtime_ns: record.mtime_ns,
        },
        decode::MAX_PIXELS,
        &job.memory_limiter(),
        &cancel,
        before_read,
    )?;
    finish(job, &cancel, cache_dir, previews_dir, &name, &jpeg)?;
    path_of(previews_dir, &name)
}

fn path_of(previews_dir: &Path, name: &str) -> Result<String, PreviewError> {
    preview_path(previews_dir, name)
        .ok_or_else(|| PreviewError::Write(format!("{name} is not a valid preview name")))
}

/// Stores the encoded preview `jpeg` as `name` in `previews_dir`, unless a reset began since the
/// preview was asked for (`cancel` was taken from the job, see the module doc) or the index is
/// gone: then it writes nothing, creates nothing and returns [`PreviewError::Cancelled`].
///
/// Takes the read side of the gate for the check and the write, so that a reset either has
/// cancelled `cancel` already or waits for the write.
fn finish(
    job: &LibraryJob,
    cancel: &CancelToken,
    cache_dir: &Path,
    previews_dir: &Path,
    name: &str,
    jpeg: &[u8],
) -> Result<(), PreviewError> {
    let _access = job.read_access();
    if cancel.is_cancelled() || !cache_dir.join(INDEX_FILE_NAME).is_file() {
        return Err(PreviewError::Cancelled);
    }
    store(previews_dir, name, jpeg)
}

/// Makes the preview of `source` in `previews_dir` unless it exists (it is then reused without
/// reading the original) and returns its file name. Takes no gate: see [`for_image`] for the
/// version that does.
pub fn generate(
    previews_dir: &Path,
    source: &Source<'_>,
    limiter: &MemoryLimiter,
    cancel: &CancelToken,
) -> Result<String, PreviewError> {
    generate_limited(previews_dir, source, decode::MAX_PIXELS, limiter, cancel)
}

/// [`generate`] with another pixel limit (tests use a small one).
fn generate_limited(
    previews_dir: &Path,
    source: &Source<'_>,
    max_pixels: u64,
    limiter: &MemoryLimiter,
    cancel: &CancelToken,
) -> Result<String, PreviewError> {
    let name = file_name(&key(source.path, source.mtime_ns, source.size));
    if previews_dir.join(&name).is_file() {
        return Ok(name);
    }
    let jpeg = render(source, max_pixels, limiter, cancel, &|| {})?;
    store(previews_dir, &name, &jpeg)?;
    Ok(name)
}

/// Reads and decodes the original (pixel limit, memory permit), scales it and encodes the JPEG in
/// memory. Touches no folder of the session.
fn render(
    source: &Source<'_>,
    max_pixels: u64,
    limiter: &MemoryLimiter,
    cancel: &CancelToken,
    before_read: &dyn Fn(),
) -> Result<Vec<u8>, PreviewError> {
    let stop = || cancel.is_cancelled();
    if stop() {
        return Err(PreviewError::Cancelled);
    }

    before_read();
    // Only a regular file: a link could lead anywhere (the scan skips links as well).
    let metadata =
        fs::symlink_metadata(source.path).map_err(|error| ImageError::Io(error.to_string()))?;
    if !metadata.file_type().is_file() {
        return Err(ImageError::Io(format!("{} is not a regular file", source.path)).into());
    }
    let file = fs::File::open(source.path).map_err(|error| ImageError::Io(error.to_string()))?;
    let Some((decoded, permit)) = decode::decode_with(BufReader::new(file), max_pixels, |cost| {
        limiter.acquire(cost, &stop)
    })?
    else {
        return Err(PreviewError::Cancelled);
    };
    let preview = thumbnail::render_max(&decoded.image, MAX_SIDE);
    // Only the scaled copy is needed from here on: give the memory back before touching the disk.
    drop(decoded);
    drop(permit);
    if stop() {
        return Err(PreviewError::Cancelled);
    }
    encode_jpeg(&preview).map_err(PreviewError::Write)
}

/// The JPEG bytes of `preview`.
fn encode_jpeg(preview: &RgbImage) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, JPEG_QUALITY)
        .write_image(
            preview.as_raw(),
            preview.width(),
            preview.height(),
            ExtendedColorType::Rgb8,
        )
        .map_err(|error| format!("cannot encode the preview: {error}"))?;
    Ok(bytes)
}

/// Creates the previews folder and stores `jpeg` as `name` in it.
fn store(previews_dir: &Path, name: &str, jpeg: &[u8]) -> Result<(), PreviewError> {
    fs::create_dir_all(previews_dir).map_err(|error| {
        PreviewError::Write(format!("cannot create {}: {error}", previews_dir.display()))
    })?;
    write_file(jpeg, &previews_dir.join(name)).map_err(PreviewError::Write)
}

/// Writes `bytes` at `path` through a uniquely named temporary file that is renamed at the end.
/// When another call already stored the same preview (the rename can fail while the window
/// reads the existing file), the existing one is kept.
fn write_file(bytes: &[u8], path: &Path) -> Result<(), String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut temp_name = path.file_name().unwrap_or_default().to_os_string();
    temp_name.push(format!(
        ".{}-{}{TEMP_SUFFIX}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let temp = path.with_file_name(temp_name);

    let written = (|| -> Result<(), String> {
        let mut file = fs::File::create(&temp).map_err(|error| error.to_string())?;
        file.write_all(bytes).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())
    })();
    let result = written.and_then(|()| match fs::rename(&temp, path) {
        Ok(()) => Ok(()),
        Err(_) if path.is_file() => Ok(()),
        Err(error) => Err(error.to_string()),
    });
    if result.is_err() || temp.exists() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|reason| format!("cannot write {}: {reason}", path.display()))
}

#[cfg(test)]
mod tests;
