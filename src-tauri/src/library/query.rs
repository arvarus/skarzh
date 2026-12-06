//! The reads behind the front-end commands: statistics, pages of images and duplicate groups.
//!
//! Every function opens its own short-lived read-only connection on the index of a session cache
//! directory (so it works while a scan writes, and it never creates anything) and closes it
//! before returning. When there is no index yet, the result is empty, not an error.
//!
//! The callers hold [`LibraryJob::read_access`](super::job::LibraryJob::read_access) while they
//! run, so that a session reset waits for them.

use std::path::Path;

use serde::{Deserialize, Serialize};

use super::error::LibraryError;
use super::hash::{self, DEFAULT_MAX_DISTANCE};
use super::index::{
    self, CheckedFilter, ExtensionCount, FilterError, ImageFilter, ImageRecord, IndexStore,
    SortKey, Stats,
};
use super::thumbnail;

/// The most images a page may hold; a bigger `limit` is lowered to this.
pub const MAX_PAGE_SIZE: u64 = 1000;

/// The most entries a call of [`ids`] (and so `library_ids`) returns; a bigger `limit` is lowered
/// to this. A whole library takes `ceil(total / MAX_IDS_PAGE)` calls.
pub const MAX_IDS_PAGE: u64 = 50_000;

/// The largest Hamming distance that makes sense for a 64-bit hash.
pub const MAX_DISTANCE_LIMIT: u32 = 64;

/// Why a query failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum QueryError {
    /// A parameter is out of range (the code is `invalid_argument`).
    #[error("{0}")]
    InvalidArgument(String),
    #[error(transparent)]
    Library(#[from] LibraryError),
}

impl From<FilterError> for QueryError {
    fn from(error: FilterError) -> Self {
        Self::InvalidArgument(error.to_string())
    }
}

impl QueryError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::Library(error) => error.code(),
        }
    }
}

/// How the images are ordered, as the front end writes it (`path`, `dateTaken`, `similarity`,
/// `cluster`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sort {
    Path,
    DateTaken,
    /// Near-duplicates next to each other, see [`similarity`](super::similarity). It cannot be
    /// done by the database: [`list`] does not know it, see [`Sort::sql_key`].
    Similarity,
    /// The clusters first (in the order they were made, their images by path), then the images in
    /// none, by path. A plain `ORDER BY` of the database ([`SortKey::Cluster`]): always the order
    /// of the clusters of the moment, nothing to invalidate.
    Cluster,
}

impl Sort {
    /// The order the index sorts by itself ([`list`]); `None` for [`Sort::Similarity`], served by
    /// [`similarity::list_page`](super::similarity::list_page).
    pub fn sql_key(self) -> Option<SortKey> {
        match self {
            Sort::Path => Some(SortKey::Path),
            Sort::DateTaken => Some(SortKey::DateTaken),
            Sort::Cluster => Some(SortKey::Cluster),
            Sort::Similarity => None,
        }
    }
}

/// An image as the front end gets it: the index row plus a ready-to-use thumbnail path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageView {
    #[serde(flatten)]
    pub record: ImageRecord,
    /// Absolute path of the thumbnail file (to give to `convertFileSrc`), `None` when the image
    /// has no thumbnail.
    pub thumbnail_path: Option<String>,
    /// Modification time of the file as the index recorded it, in milliseconds since the Unix
    /// epoch (the index keeps nanoseconds, which do not fit a JavaScript number).
    pub modified_ms: i64,
}

/// The absolute path of a thumbnail, or `None` when `name` is absent or is not exactly the name
/// of a stored thumbnail (`<32 hex>.jpg`): a name that could point outside `thumbnails_dir`
/// never produces a path, whatever the index says.
pub fn thumbnail_path(thumbnails_dir: &Path, name: Option<&str>) -> Option<String> {
    let name = name.filter(|name| thumbnail::is_thumbnail_file_name(name))?;
    thumbnails_dir.join(name).to_str().map(str::to_owned)
}

/// An image reduced to what a selection needs: its id and its size.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub id: i64,
    /// Size of the file in bytes, as the index recorded it.
    pub size: u64,
}

impl From<(i64, u64)> for ImageRef {
    fn from((id, size): (i64, u64)) -> Self {
        Self { id, size }
    }
}

/// The most copies [`identical`] (and so `library_identical`) returns: an image that has more
/// byte-identical copies than this is shown the first ones, by path.
pub const MAX_IDENTICAL: u64 = index::MAX_IDENTICAL;

/// Another image whose file is byte for byte the same as the one asked about: what the panel needs
/// to name it, `{ id, path }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdenticalImage {
    pub id: i64,
    /// The path as the index recorded it.
    pub path: String,
}

impl From<(i64, String)> for IdenticalImage {
    fn from((id, path): (i64, String)) -> Self {
        Self { id, path }
    }
}

pub(super) fn view(record: ImageRecord, thumbnails_dir: &Path) -> ImageView {
    let thumbnail_path = thumbnail_path(thumbnails_dir, record.thumbnail.as_deref());
    let modified_ms = record.mtime_ns.div_euclid(1_000_000);
    ImageView {
        record,
        thumbnail_path,
        modified_ms,
    }
}

/// The filter a command received, checked: none (or an empty one) keeps every image, a filter that
/// is not valid is an `invalid_argument` error (see [`ImageFilter::check`]).
pub fn parse_filter(filter: Option<&ImageFilter>) -> Result<CheckedFilter, QueryError> {
    Ok(filter
        .map(ImageFilter::check)
        .transpose()?
        .unwrap_or_default())
}

/// Row counts of the images that pass `filter` and the size of the whole library (see [`Stats`]);
/// all zero when there is no index.
pub fn stats(cache_dir: &Path, filter: &CheckedFilter) -> Result<Stats, LibraryError> {
    match IndexStore::open_read_only(cache_dir)? {
        Some(index) => index.stats(filter),
        None => Ok(Stats::default()),
    }
}

/// The extensions of the visible images with their number of images, by extension (lower case,
/// without the dot); empty when there is no index. The whole library, whatever filter the front
/// end shows.
pub fn extensions(cache_dir: &Path) -> Result<Vec<ExtensionCount>, LibraryError> {
    match IndexStore::open_read_only(cache_dir)? {
        Some(index) => index.extension_counts(),
        None => Ok(Vec::new()),
    }
}

/// A page of the images that pass `filter`: `limit` (at most [`MAX_PAGE_SIZE`]) images after the
/// first `offset` of the filtered order, in the given order. Empty when there is no index.
pub fn list(
    cache_dir: &Path,
    thumbnails_dir: &Path,
    sort: SortKey,
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
) -> Result<Vec<ImageView>, LibraryError> {
    let Some(index) = IndexStore::open_read_only(cache_dir)? else {
        return Ok(Vec::new());
    };
    let records = index.list_matching(sort, filter, offset, limit.min(MAX_PAGE_SIZE))?;
    Ok(records
        .into_iter()
        .map(|record| view(record, thumbnails_dir))
        .collect())
}

/// The ids (with the sizes) of `limit` (at most [`MAX_IDS_PAGE`]) images after the first `offset`,
/// in the order of [`list`] (same `filter`): what a selection range needs, without the records.
/// Empty past the end and when there is no index. Not meant for [`Sort::Similarity`], see
/// [`similarity::list_ids`](super::similarity::list_ids).
pub fn ids(
    cache_dir: &Path,
    sort: SortKey,
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
) -> Result<Vec<ImageRef>, LibraryError> {
    let Some(index) = IndexStore::open_read_only(cache_dir)? else {
        return Ok(Vec::new());
    };
    Ok(index
        .list_sizes_matching(sort, filter, offset, limit.min(MAX_IDS_PAGE))?
        .into_iter()
        .map(ImageRef::from)
        .collect())
}

/// One image by id; `None` when there is no such image or no index.
pub fn get(
    cache_dir: &Path,
    thumbnails_dir: &Path,
    id: i64,
) -> Result<Option<ImageView>, LibraryError> {
    let Some(index) = IndexStore::open_read_only(cache_dir)? else {
        return Ok(None);
    };
    Ok(index.get(id)?.map(|record| view(record, thumbnails_dir)))
}

/// The position (0-based) of an image in the order of [`list`] (same `filter`), the `offset` at
/// which `list` returns it; `None` when there is no such image, when it does not pass the filter,
/// or when there is no index. Not meant for [`Sort::Similarity`], see
/// [`similarity::position`](super::similarity::position).
pub fn position(
    cache_dir: &Path,
    sort: SortKey,
    filter: &CheckedFilter,
    id: i64,
) -> Result<Option<u64>, LibraryError> {
    match IndexStore::open_read_only(cache_dir)? {
        Some(index) => index.position_matching(sort, filter, id),
        None => Ok(None),
    }
}

/// The **other** visible images that are byte for byte the same file as the image `id` (same
/// content hash, see [`content_hash`](super::content_hash)), by path then id, at most
/// [`MAX_IDENTICAL`]. Empty when the image is unknown, removed from the session, has no content
/// hash yet (a scan has not reached it, or could not read it), or when there is no index.
pub fn identical(cache_dir: &Path, id: i64) -> Result<Vec<IdenticalImage>, LibraryError> {
    let Some(index) = IndexStore::open_read_only(cache_dir)? else {
        return Ok(Vec::new());
    };
    Ok(index
        .identical_to(id, MAX_IDENTICAL)?
        .into_iter()
        .map(IdenticalImage::from)
        .collect())
}

/// A Hamming distance given by the front end: [`DEFAULT_MAX_DISTANCE`] when absent, 0 to
/// [`MAX_DISTANCE_LIMIT`] allowed, anything else is an `invalid_argument` error naming `name`.
pub fn parse_distance(name: &str, value: Option<i64>) -> Result<u32, QueryError> {
    match value {
        None => Ok(DEFAULT_MAX_DISTANCE),
        Some(value) => u32::try_from(value)
            .ok()
            .filter(|value| *value <= MAX_DISTANCE_LIMIT)
            .ok_or_else(|| {
                QueryError::InvalidArgument(format!(
                    "{name} must be between 0 and {MAX_DISTANCE_LIMIT}, got {value}"
                ))
            }),
    }
}

/// The groups of duplicate images (ids, see [`hash::group_duplicates`]), comparing the hashes
/// with a Hamming distance of at most `max_distance` ([`DEFAULT_MAX_DISTANCE`] by default, 0 to
/// [`MAX_DISTANCE_LIMIT`] allowed, anything else is an `invalid_argument` error). Empty when
/// there is no index.
pub fn duplicate_groups(
    cache_dir: &Path,
    max_distance: Option<i64>,
) -> Result<Vec<Vec<i64>>, QueryError> {
    let max_distance = parse_distance("maxDistance", max_distance)?;
    let Some(index) = IndexStore::open_read_only(cache_dir)? else {
        return Ok(Vec::new());
    };
    Ok(hash::group_duplicates(&index.all_hashes()?, max_distance))
}

#[cfg(test)]
mod tests;
