use std::fs::{self, File};
use std::path::PathBuf;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use rusqlite::Connection;

use super::*;
use crate::library::index::{CheckedFilter, ImageData, SCHEMA_VERSION, SortKey, index_path};
use crate::library::pipeline::Options;
use crate::library::testutil::{blob_image, write_jpeg};
use crate::library::{CancelToken, cluster, query, run_in_dirs};

/// A session cache folder with an index in it, and a tree of photos for the tests that scan.
struct Fixture {
    tmp: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        Self {
            tmp: tempfile::tempdir().unwrap(),
        }
    }

    fn cache(&self) -> PathBuf {
        self.tmp.path().join("session").join("cache")
    }

    fn thumbnails(&self) -> PathBuf {
        self.tmp.path().join("session").join("thumbnails")
    }

    fn photos(&self) -> PathBuf {
        self.tmp.path().join("photos")
    }

    fn store(&self) -> IndexStore {
        IndexStore::open_in(&self.cache()).unwrap()
    }

    /// Rows without any file behind them; the ids come in the order of `names`.
    fn rows(&self, names: &[&str]) -> Vec<i64> {
        let store = self.store();
        names
            .iter()
            .map(|name| {
                store
                    .upsert(&ImageData {
                        path: (*name).to_string(),
                        size: 10 + name.len() as u64,
                        mtime_ns: 1,
                        dhash: Some(0xF0F0_F0F0_F0F0_F0F0),
                        ..ImageData::default()
                    })
                    .unwrap()
            })
            .collect()
    }

    /// Writes the photos `names` under `photos/`: the same picture for all of them, except the
    /// ones whose name starts with `other` (another picture).
    fn write_photos(&self, names: &[&str]) {
        for name in names {
            let seed = if name.starts_with("other") { 7 } else { 1 };
            write_jpeg(&self.photos().join(name), &blob_image(48, 32, seed));
        }
    }

    fn scan(&self) {
        run_in_dirs(
            std::slice::from_ref(&self.photos()),
            &self.cache(),
            &self.thumbnails(),
            &Options {
                threads: Some(2),
                ..Options::default()
            },
            &CancelToken::new(),
            &mut |_| {},
        )
        .unwrap();
    }

    /// The id of a photo of `photos/`, removed or not (read from the table itself).
    fn id_of(&self, name: &str) -> i64 {
        let path = self.photos().join(name).to_string_lossy().into_owned();
        let conn = Connection::open(index_path(&self.cache())).unwrap();
        conn.query_row("SELECT id FROM images WHERE path = ?1", [path], |row| {
            row.get(0)
        })
        .unwrap()
    }

    /// The file names of what `sort` lists, in order.
    fn listed(&self, sort: SortKey) -> Vec<String> {
        self.store()
            .list(sort, 0, 1000)
            .unwrap()
            .into_iter()
            .map(|record| {
                record
                    .path
                    .rsplit(['/', '\\'])
                    .next()
                    .unwrap_or_default()
                    .to_string()
            })
            .collect()
    }

    fn count_rows(&self, sql: &str) -> i64 {
        let conn = Connection::open(index_path(&self.cache())).unwrap();
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }
}

fn code<T: std::fmt::Debug>(result: Result<T, RemovalError>) -> &'static str {
    result.unwrap_err().code()
}

fn cluster_code<T: std::fmt::Debug>(result: Result<T, cluster::ClusterError>) -> &'static str {
    result.unwrap_err().code()
}

// --- remove and restore ---------------------------------------------------------------------

#[test]
fn a_removed_image_is_in_no_read_and_comes_back_with_the_undo() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);

    let removed = remove(&fixture.cache(), &[ids[1], ids[3]]).unwrap();
    assert_eq!(removed.removed, 2);
    assert!(removed.removal_id > 0);

    let store = fixture.store();
    for sort in [SortKey::Path, SortKey::DateTaken, SortKey::Cluster] {
        assert_eq!(fixture.listed(sort), ["a", "c"], "{sort:?}");
        assert_eq!(
            store
                .list_sizes(sort, 0, 10)
                .unwrap()
                .iter()
                .map(|(id, _)| *id)
                .collect::<Vec<_>>(),
            [ids[0], ids[2]],
            "{sort:?}"
        );
        // A position is the offset in the list: the images after a removed one move up.
        assert_eq!(store.position(sort, ids[2]).unwrap(), Some(1), "{sort:?}");
        assert_eq!(store.position(sort, ids[1]).unwrap(), None, "{sort:?}");
    }
    assert_eq!(store.list(SortKey::Path, 1, 5).unwrap().len(), 1);
    assert_eq!(store.get(ids[1]).unwrap(), None);
    assert_eq!(store.get_by_path("b").unwrap(), None);
    assert_eq!(
        store
            .get_many(&[ids[3], ids[2], ids[1], ids[0]])
            .unwrap()
            .iter()
            .map(|record| record.id)
            .collect::<Vec<_>>(),
        [ids[2], ids[0]]
    );
    assert_eq!(store.sizes_of(&ids).unwrap(), [(ids[0], 11), (ids[2], 11)]);
    assert_eq!(
        store
            .similarity_rows()
            .unwrap()
            .iter()
            .map(|row| row.0)
            .collect::<Vec<_>>(),
        [ids[0], ids[2]]
    );
    assert_eq!(store.all_hashes().unwrap().len(), 2);
    assert_eq!(store.count().unwrap(), 2);
    assert_eq!(store.counts().unwrap().hashed, 2);
    store.close().unwrap();
    // The rows are still there for the scan (and the undo): only the reads leave them out.
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM images"), 4);

    let restored = restore(&fixture.cache(), removed.removal_id).unwrap();
    assert_eq!(restored.restored, 2);
    assert_eq!(fixture.listed(SortKey::Path), ["a", "b", "c", "d"]);
    assert_eq!(
        fixture.store().position(SortKey::Path, ids[1]).unwrap(),
        Some(1)
    );
    assert_eq!(fixture.store().count().unwrap(), 4);
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM excluded_paths"), 0);
    // An undo is done once.
    assert_eq!(
        restore(&fixture.cache(), removed.removal_id)
            .unwrap()
            .restored,
        0
    );
}

#[test]
fn the_queries_see_the_removal() {
    let fixture = Fixture::new();
    fixture.write_photos(&["a.jpg", "b.jpg", "c.jpg", "other.jpg"]);
    fixture.scan();
    let cache = fixture.cache();
    let thumbnails = fixture.thumbnails();
    // a, b and c are the same picture: one group of three.
    assert_eq!(query::duplicate_groups(&cache, None).unwrap().len(), 1);
    assert_eq!(
        query::stats(&cache, &CheckedFilter::none()).unwrap().total,
        4
    );

    let (a, b, c, other) = (
        fixture.id_of("a.jpg"),
        fixture.id_of("b.jpg"),
        fixture.id_of("c.jpg"),
        fixture.id_of("other.jpg"),
    );
    remove(&cache, &[b, other]).unwrap();
    let stats = query::stats(&cache, &CheckedFilter::none()).unwrap();
    assert_eq!((stats.total, stats.failed, stats.hashed), (2, 0, 2));
    let mut group = query::duplicate_groups(&cache, None).unwrap();
    assert_eq!(group.len(), 1);
    group[0].sort_unstable();
    assert_eq!(group[0], [a.min(c), a.max(c)]);
    assert!(query::get(&cache, &thumbnails, b).unwrap().is_none());
    assert!(query::get(&cache, &thumbnails, a).unwrap().is_some());
    assert_eq!(
        query::list(
            &cache,
            &thumbnails,
            SortKey::Path,
            &CheckedFilter::none(),
            0,
            10
        )
        .unwrap()
        .len(),
        2
    );
    assert_eq!(
        query::ids(&cache, SortKey::Cluster, &CheckedFilter::none(), 0, 10)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        query::position(&cache, SortKey::Path, &CheckedFilter::none(), b).unwrap(),
        None
    );

    // Removing one more of the group leaves no duplicates.
    remove(&cache, &[a]).unwrap();
    assert!(query::duplicate_groups(&cache, None).unwrap().is_empty());
}

#[test]
fn removing_checks_its_arguments_and_skips_what_is_not_there() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c"]);
    assert_eq!(code(remove(&fixture.cache(), &[])), "invalid_argument");
    let too_many: Vec<i64> = (0..=MAX_REMOVED_IMAGES as i64).collect();
    assert_eq!(
        code(remove(&fixture.cache(), &too_many)),
        "invalid_argument"
    );
    assert_eq!(code(restore(&fixture.cache(), 0)), "invalid_argument");
    assert_eq!(code(restore(&fixture.cache(), -3)), "invalid_argument");
    assert_eq!(
        code(remove(&fixture.cache(), &[999, 1000])),
        "image_not_found"
    );
    assert_eq!(fixture.store().count().unwrap(), 3);

    // Exactly the limit is accepted (unknown ids are skipped, the known one is removed).
    let mut at_limit: Vec<i64> = (100..100 + MAX_REMOVED_IMAGES as i64 - 1).collect();
    at_limit.push(ids[0]);
    assert_eq!(remove(&fixture.cache(), &at_limit).unwrap().removed, 1);
    // Repeated ids count once.
    let removed = remove(&fixture.cache(), &[ids[1], ids[1], ids[1], 999]).unwrap();
    assert_eq!(removed.removed, 1);
    // An image that is already removed is skipped, and removing only those finds nothing, without
    // spoiling the removal that can still be undone.
    assert_eq!(code(remove(&fixture.cache(), &[ids[1]])), "image_not_found");
    assert_eq!(
        restore(&fixture.cache(), removed.removal_id)
            .unwrap()
            .restored,
        1
    );
    assert_eq!(fixture.listed(SortKey::Path), ["b", "c"]);
}

#[test]
fn only_the_last_removal_can_be_undone() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let first = remove(&fixture.cache(), &[ids[0]]).unwrap();
    let second = remove(&fixture.cache(), &[ids[1]]).unwrap();
    assert!(second.removal_id > first.removal_id);
    // The first one became final with the second one.
    assert_eq!(
        restore(&fixture.cache(), first.removal_id)
            .unwrap()
            .restored,
        0
    );
    assert_eq!(fixture.listed(SortKey::Path), ["c", "d"]);
    assert_eq!(
        restore(&fixture.cache(), second.removal_id)
            .unwrap()
            .restored,
        1
    );
    assert_eq!(fixture.listed(SortKey::Path), ["b", "c", "d"]);

    // Numbers are not reused, even after an undo emptied the table.
    let third = remove(&fixture.cache(), &[ids[2]]).unwrap();
    assert!(third.removal_id > second.removal_id);
    assert_eq!(
        restore(&fixture.cache(), second.removal_id)
            .unwrap()
            .restored,
        0
    );
    assert_eq!(fixture.listed(SortKey::Path), ["b", "d"]);
}

#[test]
fn the_answers_serialise_for_the_front_end() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let removed = remove(&fixture.cache(), &ids).unwrap();
    assert_eq!(
        serde_json::to_value(removed).unwrap(),
        serde_json::json!({ "removalId": removed.removal_id, "removed": 2 })
    );
    assert_eq!(
        serde_json::to_value(restore(&fixture.cache(), removed.removal_id).unwrap()).unwrap(),
        serde_json::json!({ "restored": 2 })
    );
}

// --- persistence ----------------------------------------------------------------------------

#[test]
fn a_removal_survives_a_rescan_and_a_changed_file() {
    let fixture = Fixture::new();
    fixture.write_photos(&["a.jpg", "b.jpg", "c.jpg"]);
    fixture.scan();
    let (a, b) = (fixture.id_of("a.jpg"), fixture.id_of("b.jpg"));
    let removed = remove(&fixture.cache(), &[a, b]).unwrap();
    assert_eq!(fixture.listed(SortKey::Path), ["c.jpg"]);

    // A rescan of the same files does not bring them back, and does not delete their rows.
    fixture.scan();
    assert_eq!(fixture.listed(SortKey::Path), ["c.jpg"]);
    assert_eq!(fixture.id_of("a.jpg"), a);

    // A changed file is re-indexed (same id) and stays hidden.
    write_jpeg(&fixture.photos().join("a.jpg"), &blob_image(80, 60, 99));
    File::options()
        .write(true)
        .open(fixture.photos().join("a.jpg"))
        .unwrap()
        .set_modified(SystemTime::now() + Duration::from_secs(120))
        .unwrap();
    fixture.scan();
    assert_eq!(fixture.listed(SortKey::Path), ["c.jpg"]);
    assert_eq!(
        fixture.count_rows("SELECT width FROM images WHERE path LIKE '%a.jpg'"),
        80,
        "the file really was indexed again"
    );
    assert_eq!(fixture.id_of("a.jpg"), a);

    // The undo finds the rows (up to date) where the scan left them.
    assert_eq!(
        restore(&fixture.cache(), removed.removal_id)
            .unwrap()
            .restored,
        2
    );
    assert_eq!(fixture.listed(SortKey::Path), ["a.jpg", "b.jpg", "c.jpg"]);
    assert_eq!(fixture.store().get(a).unwrap().unwrap().width, Some(80));
}

#[test]
fn a_removed_file_that_goes_and_comes_back_with_a_new_id_stays_removed() {
    let fixture = Fixture::new();
    fixture.write_photos(&["a.jpg", "b.jpg"]);
    fixture.scan();
    let a = fixture.id_of("a.jpg");
    remove(&fixture.cache(), &[a]).unwrap();
    // A second removal makes the first final.
    remove(&fixture.cache(), &[fixture.id_of("b.jpg")]).unwrap();

    fs::remove_file(fixture.photos().join("a.jpg")).unwrap();
    fixture.scan();
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM images"), 1);
    write_jpeg(&fixture.photos().join("a.jpg"), &blob_image(48, 32, 1));
    fixture.scan();
    assert_ne!(fixture.id_of("a.jpg"), a, "a new row, a new id");
    assert!(fixture.listed(SortKey::Path).is_empty());
    assert_eq!(fixture.store().count().unwrap(), 0);
}

#[test]
fn a_scan_that_runs_during_the_removals_cannot_bring_an_image_back() {
    let fixture = Fixture::new();
    fixture.write_photos(&["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
    fixture.scan();
    let a = fixture.id_of("a.jpg");
    let hidden = |fixture: &Fixture| !fixture.listed(SortKey::Path).contains(&"a.jpg".to_string());
    for round in 0..3 {
        let removed = remove(&fixture.cache(), &[a]).unwrap();
        thread::scope(|scope| {
            scope.spawn(|| fixture.scan());
            // Undo and remove again while the scan writes.
            let restored = restore(&fixture.cache(), removed.removal_id).unwrap();
            assert_eq!(restored.restored, 1, "round {round}");
            remove(&fixture.cache(), &[a]).unwrap();
        });
        assert!(hidden(&fixture), "round {round}");
        fixture.scan();
        assert!(hidden(&fixture), "round {round}");
        let removal = fixture.count_rows("SELECT removal FROM excluded_paths");
        restore(&fixture.cache(), removal).unwrap();
        assert!(!hidden(&fixture), "round {round}");
    }
}

// --- clusters -------------------------------------------------------------------------------

fn cluster_size(fixture: &Fixture, id: i64) -> Option<u64> {
    fixture.store().cluster(id).unwrap().map(|info| info.size)
}

fn member_ids(fixture: &Fixture, id: i64) -> Vec<i64> {
    cluster::members(&fixture.cache(), id)
        .unwrap()
        .images
        .iter()
        .map(|image| image.id)
        .collect()
}

#[test]
fn a_removed_image_leaves_its_cluster_and_the_undo_gives_it_back() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let made = cluster::create(&fixture.cache(), &[ids[0], ids[1], ids[2]]).unwrap();
    cluster::rename(&fixture.cache(), made.id, Some("Trip")).unwrap();

    let removed = remove(&fixture.cache(), &[ids[1]]).unwrap();
    assert_eq!(cluster_size(&fixture, made.id), Some(2));
    let members = cluster::members(&fixture.cache(), made.id).unwrap();
    assert_eq!(members.cluster.size, 2);
    assert_eq!(member_ids(&fixture, made.id), [ids[0], ids[2]]);
    assert_eq!(fixture.listed(SortKey::Cluster), ["a", "c", "d"]);

    restore(&fixture.cache(), removed.removal_id).unwrap();
    let members = cluster::members(&fixture.cache(), made.id).unwrap();
    assert_eq!(members.cluster.name.as_deref(), Some("Trip"));
    assert_eq!(member_ids(&fixture, made.id), [ids[0], ids[1], ids[2]]);
    assert_eq!(fixture.listed(SortKey::Cluster), ["a", "b", "c", "d"]);
}

#[test]
fn a_cluster_left_without_an_image_waits_for_the_undo_and_goes_when_the_removal_is_final() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let pair = cluster::create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    cluster::rename(&fixture.cache(), pair.id, Some("Pair")).unwrap();

    // The whole cluster goes: nothing shows it, but an undo gets it back with its name.
    let removed = remove(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    assert_eq!(cluster_size(&fixture, pair.id), Some(0));
    assert_eq!(fixture.listed(SortKey::Cluster), ["c", "d"]);
    // Another cluster being made does not spoil the undo.
    let other = cluster::create(&fixture.cache(), &[ids[2]]).unwrap();
    assert!(other.id > pair.id);
    assert_eq!(
        restore(&fixture.cache(), removed.removal_id)
            .unwrap()
            .restored,
        2
    );
    assert_eq!(cluster_size(&fixture, pair.id), Some(2));
    assert_eq!(fixture.listed(SortKey::Cluster), ["a", "b", "c", "d"]);
    assert_eq!(
        fixture
            .store()
            .cluster(pair.id)
            .unwrap()
            .unwrap()
            .name
            .as_deref(),
        Some("Pair")
    );

    // Removed again, then another removal makes it final: the cluster and its members go.
    remove(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        3
    );
    remove(&fixture.cache(), &[ids[3]]).unwrap();
    assert_eq!(fixture.store().cluster(pair.id).unwrap(), None);
    assert_eq!(
        cluster_code(cluster::members(&fixture.cache(), pair.id)),
        "cluster_not_found"
    );
    // The other cluster still has its image; the members of the final removal are gone.
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        1
    );
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM clusters"), 1);
}

#[test]
fn a_partly_removed_cluster_loses_the_members_of_a_final_removal_and_keeps_the_others() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let made = cluster::create(&fixture.cache(), &[ids[0], ids[1], ids[2]]).unwrap();
    remove(&fixture.cache(), &[ids[0]]).unwrap();
    remove(&fixture.cache(), &[ids[3]]).unwrap();
    // `a` is final: its member row is gone, the cluster stays with b and c.
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        2
    );
    assert_eq!(cluster_size(&fixture, made.id), Some(2));
    assert_eq!(fixture.listed(SortKey::Cluster), ["b", "c"]);
}

#[test]
fn removed_images_cannot_be_grouped_and_a_whole_cluster_stays_whole() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let made = cluster::create(&fixture.cache(), &[ids[0], ids[1], ids[2]]).unwrap();
    remove(&fixture.cache(), &[ids[2]]).unwrap();
    // The images of the cluster as the user sees it (a and b) are the whole cluster: it comes back
    // unchanged, and the removed member is not made a member of a new one.
    let again = cluster::create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    assert_eq!(again.id, made.id);
    assert_eq!(
        cluster_code(cluster::create(&fixture.cache(), &[ids[2]])),
        "image_not_found"
    );
    // A removed image in a list of ids is skipped, like an unknown one.
    let fresh = cluster::create(&fixture.cache(), &[ids[3], ids[2]]).unwrap();
    assert_eq!(fresh.size, 1);
    assert_eq!(cluster_size(&fixture, made.id), Some(2));
}

// --- the index ------------------------------------------------------------------------------

#[test]
fn an_index_of_schema_2_reads_as_empty_until_a_scan_migrates_it_without_losing_a_row() {
    let fixture = Fixture::new();
    fs::create_dir_all(fixture.cache()).unwrap();
    {
        // What the previous version wrote: schema 2, the clusters, no exclusion table.
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE images (
                 id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE,
                 size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, width INTEGER, height INTEGER,
                 format TEXT, date_taken TEXT, camera_make TEXT, camera_model TEXT,
                 orientation INTEGER, thumbnail TEXT, dhash INTEGER, error TEXT,
                 scanned_at TEXT NOT NULL);
             CREATE INDEX images_date_taken ON images (date_taken);
             CREATE TABLE clusters (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
             CREATE TABLE cluster_members (
                 path TEXT NOT NULL PRIMARY KEY, cluster_id INTEGER NOT NULL) WITHOUT ROWID;
             CREATE INDEX cluster_members_cluster ON cluster_members (cluster_id);
             INSERT INTO images (path, size, mtime_ns, scanned_at)
                 VALUES ('a.jpg', 10, 1, '2024-01-01T00:00:00Z'),
                        ('b.jpg', 20, 2, '2024-01-01T00:00:00Z');
             INSERT INTO clusters (name) VALUES ('Old');
             INSERT INTO cluster_members (path, cluster_id) VALUES ('a.jpg', 1), ('b.jpg', 1);
             PRAGMA user_version = 2;",
        )
        .unwrap();
    }
    // Until a scan migrates it: no read, no write, nothing created.
    assert!(
        IndexStore::open_read_only(&fixture.cache())
            .unwrap()
            .is_none()
    );
    assert!(
        IndexStore::open_for_write(&fixture.cache())
            .unwrap()
            .is_none()
    );
    assert_eq!(code(remove(&fixture.cache(), &[1])), "image_not_found");
    assert_eq!(restore(&fixture.cache(), 1).unwrap().restored, 0);
    assert_eq!(
        query::stats(&fixture.cache(), &CheckedFilter::none())
            .unwrap()
            .total,
        0
    );

    let store = fixture.store();
    assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(SCHEMA_VERSION, 5);
    let records = store.list(SortKey::Cluster, 0, 10).unwrap();
    assert_eq!(records.len(), 2);
    assert!(
        records
            .iter()
            .all(|record| record.cluster_name.as_deref() == Some("Old"))
    );
    store.close().unwrap();
    let removed = remove(&fixture.cache(), &[records[0].id]).unwrap();
    assert_eq!(removed.removed, 1);
    assert_eq!(fixture.listed(SortKey::Path), ["b.jpg"]);
}

#[test]
fn the_removal_commands_refuse_a_newer_schema() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a"]);
    let conn = Connection::open(index_path(&fixture.cache())).unwrap();
    conn.pragma_update(None, "user_version", 99).unwrap();
    drop(conn);
    assert_eq!(code(remove(&fixture.cache(), &ids)), "index_schema_too_new");
    assert_eq!(code(restore(&fixture.cache(), 1)), "index_schema_too_new");
}

#[test]
fn without_an_index_nothing_is_created() {
    let fixture = Fixture::new();
    assert_eq!(code(remove(&fixture.cache(), &[1])), "image_not_found");
    assert_eq!(restore(&fixture.cache(), 1).unwrap().restored, 0);
    assert!(!fixture.cache().exists());
}

#[test]
fn the_index_can_be_deleted_after_the_removal_commands() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let removed = remove(&fixture.cache(), &ids).unwrap();
    restore(&fixture.cache(), removed.removal_id).unwrap();
    remove(&fixture.cache(), &ids[..1]).unwrap();
    let leftovers: Vec<String> = fs::read_dir(fixture.cache())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(leftovers, ["index.db"], "WAL files remain: {leftovers:?}");
    fs::remove_dir_all(fixture.tmp.path().join("session")).unwrap();
}

#[test]
fn a_removal_waits_for_a_scan_batch_and_then_goes_through() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let (locked_tx, locked_rx) = mpsc::channel();
    let cache = fixture.cache();
    let writer = thread::spawn(move || {
        // What the scan does: a write transaction, held for a moment.
        let mut scan = IndexStore::open_in(&cache).unwrap();
        scan.transaction(|store| {
            store.upsert(&ImageData {
                path: "c".into(),
                size: 1,
                mtime_ns: 1,
                ..ImageData::default()
            })?;
            locked_tx.send(()).unwrap();
            thread::sleep(Duration::from_millis(400));
            Ok(())
        })
        .unwrap();
    });
    locked_rx.recv().unwrap();
    let started = Instant::now();
    let removed = remove(&fixture.cache(), &ids).unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(100),
        "it did wait"
    );
    assert_eq!(removed.removed, 2);
    writer.join().unwrap();
    assert_eq!(fixture.listed(SortKey::Path), ["c"]);
}
