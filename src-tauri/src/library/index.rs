//! The index database: one row per image, in `<session>/cache/index.db` (SQLite, WAL mode).
//!
//! The schema is versioned with `PRAGMA user_version`; opening a database applies the missing
//! migrations in order and refuses one written by a newer version. A store owns its connection:
//! [`IndexStore::close`] (or dropping the store) releases every file handle, so the session
//! directory can be deleted afterwards. In WAL mode the `-wal` and `-shm` files are removed when
//! the last connection closes.
//!
//! Types stored as SQLite integers (signed 64 bits): `size` and `mtime_ns` as is, `dhash` as the
//! `u64` bit pattern reinterpreted as `i64`. `date_taken` is text as produced by
//! [`exif`](super::exif), so it sorts chronologically.
//!
//! Since schema version 2 the index also holds the clusters the user made (see [`clusters`]): the
//! tables `clusters` and `cluster_members` (keyed by the image **path**, so a cluster survives a
//! rescan and the re-indexing of a changed file). Every read joins them to the images, so a row
//! carries its cluster and the `cluster` sort is a plain `ORDER BY`.
//!
//! Since schema version 3 the index also holds the images the user removed from the session (see
//! [`exclusions`]): the table `excluded_paths`, keyed by path like the clusters. The rows of those
//! images stay in `images` (the scan keeps working on them, an undo needs them), but **every read
//! goes through [`VISIBLE_IMAGES`]**, so they are in no list, count, order, cluster or hash group.
//! The only reads that see them are the ones of the scan pipeline ([`IndexStore::existing`],
//! [`IndexStore::thumbnail_names`]) and the writes.
//!
//! Since schema version 4 every row may carry the SHA-256 of the bytes of its file, `content_hash`
//! (see [`content_hash`](super::content_hash)): a nullable column, filled by the scan, that
//! [`IndexStore::identical_to`] reads to find the visible copies that are byte for byte identical.
//! It is not part of [`ImageData`]: the pipeline writes it with
//! [`IndexStore::upsert_with_content_hash`] or [`IndexStore::set_content_hash`], and no list needs it.
//!
//! Since schema version 5 every row carries the folded file name `name_key` and the folded extension
//! `extension` (see [`filter`]), derived from its path by [`IndexStore::upsert`] and, for the rows
//! that exist when an older index is migrated, by the migration itself. They are what the filter of
//! the library ([`ImageFilter`]) matches names and extensions on; every read that follows a filter
//! ([`IndexStore::list_matching`], [`IndexStore::position_matching`], [`IndexStore::list_sizes_matching`],
//! [`IndexStore::stats`], [`IndexStore::matching_ids`]) puts the condition of the same
//! [`CheckedFilter`] in the `WHERE` of the same [`FROM_IMAGES`].
//!
//! An image whose file was moved to the Recycle Bin (see [`deletion`](super::deletion)) is forgotten
//! for good by [`IndexStore::purge_paths`] (see [`purge`]): its row, its cluster membership and its
//! exclusion all go, by path.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::ops::Deref;
use std::path::{Path, PathBuf};

use rusqlite::types::Value;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, params, params_from_iter};
use serde::{Serialize, Serializer};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use super::error::LibraryError;

mod clusters;
mod exclusions;
mod filter;
mod purge;

pub use clusters::ClusterInfo;
pub use exclusions::Removal;
pub use filter::{
    CheckedFilter, DateTaken, FilterError, ImageFilter, MAX_EXTENSION_CHARS, MAX_EXTENSIONS,
    MAX_NAME_PATTERN_CHARS,
};
pub use purge::PurgedRow;

/// Current schema version (`PRAGMA user_version`).
pub const SCHEMA_VERSION: i64 = 5;
/// Name of the database file inside the session cache directory.
pub const INDEX_FILE_NAME: &str = "index.db";

/// Migration `n` upgrades a database from version `n` to version `n + 1`.
const MIGRATIONS: [&str; 5] = [
    "
    CREATE TABLE images (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        path         TEXT    NOT NULL UNIQUE,
        size         INTEGER NOT NULL,
        mtime_ns     INTEGER NOT NULL,
        width        INTEGER,
        height       INTEGER,
        format       TEXT,
        date_taken   TEXT,
        camera_make  TEXT,
        camera_model TEXT,
        orientation  INTEGER,
        thumbnail    TEXT,
        dhash        INTEGER,
        error        TEXT,
        scanned_at   TEXT    NOT NULL
    );
    CREATE INDEX images_date_taken ON images (date_taken);
",
    "
    CREATE TABLE clusters (
        id   INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT
    );
    CREATE TABLE cluster_members (
        path       TEXT    NOT NULL PRIMARY KEY,
        cluster_id INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX cluster_members_cluster ON cluster_members (cluster_id);
",
    "
    CREATE TABLE removals (
        id INTEGER PRIMARY KEY AUTOINCREMENT
    );
    CREATE TABLE excluded_paths (
        path    TEXT    NOT NULL PRIMARY KEY,
        removal INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX excluded_paths_removal ON excluded_paths (removal);
",
    "
    ALTER TABLE images ADD COLUMN content_hash TEXT;
    CREATE INDEX images_content_hash ON images (content_hash);
",
    // The two columns are filled for the existing rows by `fill_name_columns`, in the same
    // transaction (SQL cannot fold a file name the way Rust does).
    "
    ALTER TABLE images ADD COLUMN name_key TEXT;
    ALTER TABLE images ADD COLUMN extension TEXT;
",
];

/// The version whose migration is followed by [`IndexStore::fill_name_columns`].
const NAME_COLUMNS_VERSION: usize = 5;

/// How many rows the migration to version 5 reads and updates at a time.
const BACKFILL_CHUNK: i64 = 5000;

/// The most copies [`IndexStore::identical_to`] (and so `library_identical`) returns; a bigger
/// `limit` is lowered to this.
pub const MAX_IDENTICAL: u64 = 100;

/// How many ids [`IndexStore::get_many`] puts in one `IN (...)` (far under the SQLite limit of
/// bound parameters).
const IDS_PER_QUERY: usize = 500;

/// The `ORDER BY` of [`SortKey::Path`]: case-insensitive path, then id. The similarity order
/// ([`IndexStore::similarity_rows`]) ranks the images with the same clause. Names the columns of
/// `images` (alias `i`) because the reads join the cluster tables.
const PATH_ORDER: &str = "i.path COLLATE NOCASE, i.id";

/// The text of [`VISIBLE_IMAGES`], a macro only so that `concat!` can build [`FROM_IMAGES`] from it.
macro_rules! visible_images {
    () => {
        "(SELECT * FROM images WHERE NOT EXISTS ( \
             SELECT 1 FROM excluded_paths AS x WHERE x.path = images.path))"
    };
}

/// The images of the session: the rows of `images` whose path the user did not remove (see
/// [`exclusions`]). A subquery to use as `{VISIBLE_IMAGES} AS i` wherever a read would say
/// `images AS i`: it is the one place that spells the filter, so no read can forget it. (The scan
/// pipeline reads `images` itself: it must see every row.)
const VISIBLE_IMAGES: &str = visible_images!();

/// What every read selects from: a visible image with its cluster, if any. An image is in at most
/// one cluster (`cluster_members.path` is the primary key), so the joins never repeat a row.
const FROM_IMAGES: &str = concat!(
    visible_images!(),
    " AS i \
     LEFT JOIN cluster_members AS m ON m.path = i.path \
     LEFT JOIN clusters AS c ON c.id = m.cluster_id"
);

const COLUMNS: &str = "i.id, i.path, i.size, i.mtime_ns, i.width, i.height, i.format, \
                       i.date_taken, i.camera_make, i.camera_model, i.orientation, i.thumbnail, \
                       i.dhash, i.error, i.scanned_at, c.id, c.name";

/// The path of the index file for a session cache directory.
pub fn index_path(cache_dir: &Path) -> PathBuf {
    cache_dir.join(INDEX_FILE_NAME)
}

/// What the index records about one image (everything but its id and scan time).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageData {
    /// The path as found by the scan (unique).
    pub path: String,
    /// Size in bytes.
    pub size: u64,
    /// Modification time, nanoseconds since the Unix epoch (not serialised: it does not fit a
    /// JavaScript number).
    #[serde(skip)]
    pub mtime_ns: i64,
    /// Pixel size after the EXIF orientation is applied (what the user sees).
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// `jpeg`, `png`, `webp` or `tiff`.
    pub format: Option<String>,
    /// See [`ExifInfo::date_taken`](super::exif::ExifInfo::date_taken).
    pub date_taken: Option<String>,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    /// EXIF orientation, 1 to 8.
    pub orientation: Option<u8>,
    /// File name of the thumbnail in the session thumbnails folder.
    pub thumbnail: Option<String>,
    /// Perceptual hash (serialised as 16 hexadecimal digits: it does not fit a JavaScript
    /// number).
    #[serde(serialize_with = "serialize_hash")]
    pub dhash: Option<u64>,
    /// `<code>: <message>` when the image could not be processed, see
    /// [`ImageError::to_record`](super::error::ImageError::to_record).
    pub error: Option<String>,
}

fn serialize_hash<S: Serializer>(hash: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error> {
    match hash {
        Some(hash) => serializer.serialize_str(&format!("{hash:016x}")),
        None => serializer.serialize_none(),
    }
}

/// A row of the index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRecord {
    pub id: i64,
    #[serde(flatten)]
    pub data: ImageData,
    /// When the row was last computed, RFC 3339 UTC.
    pub scanned_at: String,
    /// The cluster the image is in (its id doubles as the number shown for an unnamed cluster),
    /// `None` for an image that is in none.
    pub cluster_id: Option<i64>,
    /// The name the user gave to that cluster, `None` while it has none (and without a cluster).
    pub cluster_name: Option<String>,
}

impl Deref for ImageRecord {
    type Target = ImageData;

    fn deref(&self) -> &ImageData {
        &self.data
    }
}

/// How `list` orders the rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortKey {
    /// By path, case-insensitive.
    Path,
    /// By date taken, oldest first, images without a date last; ties by path.
    DateTaken,
    /// The clusters first, in the order they were created, their images by path; then the images
    /// that are in none, by path.
    Cluster,
}

impl SortKey {
    /// The `ORDER BY` clause of the order. The only place that spells it: [`IndexStore::list`] and
    /// [`IndexStore::position`] both use it, so a position is always the index of the image in the
    /// pages.
    fn order_by(self) -> String {
        match self {
            SortKey::Path => PATH_ORDER.to_string(),
            SortKey::DateTaken => format!("i.date_taken IS NULL, i.date_taken, {PATH_ORDER}"),
            SortKey::Cluster => format!("c.id IS NULL, c.id, {PATH_ORDER}"),
        }
    }
}

/// Row counts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub total: u64,
    /// Rows with an error.
    pub failed: u64,
    /// Rows with a perceptual hash.
    pub hashed: u64,
}

/// What `library_stats` answers (serialised camelCase): the counts of the images that pass the
/// filter of the request (all of them without one) and the size of the whole library.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    /// Images that pass the filter: the length of the order the front end shows.
    pub total: u64,
    /// Of those, the ones with an error.
    pub failed: u64,
    /// Of those, the ones with a perceptual hash.
    pub hashed: u64,
    /// Images of the whole library (the removed ones are not counted), whatever the filter:
    /// `total` is "N" and this is "M" of "N of M".
    pub library_total: u64,
}

/// One extension of the library and how many visible images have it, as `library_extensions`
/// answers (serialised camelCase).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionCount {
    /// Lower case, without the dot (`jpg`).
    pub extension: String,
    pub count: u64,
}

/// What the incremental scan needs to know about an existing row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExistingRow {
    pub id: i64,
    pub size: u64,
    pub mtime_ns: i64,
    pub thumbnail: Option<String>,
    /// The row has a content hash (the hash itself is not needed to decide).
    pub has_content_hash: bool,
}

/// The index database.
#[derive(Debug)]
pub struct IndexStore {
    conn: Connection,
}

impl IndexStore {
    /// Opens (creating it, and its folder, when needed) the index of a session cache directory.
    pub fn open_in(cache_dir: &Path) -> Result<Self, LibraryError> {
        fs::create_dir_all(cache_dir).map_err(|error| {
            LibraryError::io(format!("cannot create {}", cache_dir.display()), &error)
        })?;
        Self::open(&index_path(cache_dir))
    }

    /// Opens (creating it when needed) the database file and migrates it to [`SCHEMA_VERSION`].
    pub fn open(path: &Path) -> Result<Self, LibraryError> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get::<_, String>(0))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let store = Self { conn };
        store.migrate()?;
        Ok(store)
    }

    /// Opens the index of a session cache directory for reading only, for the short-lived
    /// connections of the queries (they work while a scan writes, thanks to the WAL mode).
    ///
    /// Never creates anything: returns `None` when there is no index file yet, and also when the
    /// file is not at the current schema version yet (empty file just created by a scan that is
    /// starting, or an older schema that the next scan will migrate), so that such an index reads
    /// as empty. A newer schema is an error.
    pub fn open_read_only(cache_dir: &Path) -> Result<Option<Self>, LibraryError> {
        let path = index_path(cache_dir);
        if !path.is_file() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let store = Self { conn };
        let found = store.schema_version()?;
        if found > SCHEMA_VERSION {
            return Err(LibraryError::SchemaTooNew {
                found,
                supported: SCHEMA_VERSION,
            });
        }
        Ok((found == SCHEMA_VERSION).then_some(store))
    }

    /// Opens the index of a session cache directory for writing the clusters (see
    /// [`create_cluster`](Self::create_cluster)), next to a scan that may be writing: the busy
    /// timeout makes a write wait for the batch in progress.
    ///
    /// Never creates or migrates anything: returns `None` when there is no index file yet, and when
    /// the file is not at the current schema version yet (a scan that is starting migrates it; until
    /// then it reads as empty, as for [`open_read_only`](Self::open_read_only)). A newer schema is
    /// an error. The caller holds the read side of the query gate while the store is open, like a
    /// query.
    pub fn open_for_write(cache_dir: &Path) -> Result<Option<Self>, LibraryError> {
        let path = index_path(cache_dir);
        if !path.is_file() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let store = Self { conn };
        let found = store.schema_version()?;
        if found > SCHEMA_VERSION {
            return Err(LibraryError::SchemaTooNew {
                found,
                supported: SCHEMA_VERSION,
            });
        }
        Ok((found == SCHEMA_VERSION).then_some(store))
    }

    fn migrate(&self) -> Result<(), LibraryError> {
        let found = self.schema_version()?;
        if found > SCHEMA_VERSION {
            return Err(LibraryError::SchemaTooNew {
                found,
                supported: SCHEMA_VERSION,
            });
        }
        for (from, migration) in MIGRATIONS.iter().enumerate().skip(found as usize) {
            let version = from + 1;
            let result = (|| -> Result<(), LibraryError> {
                self.conn.execute_batch(&format!("BEGIN;\n{migration}"))?;
                if version == NAME_COLUMNS_VERSION {
                    self.fill_name_columns()?;
                }
                self.conn
                    .execute_batch(&format!("PRAGMA user_version = {version};\nCOMMIT;"))?;
                Ok(())
            })();
            if result.is_err() {
                // Leave the file at the version it had: nothing of this migration stays.
                let _ = self.conn.execute_batch("ROLLBACK");
            }
            result?;
        }
        Ok(())
    }

    /// Gives every existing row its `name_key` and `extension` (the migration to version 5), from
    /// its path, a chunk of rows at a time. Nothing else of the rows changes, so no thumbnail, hash
    /// or scan time is recomputed.
    fn fill_name_columns(&self) -> Result<(), LibraryError> {
        let mut after = 0i64;
        loop {
            let rows: Vec<(i64, String)> = self
                .conn
                .prepare_cached("SELECT id, path FROM images WHERE id > ?1 ORDER BY id LIMIT ?2")?
                .query_map(params![after, BACKFILL_CHUNK], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?
                .collect::<Result<_, _>>()?;
            let Some((last, _)) = rows.last() else {
                return Ok(());
            };
            after = *last;
            let mut update = self
                .conn
                .prepare_cached("UPDATE images SET name_key = ?1, extension = ?2 WHERE id = ?3")?;
            for (id, path) in &rows {
                let (name_key, extension) = filter::file_name_parts(path);
                update.execute(params![name_key, extension, id])?;
            }
        }
    }

    /// The schema version of the open database.
    pub fn schema_version(&self) -> Result<i64, LibraryError> {
        Ok(self
            .conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }

    /// Closes the database, releasing every file handle. Dropping the store does the same but
    /// cannot report a failure.
    pub fn close(self) -> Result<(), LibraryError> {
        self.conn.close().map_err(|(_, error)| error.into())
    }

    /// Runs `work` in one transaction: committed when it succeeds, rolled back when it fails.
    pub fn transaction<T>(
        &mut self,
        work: impl FnOnce(&Self) -> Result<T, LibraryError>,
    ) -> Result<T, LibraryError> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        match work(self) {
            Ok(value) => {
                self.conn.execute_batch("COMMIT")?;
                Ok(value)
            }
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    /// Inserts the image, or replaces the row with the same path (keeping its id), with no content
    /// hash (see [`upsert_with_content_hash`](Self::upsert_with_content_hash)). Returns the id.
    pub fn upsert(&self, image: &ImageData) -> Result<i64, LibraryError> {
        self.upsert_with_content_hash(image, None)
    }

    /// [`upsert`](Self::upsert) with the content hash of the file (64 lower-case hexadecimal
    /// characters, see [`content_hash`](super::content_hash)): a replaced row **takes** it, `None`
    /// included, since a row that is recomputed describes another version of the file.
    pub fn upsert_with_content_hash(
        &self,
        image: &ImageData,
        content_hash: Option<&str>,
    ) -> Result<i64, LibraryError> {
        let scanned_at = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .unwrap_or_default();
        let (name_key, extension) = filter::file_name_parts(&image.path);
        let mut statement = self.conn.prepare_cached(
            "INSERT INTO images (path, size, mtime_ns, width, height, format, date_taken,                  camera_make, camera_model, orientation, thumbnail, dhash, error, scanned_at,                  content_hash, name_key, extension)              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)              ON CONFLICT(path) DO UPDATE SET                  size = excluded.size, mtime_ns = excluded.mtime_ns, width = excluded.width,                  height = excluded.height, format = excluded.format,                  date_taken = excluded.date_taken, camera_make = excluded.camera_make,                  camera_model = excluded.camera_model, orientation = excluded.orientation,                  thumbnail = excluded.thumbnail, dhash = excluded.dhash,                  error = excluded.error, scanned_at = excluded.scanned_at,                  content_hash = excluded.content_hash, name_key = excluded.name_key,                  extension = excluded.extension              RETURNING id",
        )?;
        let id = statement.query_row(
            params![
                image.path,
                image.size as i64,
                image.mtime_ns,
                image.width,
                image.height,
                image.format,
                image.date_taken,
                image.camera_make,
                image.camera_model,
                image.orientation,
                image.thumbnail,
                image.dhash.map(|hash| hash as i64),
                image.error,
                scanned_at,
                content_hash,
                name_key,
                extension,
            ],
            |row| row.get(0),
        )?;
        Ok(id)
    }

    /// Records the content hash of the row at `path`, **only if** that row still has this `size`
    /// and `mtime_ns` (the file the hash was computed from): the scan uses it to give a hash to a
    /// row it otherwise keeps as it is. Returns whether a row was updated.
    pub fn set_content_hash(
        &self,
        path: &str,
        size: u64,
        mtime_ns: i64,
        content_hash: &str,
    ) -> Result<bool, LibraryError> {
        let mut statement = self.conn.prepare_cached(
            "UPDATE images SET content_hash = ?1 WHERE path = ?2 AND size = ?3 AND mtime_ns = ?4",
        )?;
        Ok(statement.execute(params![content_hash, path, size as i64, mtime_ns])? > 0)
    }

    /// The `(id, path)` of the **other** visible images whose file has the same content hash as
    /// the image `id`, by path (case-insensitive) then id, at most `limit` (lowered to
    /// [`MAX_IDENTICAL`]). Empty when the image is unknown, removed from the session, or has no
    /// content hash yet; the image itself is never in the answer.
    ///
    /// One statement, so one snapshot; both sides read [`VISIBLE_IMAGES`], so a removed copy is
    /// not counted (and counts again after an undo); the lookup goes through `images_content_hash`.
    pub fn identical_to(&self, id: i64, limit: u64) -> Result<Vec<(i64, String)>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.id, i.path              FROM {VISIBLE_IMAGES} AS t              JOIN {VISIBLE_IMAGES} AS i ON i.content_hash = t.content_hash AND i.id <> t.id              WHERE t.id = ?1 AND t.content_hash IS NOT NULL              ORDER BY {PATH_ORDER} LIMIT ?2"
        ))?;
        let rows = statement.query_map(
            params![
                id,
                i64::try_from(limit.min(MAX_IDENTICAL)).unwrap_or(i64::MAX)
            ],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The content hash of the row at `path`, hidden or not (what the tests of the scan compare).
    #[cfg(test)]
    pub(crate) fn content_hash_of(&self, path: &str) -> Result<Option<String>, LibraryError> {
        Ok(self.conn.query_row(
            "SELECT content_hash FROM images WHERE path = ?1",
            [path],
            |row| row.get(0),
        )?)
    }

    /// The row with this id.
    pub fn get(&self, id: i64) -> Result<Option<ImageRecord>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM {FROM_IMAGES} WHERE i.id = ?1"
        ))?;
        Ok(statement.query_row([id], read_record).optional()?)
    }

    /// The row with this path.
    pub fn get_by_path(&self, path: &str) -> Result<Option<ImageRecord>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM {FROM_IMAGES} WHERE i.path = ?1"
        ))?;
        Ok(statement.query_row([path], read_record).optional()?)
    }

    /// A page of rows: `limit` rows after the first `offset`, in the given order (of the whole
    /// library, see [`list_matching`](Self::list_matching) to filter it).
    pub fn list(
        &self,
        sort: SortKey,
        offset: u64,
        limit: u64,
    ) -> Result<Vec<ImageRecord>, LibraryError> {
        self.list_matching(sort, &CheckedFilter::none(), offset, limit)
    }

    /// [`list`](Self::list) of the images that pass `filter`: `offset` counts the images of the
    /// filtered order, so the pages of a filtered library are the pages of a smaller library.
    pub fn list_matching(
        &self,
        sort: SortKey,
        filter: &CheckedFilter,
        offset: u64,
        limit: u64,
    ) -> Result<Vec<ImageRecord>, LibraryError> {
        let order = sort.order_by();
        let condition = filter.condition();
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT {COLUMNS} FROM {FROM_IMAGES} WHERE {condition} ORDER BY {order} LIMIT ? OFFSET ?"
        ))?;
        let rows = statement.query_map(
            params_from_iter(filter.bind(page_values(offset, limit))),
            read_record,
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The `(id, size)` of `limit` rows after the first `offset`, in the order of
    /// [`list`](Self::list) (the very same `ORDER BY`).
    pub fn list_sizes(
        &self,
        sort: SortKey,
        offset: u64,
        limit: u64,
    ) -> Result<Vec<(i64, u64)>, LibraryError> {
        self.list_sizes_matching(sort, &CheckedFilter::none(), offset, limit)
    }

    /// [`list_sizes`](Self::list_sizes) of the images that pass `filter`, in the order of
    /// [`list_matching`](Self::list_matching) (the same condition, the same `ORDER BY`).
    pub fn list_sizes_matching(
        &self,
        sort: SortKey,
        filter: &CheckedFilter,
        offset: u64,
        limit: u64,
    ) -> Result<Vec<(i64, u64)>, LibraryError> {
        let order = sort.order_by();
        let condition = filter.condition();
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.id, i.size FROM {FROM_IMAGES} WHERE {condition} ORDER BY {order} LIMIT ? OFFSET ?"
        ))?;
        let rows = statement.query_map(
            params_from_iter(filter.bind(page_values(offset, limit))),
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)? as u64)),
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The ids of the visible images that pass `filter`, in no particular order: what the
    /// similarity order is cut with (it is made for the whole library and cannot be filtered by
    /// the database).
    pub fn matching_ids(&self, filter: &CheckedFilter) -> Result<HashSet<i64>, LibraryError> {
        let condition = filter.condition();
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.id FROM {VISIBLE_IMAGES} AS i WHERE {condition}"
        ))?;
        let rows = statement.query_map(params_from_iter(filter.bind([])), |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The visible extensions with their number of images, by extension (a stable order); the
    /// images without an extension are not listed (no filter can ask for them).
    pub fn extension_counts(&self) -> Result<Vec<ExtensionCount>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.extension, COUNT(*) FROM {VISIBLE_IMAGES} AS i \
             WHERE i.extension IS NOT NULL GROUP BY i.extension ORDER BY i.extension"
        ))?;
        let rows = statement.query_map([], |row| {
            Ok(ExtensionCount {
                extension: row.get(0)?,
                count: row.get::<_, i64>(1)? as u64,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The `(id, size)` of the rows with these ids, in the order of `ids` (expected to be
    /// distinct: a repeated id gives its row once); ids that have no row any more are skipped.
    /// Reads by chunks of [`IDS_PER_QUERY`].
    pub fn sizes_of(&self, ids: &[i64]) -> Result<Vec<(i64, u64)>, LibraryError> {
        let mut found: HashMap<i64, u64> = HashMap::with_capacity(ids.len());
        for chunk in ids.chunks(IDS_PER_QUERY) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let mut statement = self.conn.prepare(&format!(
                "SELECT i.id, i.size FROM {VISIBLE_IMAGES} AS i WHERE i.id IN ({placeholders})"
            ))?;
            let rows = statement.query_map(rusqlite::params_from_iter(chunk), |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)? as u64))
            })?;
            for row in rows {
                let (id, size) = row?;
                found.insert(id, size);
            }
        }
        Ok(ids
            .iter()
            .filter_map(|id| found.remove(id).map(|size| (*id, size)))
            .collect())
    }

    /// The content hash (see [`content_hash`](super::content_hash)) of the visible rows with these
    /// ids that have one; an id with no row, a removed one, or a row not hashed yet is absent from
    /// the map. Reads by chunks of [`IDS_PER_QUERY`]. What the transfer plan compares with the
    /// files it finds in the destination.
    pub fn content_hashes_of(&self, ids: &[i64]) -> Result<HashMap<i64, String>, LibraryError> {
        let mut found: HashMap<i64, String> = HashMap::with_capacity(ids.len());
        for chunk in ids.chunks(IDS_PER_QUERY) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let mut statement = self.conn.prepare(&format!(
                "SELECT i.id, i.content_hash FROM {VISIBLE_IMAGES} AS i \
                 WHERE i.content_hash IS NOT NULL AND i.id IN ({placeholders})"
            ))?;
            let rows = statement.query_map(rusqlite::params_from_iter(chunk), |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (id, hash) = row?;
                found.insert(id, hash);
            }
        }
        Ok(found)
    }

    /// The position (0-based) of the row with this id in the order of [`list`](Self::list), that
    /// is the `offset` at which `list` returns it; `None` when there is no such row.
    ///
    /// The rows are numbered with the very `ORDER BY` of `list` (a window function), so the two
    /// cannot disagree; the cost is that of one page of `list` (the rows are sorted, there is no
    /// index on the order).
    pub fn position(&self, sort: SortKey, id: i64) -> Result<Option<u64>, LibraryError> {
        self.position_matching(sort, &CheckedFilter::none(), id)
    }

    /// [`position`](Self::position) in the order of [`list_matching`](Self::list_matching): the
    /// rows that pass `filter` are numbered, so the answer is the `offset` of the filtered pages,
    /// and `None` when the image is not there or does not pass the filter.
    pub fn position_matching(
        &self,
        sort: SortKey,
        filter: &CheckedFilter,
        id: i64,
    ) -> Result<Option<u64>, LibraryError> {
        let order = sort.order_by();
        let condition = filter.condition();
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT position FROM ( \
                 SELECT i.id AS id, ROW_NUMBER() OVER (ORDER BY {order}) - 1 AS position \
                 FROM {FROM_IMAGES} WHERE {condition} \
             ) WHERE id = ?"
        ))?;
        let position: Option<i64> = statement
            .query_row(params_from_iter(filter.bind([Value::Integer(id)])), |row| {
                row.get(0)
            })
            .optional()?;
        Ok(position.map(|position| position as u64))
    }

    /// The rows with these ids, in the order of `ids` (the ids are expected to be distinct: a
    /// repeated id gives its row once); ids that have no row any more are skipped. Reads by chunks of [`IDS_PER_QUERY`].
    pub fn get_many(&self, ids: &[i64]) -> Result<Vec<ImageRecord>, LibraryError> {
        let mut found: HashMap<i64, ImageRecord> = HashMap::with_capacity(ids.len());
        for chunk in ids.chunks(IDS_PER_QUERY) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let mut statement = self.conn.prepare(&format!(
                "SELECT {COLUMNS} FROM {FROM_IMAGES} WHERE i.id IN ({placeholders})"
            ))?;
            let rows = statement.query_map(rusqlite::params_from_iter(chunk), read_record)?;
            for record in rows {
                let record = record?;
                found.insert(record.id, record);
            }
        }
        Ok(ids.iter().filter_map(|id| found.remove(id)).collect())
    }

    /// The `(id, hash)` of every image of the session, in the order of [`SortKey::Path`] (`hash` is `None` for a
    /// row without one): the input of [`similarity::order`](super::similarity::order), which only
    /// needs the ids and the hashes, the position giving the order of the paths.
    pub fn similarity_rows(&self) -> Result<Vec<(i64, Option<u64>)>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.id, i.dhash FROM {VISIBLE_IMAGES} AS i ORDER BY {PATH_ORDER}"
        ))?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<i64>>(1)?.map(|hash| hash as u64),
            ))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Row counts of the images of the session (the removed ones are not counted).
    pub fn counts(&self) -> Result<Counts, LibraryError> {
        let counts = self.conn.query_row(
            &format!("SELECT COUNT(*), COUNT(i.error), COUNT(i.dhash) FROM {VISIBLE_IMAGES} AS i"),
            [],
            |row| {
                Ok(Counts {
                    total: row.get::<_, i64>(0)? as u64,
                    failed: row.get::<_, i64>(1)? as u64,
                    hashed: row.get::<_, i64>(2)? as u64,
                })
            },
        )?;
        Ok(counts)
    }

    /// What `library_stats` answers: the counts of the images that pass `filter` and the number
    /// of images of the whole library (the removed ones are in neither), in **one statement**, so
    /// the two are of the same moment. Without a criterion the counts are those of
    /// [`counts`](Self::counts).
    pub fn stats(&self, filter: &CheckedFilter) -> Result<Stats, LibraryError> {
        let condition = filter.condition();
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT COUNT(*), COALESCE(SUM(m), 0), COALESCE(SUM(m AND f), 0), \
                    COALESCE(SUM(m AND h), 0) \
             FROM (SELECT ({condition}) AS m, i.error IS NOT NULL AS f, \
                          i.dhash IS NOT NULL AS h \
                   FROM {VISIBLE_IMAGES} AS i)"
        ))?;
        Ok(
            statement.query_row(params_from_iter(filter.bind([])), |row| {
                Ok(Stats {
                    library_total: row.get::<_, i64>(0)? as u64,
                    total: row.get::<_, i64>(1)? as u64,
                    failed: row.get::<_, i64>(2)? as u64,
                    hashed: row.get::<_, i64>(3)? as u64,
                })
            })?,
        )
    }

    /// Number of images of the session (the removed ones are not counted).
    pub fn count(&self) -> Result<u64, LibraryError> {
        Ok(self.counts()?.total)
    }

    /// The `(id, hash)` of every hashed image of the session, ordered by id: the input of
    /// [`group_duplicates`](super::hash::group_duplicates).
    pub fn all_hashes(&self) -> Result<Vec<(i64, u64)>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.id, i.dhash FROM {VISIBLE_IMAGES} AS i WHERE i.dhash IS NOT NULL ORDER BY i.id"
        ))?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)? as u64))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// What the incremental run compares the scanned files to, by path. **Every row, the removed
    /// images included**: the scan keeps working on them (a row that is not seen would be deleted,
    /// and an undo would find nothing to bring back).
    pub fn existing(&self) -> Result<HashMap<String, ExistingRow>, LibraryError> {
        let mut statement = self.conn.prepare_cached(
            "SELECT path, id, size, mtime_ns, thumbnail, content_hash IS NOT NULL FROM images",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                ExistingRow {
                    id: row.get(1)?,
                    size: row.get::<_, i64>(2)? as u64,
                    mtime_ns: row.get(3)?,
                    thumbnail: row.get(4)?,
                    has_content_hash: row.get(5)?,
                },
            ))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The thumbnail file names referenced by the rows, the removed images included (an undo
    /// needs their thumbnails).
    pub fn thumbnail_names(&self) -> Result<HashSet<String>, LibraryError> {
        let mut statement = self
            .conn
            .prepare_cached("SELECT thumbnail FROM images WHERE thumbnail IS NOT NULL")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Deletes the rows with these ids; returns how many existed.
    pub fn delete(&self, ids: &[i64]) -> Result<u64, LibraryError> {
        let mut statement = self
            .conn
            .prepare_cached("DELETE FROM images WHERE id = ?1")?;
        let mut deleted = 0;
        for id in ids {
            deleted += statement.execute([id])? as u64;
        }
        Ok(deleted)
    }
}

/// The `LIMIT` and `OFFSET` of a page, the last two placeholders of the statements that have them.
fn page_values(offset: u64, limit: u64) -> [Value; 2] {
    [
        Value::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        Value::Integer(i64::try_from(offset).unwrap_or(i64::MAX)),
    ]
}

fn read_record(row: &Row<'_>) -> rusqlite::Result<ImageRecord> {
    Ok(ImageRecord {
        id: row.get(0)?,
        data: ImageData {
            path: row.get(1)?,
            size: row.get::<_, i64>(2)? as u64,
            mtime_ns: row.get(3)?,
            width: row.get(4)?,
            height: row.get(5)?,
            format: row.get(6)?,
            date_taken: row.get(7)?,
            camera_make: row.get(8)?,
            camera_model: row.get(9)?,
            orientation: row.get(10)?,
            thumbnail: row.get(11)?,
            dhash: row.get::<_, Option<i64>>(12)?.map(|hash| hash as u64),
            error: row.get(13)?,
        },
        scanned_at: row.get(14)?,
        cluster_id: row.get(15)?,
        cluster_name: row.get(16)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(path: &str) -> ImageData {
        ImageData {
            path: path.to_string(),
            size: 100,
            mtime_ns: 5,
            width: Some(40),
            height: Some(30),
            format: Some("jpeg".into()),
            date_taken: Some("2024-07-14T10:00:00".into()),
            camera_make: Some("Canon".into()),
            camera_model: Some("EOS".into()),
            orientation: Some(1),
            thumbnail: Some(format!("{path}.jpg")),
            dhash: Some(0xDEAD_BEEF_0000_0001),
            error: None,
        }
    }

    fn open_temp() -> (tempfile::TempDir, IndexStore) {
        let tmp = tempfile::tempdir().unwrap();
        let store = IndexStore::open_in(&tmp.path().join("cache")).unwrap();
        (tmp, store)
    }

    #[test]
    fn read_only_open_never_creates_anything() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        assert!(IndexStore::open_read_only(&cache).unwrap().is_none());
        assert!(!cache.exists());
        // An empty file (what a scan that is starting may leave) reads as "no index".
        fs::create_dir_all(&cache).unwrap();
        fs::write(index_path(&cache), b"").unwrap();
        assert!(IndexStore::open_read_only(&cache).unwrap().is_none());
    }

    #[test]
    fn read_only_open_reads_while_a_writer_is_open_and_cannot_write() {
        let (tmp, writer) = open_temp();
        writer.upsert(&image(r"C:\a.jpg")).unwrap();
        let reader = IndexStore::open_read_only(&tmp.path().join("cache"))
            .unwrap()
            .unwrap();
        assert_eq!(reader.count().unwrap(), 1);
        assert!(reader.upsert(&image(r"C:\b.jpg")).is_err());
        reader.close().unwrap();
        writer.close().unwrap();
        // Everything is released: the folder can be deleted.
        fs::remove_dir_all(tmp.path().join("cache")).unwrap();
    }

    #[test]
    fn read_only_open_refuses_a_newer_schema() {
        let (tmp, store) = open_temp();
        store.conn.pragma_update(None, "user_version", 99).unwrap();
        store.close().unwrap();
        let error = IndexStore::open_read_only(&tmp.path().join("cache")).unwrap_err();
        assert_eq!(error.code(), "index_schema_too_new");
    }

    #[test]
    fn creates_the_file_in_a_new_folder_at_the_current_schema_version() {
        let (tmp, store) = open_temp();
        assert!(tmp.path().join("cache").join("index.db").is_file());
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        assert_eq!(store.count().unwrap(), 0);
    }

    #[test]
    fn reopening_keeps_the_data_and_the_version() {
        let (tmp, store) = open_temp();
        let id = store.upsert(&image(r"C:\a.jpg")).unwrap();
        store.close().unwrap();
        let store = IndexStore::open_in(&tmp.path().join("cache")).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        assert_eq!(store.get(id).unwrap().unwrap().path, r"C:\a.jpg");
    }

    #[test]
    fn a_newer_schema_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("index.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "user_version", 99).unwrap();
        }
        let error = IndexStore::open(&path).unwrap_err();
        assert_eq!(
            error,
            LibraryError::SchemaTooNew {
                found: 99,
                supported: SCHEMA_VERSION
            }
        );
        assert_eq!(error.code(), "index_schema_too_new");
    }

    #[test]
    fn a_database_without_a_version_is_migrated() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("index.db");
        // An empty file created by someone else: version 0, no table.
        Connection::open(&path).unwrap().close().unwrap();
        let store = IndexStore::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        store.upsert(&image("a")).unwrap();
    }

    #[test]
    fn a_file_that_is_not_a_database_is_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("index.db");
        fs::write(
            &path,
            b"this is definitely not a sqlite database, just text",
        )
        .unwrap();
        assert_eq!(
            IndexStore::open(&path).unwrap_err().code(),
            "index_database"
        );
    }

    #[test]
    fn upsert_stores_every_field_and_replaces_by_path_keeping_the_id() {
        let (_tmp, store) = open_temp();
        let first = image(r"C:\a.jpg");
        let id = store.upsert(&first).unwrap();
        let record = store.get(id).unwrap().unwrap();
        assert_eq!(record.id, id);
        assert_eq!(record.data, first);
        assert_eq!(record.dhash, Some(0xDEAD_BEEF_0000_0001));
        assert!(record.scanned_at.ends_with('Z'));

        let mut changed = first.clone();
        changed.size = 200;
        changed.dhash = None;
        changed.error = Some("decode: broken".into());
        assert_eq!(store.upsert(&changed).unwrap(), id);
        assert_eq!(store.count().unwrap(), 1);
        assert_eq!(
            store.get_by_path(r"C:\a.jpg").unwrap().unwrap().data,
            changed
        );
        assert!(store.get(id + 1000).unwrap().is_none());
        assert!(store.get_by_path("nope").unwrap().is_none());
    }

    #[test]
    fn ids_are_not_reused_after_a_delete() {
        let (_tmp, store) = open_temp();
        let first = store.upsert(&image("a")).unwrap();
        assert_eq!(store.delete(&[first]).unwrap(), 1);
        assert_eq!(store.delete(&[first]).unwrap(), 0);
        assert!(store.upsert(&image("b")).unwrap() > first);
    }

    #[test]
    fn lists_pages_ordered_by_path_ignoring_case() {
        let (_tmp, store) = open_temp();
        for path in ["c.jpg", "B.jpg", "a.jpg", "D.jpg", "e.jpg"] {
            store.upsert(&image(path)).unwrap();
        }
        let page = |offset, limit| -> Vec<String> {
            store
                .list(SortKey::Path, offset, limit)
                .unwrap()
                .into_iter()
                .map(|record| record.data.path)
                .collect()
        };
        assert_eq!(page(0, 10), ["a.jpg", "B.jpg", "c.jpg", "D.jpg", "e.jpg"]);
        assert_eq!(page(0, 2), ["a.jpg", "B.jpg"]);
        assert_eq!(page(2, 2), ["c.jpg", "D.jpg"]);
        assert_eq!(page(4, 2), ["e.jpg"]);
        assert!(page(5, 2).is_empty());
    }

    #[test]
    fn lists_by_date_taken_with_undated_images_last() {
        let (_tmp, store) = open_temp();
        for (path, date) in [
            ("z.jpg", Some("2020-01-01T00:00:00")),
            ("a.jpg", None),
            ("m.jpg", Some("2019-06-01T12:00:00")),
            ("b.jpg", Some("2020-01-01T00:00:00")),
            ("c.jpg", None),
        ] {
            let mut data = image(path);
            data.date_taken = date.map(str::to_string);
            store.upsert(&data).unwrap();
        }
        let paths: Vec<String> = store
            .list(SortKey::DateTaken, 0, 10)
            .unwrap()
            .into_iter()
            .map(|record| record.data.path)
            .collect();
        assert_eq!(paths, ["m.jpg", "b.jpg", "z.jpg", "a.jpg", "c.jpg"]);
    }

    #[test]
    fn the_position_of_a_row_is_its_offset_in_the_list_for_every_sort() {
        let (_tmp, store) = open_temp();
        let mut ids = Vec::new();
        for (path, date) in [
            ("z.jpg", Some("2020-01-01T00:00:00")),
            ("a.jpg", None),
            ("M.jpg", Some("2019-06-01T12:00:00")),
            ("b.jpg", Some("2020-01-01T00:00:00")),
            ("c.jpg", None),
            ("A.jpg", Some("2020-01-01T00:00:00")),
        ] {
            let mut data = image(path);
            data.date_taken = date.map(str::to_string);
            ids.push(store.upsert(&data).unwrap());
        }
        for sort in [SortKey::Path, SortKey::DateTaken] {
            let listed: Vec<i64> = store
                .list(sort, 0, 100)
                .unwrap()
                .into_iter()
                .map(|record| record.id)
                .collect();
            for id in &ids {
                let position = store.position(sort, *id).unwrap().unwrap();
                assert_eq!(listed[position as usize], *id, "{sort:?}");
            }
        }
        assert_eq!(store.position(SortKey::Path, ids[0] + 1000).unwrap(), None);
    }

    #[test]
    fn a_position_moves_when_an_image_is_inserted_before_it() {
        let (_tmp, store) = open_temp();
        let b = store.upsert(&image("b.jpg")).unwrap();
        assert_eq!(store.position(SortKey::Path, b).unwrap(), Some(0));
        store.upsert(&image("a.jpg")).unwrap();
        assert_eq!(store.position(SortKey::Path, b).unwrap(), Some(1));
        store.upsert(&image("c.jpg")).unwrap();
        assert_eq!(store.position(SortKey::Path, b).unwrap(), Some(1));
        store.delete(&[b]).unwrap();
        assert_eq!(store.position(SortKey::Path, b).unwrap(), None);
    }

    #[test]
    fn counts_hashes_and_existing_rows() {
        let (_tmp, store) = open_temp();
        let a = store.upsert(&image("a")).unwrap();
        let mut broken = image("b");
        broken.dhash = None;
        broken.thumbnail = None;
        broken.error = Some("decode: x".into());
        let b = store.upsert(&broken).unwrap();

        assert_eq!(
            store.counts().unwrap(),
            Counts {
                total: 2,
                failed: 1,
                hashed: 1
            }
        );
        assert_eq!(
            store.all_hashes().unwrap(),
            vec![(a, 0xDEAD_BEEF_0000_0001)]
        );
        let existing = store.existing().unwrap();
        assert_eq!(existing["a"].id, a);
        assert_eq!(existing["a"].thumbnail.as_deref(), Some("a.jpg"));
        assert_eq!(existing["b"].id, b);
        assert_eq!(existing["b"].thumbnail, None);
        assert_eq!(
            store.thumbnail_names().unwrap(),
            HashSet::from(["a.jpg".to_string()])
        );
    }

    #[test]
    fn get_many_keeps_the_order_of_the_ids_and_skips_the_missing_ones() {
        let (_tmp, store) = open_temp();
        let ids: Vec<i64> = ["a", "b", "c", "d"]
            .iter()
            .map(|name| store.upsert(&image(name)).unwrap())
            .collect();
        let paths = |ids: &[i64]| -> Vec<String> {
            store
                .get_many(ids)
                .unwrap()
                .into_iter()
                .map(|record| record.data.path)
                .collect()
        };
        assert_eq!(paths(&[ids[2], ids[0], 999, ids[3]]), ["c", "a", "d"]);
        assert!(paths(&[]).is_empty());
        assert!(paths(&[999]).is_empty());
    }

    #[test]
    fn the_similarity_rows_and_the_path_sort_rank_a_mixed_case_set_the_same_way() {
        let (_tmp, store) = open_temp();
        for name in [
            "b.jpg", "A.jpg", "a.jpg", "B2.jpg", "Z.jpg", "c.JPG", "C.jpg", "a_.jpg", "_x.jpg",
        ] {
            store.upsert(&image(name)).unwrap();
        }
        let listed: Vec<i64> = store
            .list(SortKey::Path, 0, 100)
            .unwrap()
            .into_iter()
            .map(|record| record.id)
            .collect();
        let ranked: Vec<i64> = store
            .similarity_rows()
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(ranked, listed);
        assert_eq!(listed.len(), 9);
    }

    #[test]
    fn get_many_reads_more_ids_than_one_query_holds() {
        let (_tmp, mut store) = open_temp();
        let ids: Vec<i64> = store
            .transaction(|store| {
                (0..(IDS_PER_QUERY * 2 + 7))
                    .map(|n| store.upsert(&image(&format!("img{n:05}"))))
                    .collect::<Result<_, _>>()
            })
            .unwrap();
        let reversed: Vec<i64> = ids.iter().rev().copied().collect();
        let records = store.get_many(&reversed).unwrap();
        let got: Vec<i64> = records.iter().map(|record| record.id).collect();
        assert_eq!(got, reversed);
    }

    #[test]
    fn sizes_of_keeps_the_order_of_the_ids_skips_the_missing_ones_and_reads_in_chunks() {
        let (_tmp, mut store) = open_temp();
        let ids: Vec<i64> = store
            .transaction(|store| {
                (0..(IDS_PER_QUERY * 2 + 7))
                    .map(|n| {
                        let mut data = image(&format!("img{n:05}"));
                        data.size = n as u64 + 1;
                        store.upsert(&data)
                    })
                    .collect::<Result<_, _>>()
            })
            .unwrap();
        let mut asked: Vec<i64> = ids.iter().rev().copied().collect();
        asked.insert(3, 999_999);
        let sizes = store.sizes_of(&asked).unwrap();
        assert_eq!(sizes.len(), ids.len());
        let got: Vec<i64> = sizes.iter().map(|(id, _)| *id).collect();
        let expected: Vec<i64> = ids.iter().rev().copied().collect();
        assert_eq!(got, expected);
        for (id, size) in sizes {
            let n = ids.iter().position(|candidate| *candidate == id).unwrap();
            assert_eq!(size, n as u64 + 1);
        }
    }

    #[test]
    fn list_sizes_follows_the_list() {
        let (_tmp, store) = open_temp();
        for (name, size) in [("b.jpg", 2), ("a.jpg", 1), ("c.jpg", 3)] {
            let mut data = image(name);
            data.size = size;
            store.upsert(&data).unwrap();
        }
        for sort in [SortKey::Path, SortKey::DateTaken] {
            let listed: Vec<(i64, u64)> = store
                .list(sort, 0, 10)
                .unwrap()
                .iter()
                .map(|record| (record.id, record.size))
                .collect();
            assert_eq!(store.list_sizes(sort, 0, 10).unwrap(), listed);
            assert_eq!(store.list_sizes(sort, 1, 1).unwrap(), listed[1..2]);
            assert!(store.list_sizes(sort, 3, 10).unwrap().is_empty());
        }
    }

    #[test]
    fn similarity_rows_are_in_path_order_with_or_without_a_hash() {
        let (_tmp, store) = open_temp();
        let mut unhashed = image("B.jpg");
        unhashed.dhash = None;
        let b = store.upsert(&unhashed).unwrap();
        let c = store.upsert(&image("c.jpg")).unwrap();
        let a = store.upsert(&image("a.jpg")).unwrap();
        assert_eq!(
            store.similarity_rows().unwrap(),
            vec![
                (a, Some(0xDEAD_BEEF_0000_0001)),
                (b, None),
                (c, Some(0xDEAD_BEEF_0000_0001))
            ]
        );
    }

    #[test]
    fn the_full_range_of_hashes_and_sizes_round_trips() {
        let (_tmp, store) = open_temp();
        let mut data = image("a");
        data.dhash = Some(u64::MAX);
        data.size = u64::from(u32::MAX) * 4;
        data.mtime_ns = -1_000;
        let id = store.upsert(&data).unwrap();
        assert_eq!(store.get(id).unwrap().unwrap().data, data);
        assert_eq!(store.all_hashes().unwrap(), vec![(id, u64::MAX)]);
    }

    #[test]
    fn a_failed_transaction_is_rolled_back() {
        let (_tmp, mut store) = open_temp();
        let result: Result<(), LibraryError> = store.transaction(|store| {
            store.upsert(&image("a"))?;
            Err(LibraryError::Io("boom".into()))
        });
        assert!(result.is_err());
        assert_eq!(store.count().unwrap(), 0);
        store
            .transaction(|store| {
                store.upsert(&image("a"))?;
                store.upsert(&image("b"))
            })
            .unwrap();
        assert_eq!(store.count().unwrap(), 2);
    }

    #[test]
    fn records_serialise_for_the_front_end() {
        let (_tmp, store) = open_temp();
        let id = store.upsert(&image("a")).unwrap();
        let json = serde_json::to_value(store.get(id).unwrap().unwrap()).unwrap();
        assert_eq!(json["id"], id);
        assert_eq!(json["path"], "a");
        assert_eq!(json["dateTaken"], "2024-07-14T10:00:00");
        assert_eq!(json["dhash"], "deadbeef00000001");
        assert!(json.get("mtimeNs").is_none());
        assert!(json["scannedAt"].is_string());
    }

    #[test]
    fn the_filter_of_the_removed_images_probes_the_primary_key_of_the_exclusions() {
        let (_tmp, store) = open_temp();
        let plan = |sql: &str| -> String {
            let mut statement = store
                .conn
                .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                .unwrap();
            let rows = statement
                .query_map([], |row| row.get::<_, String>(3))
                .unwrap();
            rows.map(Result::unwrap).collect::<Vec<_>>().join(
                "
",
            )
        };
        for order in [SortKey::Path, SortKey::Cluster] {
            let plan = plan(&format!(
                "SELECT {COLUMNS} FROM {FROM_IMAGES} ORDER BY {}",
                order.order_by()
            ));
            assert!(
                !plan.contains("SCAN x") && !plan.contains("SCAN excluded_paths"),
                "{order:?}: {plan}"
            );
        }
    }

    // --- Content hash and identical images --------------------------------------------------

    /// A content hash that is easy to tell apart.
    fn digest(n: u8) -> String {
        format!("{n:064x}")
    }

    fn hashed(store: &IndexStore, path: &str, hash: Option<&str>) -> i64 {
        store.upsert_with_content_hash(&image(path), hash).unwrap()
    }

    fn identical(store: &IndexStore, id: i64) -> Vec<String> {
        store
            .identical_to(id, MAX_IDENTICAL)
            .unwrap()
            .into_iter()
            .map(|(_, path)| path)
            .collect()
    }

    #[test]
    fn two_copies_flag_each_other_and_three_copies_flag_two() {
        let (_tmp, store) = open_temp();
        let a = hashed(&store, "a.jpg", Some(&digest(1)));
        let b = hashed(&store, "b.jpg", Some(&digest(1)));
        let other = hashed(&store, "other.jpg", Some(&digest(2)));
        assert_eq!(identical(&store, a), ["b.jpg"]);
        assert_eq!(identical(&store, b), ["a.jpg"]);
        assert!(identical(&store, other).is_empty());

        let c = hashed(&store, "C.jpg", Some(&digest(1)));
        assert_eq!(identical(&store, a), ["b.jpg", "C.jpg"]);
        assert_eq!(identical(&store, b), ["a.jpg", "C.jpg"]);
        assert_eq!(identical(&store, c), ["a.jpg", "b.jpg"]);
    }

    #[test]
    fn identical_images_come_by_path_ignoring_case_then_by_id_and_never_include_the_image() {
        let (_tmp, store) = open_temp();
        let ids: Vec<i64> = ["d.jpg", "B.jpg", "a.jpg", "c.jpg"]
            .iter()
            .map(|path| hashed(&store, path, Some(&digest(1))))
            .collect();
        let found: Vec<i64> = store
            .identical_to(ids[0], 10)
            .unwrap()
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        // a, B, c: by path without regard to case; the image asked about (d) is not there.
        assert_eq!(found, [ids[2], ids[1], ids[3]]);
    }

    #[test]
    fn an_image_without_a_hash_an_unknown_id_and_a_hash_shared_by_nobody_have_no_copies() {
        let (_tmp, store) = open_temp();
        let a = hashed(&store, "a.jpg", None);
        hashed(&store, "b.jpg", None);
        let c = hashed(&store, "c.jpg", Some(&digest(3)));
        // Two rows without a hash are not "the same": NULL never matches NULL.
        assert!(identical(&store, a).is_empty());
        assert!(identical(&store, c).is_empty());
        assert!(identical(&store, a + 1000).is_empty());
    }

    #[test]
    fn the_copies_are_capped() {
        let (_tmp, mut store) = open_temp();
        let first = store
            .transaction(|store| {
                let first =
                    store.upsert_with_content_hash(&image("first.jpg"), Some(&digest(1)))?;
                for n in 0..(MAX_IDENTICAL + 5) {
                    store.upsert_with_content_hash(
                        &image(&format!("copy{n:04}.jpg")),
                        Some(&digest(1)),
                    )?;
                }
                Ok(first)
            })
            .unwrap();
        let all = store.identical_to(first, u64::MAX).unwrap();
        assert_eq!(all.len() as u64, MAX_IDENTICAL);
        assert_eq!(all[0].1, "copy0000.jpg");
        assert_eq!(store.identical_to(first, 3).unwrap().len(), 3);
    }

    #[test]
    fn a_removed_copy_is_not_counted_and_counts_again_after_an_undo() {
        let (_tmp, mut store) = open_temp();
        let a = hashed(&store, "a.jpg", Some(&digest(1)));
        let b = hashed(&store, "b.jpg", Some(&digest(1)));
        let c = hashed(&store, "c.jpg", Some(&digest(1)));
        let removal = store
            .transaction(|store| store.exclude_images(&[b]))
            .unwrap()
            .unwrap();
        assert_eq!(identical(&store, a), ["c.jpg"]);
        // The removed image itself has no copies to show: it is not in the library.
        assert!(identical(&store, b).is_empty());
        assert_eq!(removal.removed, 1);
        let second = store
            .transaction(|store| store.exclude_images(&[c]))
            .unwrap()
            .unwrap();
        assert!(identical(&store, a).is_empty());

        // Only the last removal can be undone: `c` is back, `b` stays removed.
        store
            .transaction(|store| store.restore_removal(second.id))
            .unwrap();
        assert_eq!(identical(&store, a), ["c.jpg"]);
        store
            .transaction(|store| store.restore_removal(removal.id))
            .unwrap();
        assert_eq!(identical(&store, a), ["c.jpg"]);
    }

    #[test]
    fn a_forgotten_path_is_not_a_copy_any_more() {
        let (_tmp, mut store) = open_temp();
        let a = hashed(&store, "a.jpg", Some(&digest(1)));
        hashed(&store, "b.jpg", Some(&digest(1)));
        store
            .transaction(|store| store.purge_paths(&["b.jpg".to_string()]))
            .unwrap();
        assert!(identical(&store, a).is_empty());
        // A file that comes back at that path is a plain new row, with its own hash.
        hashed(&store, "b.jpg", Some(&digest(2)));
        assert!(identical(&store, a).is_empty());
    }

    #[test]
    fn a_replaced_row_takes_the_new_hash_and_a_plain_upsert_clears_it() {
        let (_tmp, store) = open_temp();
        let a = hashed(&store, "a.jpg", Some(&digest(1)));
        hashed(&store, "b.jpg", Some(&digest(1)));
        assert_eq!(identical(&store, a), ["b.jpg"]);
        // The file changed: another hash, so it is not the copy it was.
        hashed(&store, "a.jpg", Some(&digest(9)));
        assert!(identical(&store, a).is_empty());
        // `upsert` knows no hash: the row has none until the scan gives it one.
        hashed(&store, "a.jpg", Some(&digest(1)));
        assert_eq!(identical(&store, a), ["b.jpg"]);
        store.upsert(&image("a.jpg")).unwrap();
        assert!(identical(&store, a).is_empty());
        assert!(store.content_hash_of("a.jpg").unwrap().is_none());
    }

    #[test]
    fn set_content_hash_only_writes_for_the_file_it_was_computed_from() {
        let (_tmp, store) = open_temp();
        let a = hashed(&store, "a.jpg", None);
        let (size, mtime) = (image("a.jpg").size, image("a.jpg").mtime_ns);
        assert!(
            !store
                .set_content_hash("a.jpg", size + 1, mtime, &digest(1))
                .unwrap()
        );
        assert!(
            !store
                .set_content_hash("a.jpg", size, mtime + 1, &digest(1))
                .unwrap()
        );
        assert!(
            !store
                .set_content_hash("nope.jpg", size, mtime, &digest(1))
                .unwrap()
        );
        assert_eq!(store.content_hash_of("a.jpg").unwrap(), None);
        assert!(
            store
                .set_content_hash("a.jpg", size, mtime, &digest(1))
                .unwrap()
        );
        assert_eq!(
            store.content_hash_of("a.jpg").unwrap().as_deref(),
            Some(digest(1).as_str())
        );
        // Nothing else of the row moved.
        assert_eq!(store.get(a).unwrap().unwrap().data, image("a.jpg"));
        assert!(store.existing().unwrap()["a.jpg"].has_content_hash);
    }

    #[test]
    fn the_lookup_of_the_copies_goes_through_the_index_of_the_hashes() {
        let (_tmp, store) = open_temp();
        let mut statement = store
            .conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN SELECT i.id, i.path FROM {VISIBLE_IMAGES} AS t \
                 JOIN {VISIBLE_IMAGES} AS i ON i.content_hash = t.content_hash AND i.id <> t.id \
                 WHERE t.id = ?1 AND t.content_hash IS NOT NULL ORDER BY {PATH_ORDER} LIMIT ?2"
            ))
            .unwrap();
        let plan = statement
            .query_map(params![1, 100], |row| row.get::<_, String>(3))
            .unwrap()
            .map(Result::unwrap)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(plan.contains("images_content_hash"), "{plan}");
        assert!(!plan.contains("SCAN i"), "{plan}");
    }

    #[test]
    fn a_version_3_index_is_migrated_without_losing_a_row() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("index.db");
        // Build a version 3 database from the first three migrations, with data in every table.
        {
            let conn = Connection::open(&path).unwrap();
            for migration in &MIGRATIONS[..3] {
                conn.execute_batch(migration).unwrap();
            }
            conn.execute_batch(
                "INSERT INTO images (path, size, mtime_ns, dhash, thumbnail, scanned_at) \
                     VALUES ('a.jpg', 10, 1, 5, 't.jpg', '2024-01-01T00:00:00Z'), \
                            ('b.jpg', 10, 1, 5, NULL, '2024-01-01T00:00:00Z'); \
                 INSERT INTO clusters (name) VALUES ('mine'); \
                 INSERT INTO cluster_members (path, cluster_id) VALUES ('a.jpg', 1); \
                 INSERT INTO removals DEFAULT VALUES; \
                 INSERT INTO excluded_paths (path, removal) VALUES ('b.jpg', 1); \
                 PRAGMA user_version = 3;",
            )
            .unwrap();
        }
        // Until a scan migrates it, the queries read it as empty and never touch it.
        let cache = tmp.path().join("cache");
        fs::create_dir_all(&cache).unwrap();
        fs::copy(&path, index_path(&cache)).unwrap();
        assert!(IndexStore::open_read_only(&cache).unwrap().is_none());
        assert!(IndexStore::open_for_write(&cache).unwrap().is_none());
        assert_eq!(
            Connection::open(index_path(&cache))
                .unwrap()
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            3
        );

        let store = IndexStore::open(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        let a = store.get_by_path("a.jpg").unwrap().unwrap();
        assert_eq!(a.thumbnail.as_deref(), Some("t.jpg"));
        assert_eq!(a.dhash, Some(5));
        assert_eq!(a.cluster_name.as_deref(), Some("mine"));
        // `b.jpg` is still removed from the session, and no row has a hash yet.
        assert!(store.get_by_path("b.jpg").unwrap().is_none());
        assert_eq!(store.count().unwrap(), 1);
        assert_eq!(store.content_hash_of("a.jpg").unwrap(), None);
        assert_eq!(store.content_hash_of("b.jpg").unwrap(), None);
        assert!(!store.existing().unwrap()["a.jpg"].has_content_hash);
        assert!(identical(&store, a.id).is_empty());
        // The index of the hashes exists.
        let indexes: i64 = store
            .conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'images_content_hash'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(indexes, 1);
        // And it reads and writes as a current index now.
        store.close().unwrap();
        fs::copy(&path, index_path(&cache)).unwrap();
        assert!(IndexStore::open_read_only(&cache).unwrap().is_some());
    }

    #[test]
    fn the_session_directory_can_be_deleted_after_close_or_drop() {
        for close in [true, false] {
            let tmp = tempfile::tempdir().unwrap();
            let session = tmp.path().join("session");
            let cache = session.join("cache");
            let store = IndexStore::open_in(&cache).unwrap();
            for n in 0..20 {
                store.upsert(&image(&format!("{n}.jpg"))).unwrap();
            }
            // A second connection, as a command reading the index while a job writes.
            let reader = IndexStore::open_in(&cache).unwrap();
            assert_eq!(reader.count().unwrap(), 20);
            if close {
                reader.close().unwrap();
                store.close().unwrap();
            } else {
                drop(reader);
                drop(store);
            }
            let leftovers: Vec<_> = fs::read_dir(&cache)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            assert_eq!(leftovers, ["index.db"], "WAL files remain: {leftovers:?}");
            fs::remove_dir_all(&session).unwrap();
            assert!(!session.exists());
        }
    }
}
