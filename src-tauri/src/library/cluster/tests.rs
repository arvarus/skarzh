use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use rusqlite::Connection;

use super::*;
use crate::library::index::{CheckedFilter, ImageData, ImageRecord, SortKey, index_path};
use crate::library::pipeline::Options;
use crate::library::testutil::{blob_image, write_jpeg};
use crate::library::{CancelToken, query, run_in_dirs};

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

    /// Rows without any file behind them: `names` are the paths, the ids come in that order.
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
                        ..ImageData::default()
                    })
                    .unwrap()
            })
            .collect()
    }

    /// Writes `names` as small photos under `photos/`.
    fn write_photos(&self, names: &[&str]) {
        for (seed, name) in names.iter().enumerate() {
            write_jpeg(
                &self.photos().join(name),
                &blob_image(48, 32, seed as u64 + 1),
            );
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

    fn records(&self, sort: SortKey) -> Vec<ImageRecord> {
        self.store().list(sort, 0, 1000).unwrap()
    }

    fn id_of(&self, name: &str) -> i64 {
        let path = self.photos().join(name).to_string_lossy().into_owned();
        self.store().get_by_path(&path).unwrap().unwrap().id
    }

    /// The path (file name only) and cluster id of every image, in the order of `sort`.
    fn layout(&self, sort: SortKey) -> Vec<(String, Option<i64>)> {
        self.records(sort)
            .into_iter()
            .map(|record| {
                let name = record
                    .path
                    .rsplit(['/', '\\'])
                    .next()
                    .unwrap_or_default()
                    .to_string();
                (name, record.cluster_id)
            })
            .collect()
    }
}

fn paths_of(records: &[ImageRecord]) -> Vec<&str> {
    records.iter().map(|record| record.path.as_str()).collect()
}

fn names(images: &[ImageRef]) -> Vec<i64> {
    images.iter().map(|image| image.id).collect()
}

/// The images of a cluster, without the cluster.
fn member_refs(cache_dir: &Path, id: i64) -> Result<Vec<ImageRef>, ClusterError> {
    members(cache_dir, id).map(|found| found.images)
}

fn code<T: std::fmt::Debug>(result: Result<T, ClusterError>) -> &'static str {
    result.unwrap_err().code()
}

// --- create ---------------------------------------------------------------------------------

#[test]
fn creating_a_cluster_groups_the_images_and_the_records_carry_it() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let cluster = create(&fixture.cache(), &[ids[1], ids[3]]).unwrap();
    assert_eq!(cluster.name, None);
    assert_eq!(cluster.size, 2);

    let layout = fixture.layout(SortKey::Path);
    assert_eq!(
        layout,
        [
            ("a".into(), None),
            ("b".into(), Some(cluster.id)),
            ("c".into(), None),
            ("d".into(), Some(cluster.id)),
        ]
    );
    let records = fixture.records(SortKey::Path);
    assert_eq!(records[1].cluster_name, None);
    // The row itself is untouched.
    assert_eq!(records[1].data.size, 11);
    // Single reads carry it too.
    let store = fixture.store();
    assert_eq!(
        store.get(ids[1]).unwrap().unwrap().cluster_id,
        Some(cluster.id)
    );
    assert_eq!(store.get(ids[0]).unwrap().unwrap().cluster_id, None);
    assert_eq!(
        store
            .get_many(&[ids[3], ids[0]])
            .unwrap()
            .iter()
            .map(|record| record.cluster_id)
            .collect::<Vec<_>>(),
        [Some(cluster.id), None]
    );
}

#[test]
fn a_single_image_makes_a_cluster() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let cluster = create(&fixture.cache(), &[ids[0]]).unwrap();
    assert_eq!(cluster.size, 1);
}

#[test]
fn creating_moves_images_out_of_their_cluster_and_an_empty_cluster_disappears() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d", "e"]);
    let first = create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    let second = create(&fixture.cache(), &[ids[2], ids[3]]).unwrap();
    assert!(second.id > first.id);

    // `a` moves: the first cluster keeps `b`.
    let third = create(&fixture.cache(), &[ids[0], ids[4]]).unwrap();
    assert_eq!(third.size, 2);
    assert_eq!(fixture.store().cluster(first.id).unwrap().unwrap().size, 1);
    assert_eq!(
        member_refs(&fixture.cache(), first.id).unwrap(),
        [ImageRef::from((ids[1], 11))]
    );

    // `b` moves too, with `c`: the first cluster has no member left and goes, in the same
    // transaction; the second one keeps `d`.
    let fourth = create(&fixture.cache(), &[ids[1], ids[2]]).unwrap();
    assert_eq!(fourth.size, 2);
    assert_eq!(fixture.store().cluster(second.id).unwrap().unwrap().size, 1);
    assert_eq!(fixture.store().cluster(first.id).unwrap(), None);
    assert_eq!(
        code(member_refs(&fixture.cache(), first.id)),
        "cluster_not_found"
    );
    // Its membership went with it: nothing is left dormant.
    let conn = Connection::open(index_path(&fixture.cache())).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM cluster_members", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 5);
    assert_eq!(
        fixture.layout(SortKey::Path),
        [
            ("a".into(), Some(third.id)),
            ("b".into(), Some(fourth.id)),
            ("c".into(), Some(fourth.id)),
            ("d".into(), Some(second.id)),
            ("e".into(), Some(third.id)),
        ]
    );
}

#[test]
fn creating_from_exactly_the_images_of_a_cluster_returns_that_cluster_unchanged() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c", "d"]);
    let pair = create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    let alone = create(&fixture.cache(), &[ids[3]]).unwrap();
    rename(&fixture.cache(), pair.id, Some("Pair")).unwrap();
    rename(&fixture.cache(), alone.id, Some("Alone")).unwrap();

    // The same images (in any order, repeated or with an unknown id): nothing changes.
    let again = create(&fixture.cache(), &[ids[1], 9999, ids[0], ids[1]]).unwrap();
    assert_eq!(
        (again.id, again.name.as_deref(), again.size),
        (pair.id, Some("Pair"), 2)
    );
    // A cluster of one image too.
    let again = create(&fixture.cache(), &[ids[3]]).unwrap();
    assert_eq!((again.id, again.name.as_deref()), (alone.id, Some("Alone")));
    let layout = fixture.layout(SortKey::Cluster);
    assert_eq!(layout[0].1, Some(pair.id));
    assert_eq!(layout[2].1, Some(alone.id));
    // No cluster was made: the next one has the next number.
    let next = create(&fixture.cache(), &[ids[2]]).unwrap();
    assert_eq!(next.id, alone.id + 1);
}

#[test]
fn a_part_of_a_cluster_or_more_than_a_cluster_is_a_new_cluster() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c"]);
    let pair = create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    // Part of it: `a` moves out and the pair keeps `b`.
    let part = create(&fixture.cache(), &[ids[0]]).unwrap();
    assert_ne!(part.id, pair.id);
    assert_eq!(fixture.store().cluster(pair.id).unwrap().unwrap().size, 1);
    // More than it: the cluster of `b` and an image of none.
    let more = create(&fixture.cache(), &[ids[1], ids[2]]).unwrap();
    assert_ne!(more.id, pair.id);
    assert_eq!(fixture.store().cluster(pair.id).unwrap(), None);
    // Images of two clusters, each whole: a new cluster, both are gone.
    let both = create(&fixture.cache(), &[ids[0], ids[1], ids[2]]).unwrap();
    assert_eq!(both.size, 3);
    assert_eq!(fixture.store().cluster(part.id).unwrap(), None);
    assert_eq!(fixture.store().cluster(more.id).unwrap(), None);
}

#[test]
fn a_failed_creation_changes_nothing() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let first = create(&fixture.cache(), &[ids[0]]).unwrap();
    assert_eq!(
        code(create(&fixture.cache(), &[999, 1000])),
        "image_not_found"
    );
    assert_eq!(code(create(&fixture.cache(), &[])), "invalid_argument");
    let too_many: Vec<i64> = (0..=MAX_CLUSTER_IMAGES as i64).collect();
    assert_eq!(
        code(create(&fixture.cache(), &too_many)),
        "invalid_argument"
    );
    assert_eq!(
        fixture.layout(SortKey::Path),
        [("a".into(), Some(first.id)), ("b".into(), None)]
    );
}

#[test]
fn unknown_ids_are_skipped_and_repeated_ids_count_once() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c"]);
    let cluster = create(&fixture.cache(), &[ids[2], 9999, ids[0], ids[2], ids[0]]).unwrap();
    assert_eq!(cluster.size, 2);
    assert_eq!(
        names(&member_refs(&fixture.cache(), cluster.id).unwrap()),
        [ids[0], ids[2]]
    );
}

#[test]
fn many_images_are_clustered_in_one_call() {
    let fixture = Fixture::new();
    let names: Vec<String> = (0..1203).map(|n| format!("img{n:05}")).collect();
    let refs: Vec<&str> = names.iter().map(String::as_str).collect();
    let ids = {
        let mut store = fixture.store();
        let ids = store
            .transaction(|store| {
                refs.iter()
                    .map(|name| {
                        store.upsert(&ImageData {
                            path: (*name).to_string(),
                            size: 1,
                            mtime_ns: 1,
                            ..ImageData::default()
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()
            })
            .unwrap();
        store.close().unwrap();
        ids
    };
    let cluster = create(&fixture.cache(), &ids).unwrap();
    assert_eq!(cluster.size, 1203);
    assert_eq!(
        member_refs(&fixture.cache(), cluster.id).unwrap().len(),
        1203
    );
}

#[test]
fn without_an_index_a_cluster_command_creates_nothing() {
    let fixture = Fixture::new();
    assert_eq!(code(create(&fixture.cache(), &[1])), "image_not_found");
    assert_eq!(
        code(rename(&fixture.cache(), 1, Some("x"))),
        "cluster_not_found"
    );
    assert_eq!(code(dissolve(&fixture.cache(), 1)), "cluster_not_found");
    assert_eq!(code(member_refs(&fixture.cache(), 1)), "cluster_not_found");
    assert!(!fixture.cache().exists());
}

// --- rename and dissolve --------------------------------------------------------------------

#[test]
fn a_cluster_is_renamed_with_a_trimmed_name_and_back_to_automatic() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let cluster = create(&fixture.cache(), &ids).unwrap();

    let renamed = rename(&fixture.cache(), cluster.id, Some("  Holiday 2024  ")).unwrap();
    assert_eq!(renamed.name.as_deref(), Some("Holiday 2024"));
    assert_eq!(renamed.size, 2);
    assert_eq!(
        fixture.records(SortKey::Path)[0].cluster_name.as_deref(),
        Some("Holiday 2024")
    );

    // Empty, blank or absent: the automatic name.
    for automatic in [Some(""), Some("   \t "), None] {
        rename(&fixture.cache(), cluster.id, Some("Named")).unwrap();
        let back = rename(&fixture.cache(), cluster.id, automatic).unwrap();
        assert_eq!(back.name, None, "{automatic:?}");
    }
    assert_eq!(fixture.records(SortKey::Path)[0].cluster_name, None);
}

#[test]
fn a_name_has_at_most_80_characters_and_no_control_character() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a"]);
    let cluster = create(&fixture.cache(), &ids).unwrap();

    // 80 characters, counted as characters (not bytes), after trimming.
    let exact = "é".repeat(80);
    let padded = format!("  {exact} ");
    assert_eq!(
        rename(&fixture.cache(), cluster.id, Some(&padded))
            .unwrap()
            .name
            .as_deref(),
        Some(exact.as_str())
    );
    for bad in ["x".repeat(81), "a\nb".to_string(), "tab\there".to_string()] {
        assert_eq!(
            code(rename(&fixture.cache(), cluster.id, Some(&bad))),
            "invalid_argument",
            "{bad:?}"
        );
    }
    // A refused name changed nothing.
    assert_eq!(
        fixture
            .store()
            .cluster(cluster.id)
            .unwrap()
            .unwrap()
            .name
            .as_deref(),
        Some(exact.as_str())
    );
    // A name that is not valid is `invalid_argument` even for a cluster that does not exist.
    assert_eq!(
        code(rename(&fixture.cache(), 999, Some(&"x".repeat(81)))),
        "invalid_argument"
    );
}

#[test]
fn renaming_an_unknown_cluster_fails() {
    let fixture = Fixture::new();
    fixture.rows(&["a"]);
    assert_eq!(
        code(rename(&fixture.cache(), 5, Some("x"))),
        "cluster_not_found"
    );
}

#[test]
fn dissolving_a_cluster_keeps_the_images_and_frees_them() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c"]);
    let first = create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    let second = create(&fixture.cache(), &[ids[2]]).unwrap();

    dissolve(&fixture.cache(), first.id).unwrap();
    assert_eq!(
        fixture.layout(SortKey::Path),
        [
            ("a".into(), None),
            ("b".into(), None),
            ("c".into(), Some(second.id)),
        ]
    );
    assert_eq!(fixture.store().count().unwrap(), 3);
    assert_eq!(
        code(dissolve(&fixture.cache(), first.id)),
        "cluster_not_found"
    );
    assert_eq!(
        code(member_refs(&fixture.cache(), first.id)),
        "cluster_not_found"
    );
    assert_eq!(
        code(rename(&fixture.cache(), first.id, None)),
        "cluster_not_found"
    );
    // The images can be grouped again, and the number of a dissolved cluster is not given again.
    let third = create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    assert!(third.id > second.id);
}

// --- members and the order ------------------------------------------------------------------

#[test]
fn the_members_come_with_their_cluster_in_one_snapshot() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c"]);
    let cluster = create(&fixture.cache(), &[ids[2], ids[0]]).unwrap();
    rename(&fixture.cache(), cluster.id, Some("Pair")).unwrap();
    let found = members(&fixture.cache(), cluster.id).unwrap();
    assert_eq!(found.cluster.id, cluster.id);
    assert_eq!(found.cluster.name.as_deref(), Some("Pair"));
    assert_eq!(found.cluster.size as usize, found.images.len());
    let json = serde_json::to_value(&found).unwrap();
    assert_eq!(json["cluster"]["name"], "Pair");
    assert_eq!(json["cluster"]["size"], 2);
    assert_eq!(json["images"][0]["id"], ids[0]);
}

#[test]
fn the_members_of_a_cluster_come_by_path_with_their_sizes() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["d", "B", "a", "c"]);
    let cluster = create(&fixture.cache(), &[ids[0], ids[1], ids[2]]).unwrap();
    let found = member_refs(&fixture.cache(), cluster.id).unwrap();
    // By path, ignoring case.
    assert_eq!(names(&found), [ids[2], ids[1], ids[0]]);
    assert_eq!(found[0], ImageRef::from((ids[2], 11)));
    assert_eq!(found[2].size, 11);
    assert_eq!(
        code(member_refs(&fixture.cache(), cluster.id + 1)),
        "cluster_not_found"
    );
}

#[test]
fn the_cluster_sort_lists_clusters_first_then_the_others_and_list_position_and_ids_agree() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["h", "a", "G", "b", "f", "c", "e", "d"]);
    // First cluster: h, c. Second cluster: b, G, a. Left alone: f, e, d.
    let first = create(&fixture.cache(), &[ids[0], ids[5]]).unwrap();
    let second = create(&fixture.cache(), &[ids[3], ids[2], ids[1]]).unwrap();

    let order = fixture.layout(SortKey::Cluster);
    assert_eq!(
        order,
        [
            ("c".into(), Some(first.id)),
            ("h".into(), Some(first.id)),
            ("a".into(), Some(second.id)),
            ("b".into(), Some(second.id)),
            ("G".into(), Some(second.id)),
            ("d".into(), None),
            ("e".into(), None),
            ("f".into(), None),
        ]
    );

    let store = fixture.store();
    let listed: Vec<i64> = store
        .list(SortKey::Cluster, 0, 100)
        .unwrap()
        .iter()
        .map(|record| record.id)
        .collect();
    // `position` is the offset at which `list` returns the image.
    for (offset, id) in listed.iter().enumerate() {
        assert_eq!(
            store.position(SortKey::Cluster, *id).unwrap(),
            Some(offset as u64)
        );
    }
    // `ids` (the sizes read) follow the same order, in pages too.
    let sized: Vec<i64> = store
        .list_sizes(SortKey::Cluster, 0, 100)
        .unwrap()
        .iter()
        .map(|(id, _)| *id)
        .collect();
    assert_eq!(sized, listed);
    let from_query = query::ids(
        &fixture.cache(),
        SortKey::Cluster,
        &CheckedFilter::none(),
        2,
        3,
    )
    .unwrap();
    assert_eq!(names(&from_query), listed[2..5]);
    let page = query::list(
        &fixture.cache(),
        &fixture.thumbnails(),
        SortKey::Cluster,
        &CheckedFilter::none(),
        3,
        2,
    )
    .unwrap();
    assert_eq!(
        page.iter().map(|view| view.record.id).collect::<Vec<_>>(),
        listed[3..5]
    );
    // The members of a cluster are the run of the order that starts at its first image.
    assert_eq!(
        names(&member_refs(&fixture.cache(), second.id).unwrap()),
        listed[2..5]
    );
}

#[test]
fn the_cluster_sort_follows_every_change_of_the_clusters_at_once() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b", "c"]);
    let order = |fixture: &Fixture| -> Vec<String> {
        fixture
            .layout(SortKey::Cluster)
            .into_iter()
            .map(|(name, _)| name)
            .collect()
    };
    assert_eq!(order(&fixture), ["a", "b", "c"]);
    let first = create(&fixture.cache(), &[ids[2]]).unwrap();
    assert_eq!(order(&fixture), ["c", "a", "b"]);
    let second = create(&fixture.cache(), &[ids[1]]).unwrap();
    assert_eq!(order(&fixture), ["c", "b", "a"]);
    dissolve(&fixture.cache(), first.id).unwrap();
    assert_eq!(order(&fixture), ["b", "a", "c"]);
    // Creation order, not a rename, decides.
    rename(&fixture.cache(), second.id, Some("Zebra")).unwrap();
    create(&fixture.cache(), &[ids[0]]).unwrap();
    assert_eq!(order(&fixture), ["b", "a", "c"]);
}

#[test]
fn the_other_sorts_and_the_similarity_rows_are_not_changed_by_the_clusters() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["b", "a", "c"]);
    let before: Vec<i64> = fixture
        .store()
        .similarity_rows()
        .unwrap()
        .iter()
        .map(|r| r.0)
        .collect();
    create(&fixture.cache(), &[ids[2], ids[0]]).unwrap();
    let store = fixture.store();
    let path_order: Vec<i64> = store
        .list(SortKey::Path, 0, 10)
        .unwrap()
        .iter()
        .map(|record| record.id)
        .collect();
    assert_eq!(path_order, [ids[1], ids[0], ids[2]]);
    let after: Vec<i64> = store
        .similarity_rows()
        .unwrap()
        .iter()
        .map(|r| r.0)
        .collect();
    assert_eq!(after, before);
}

// --- persistence ----------------------------------------------------------------------------

#[test]
fn clusters_survive_a_rescan_a_changed_file_and_a_file_that_goes_and_comes_back() {
    let fixture = Fixture::new();
    fixture.write_photos(&["a.jpg", "b.jpg", "c.jpg"]);
    fixture.scan();
    let ids = [
        fixture.id_of("a.jpg"),
        fixture.id_of("b.jpg"),
        fixture.id_of("c.jpg"),
    ];
    let cluster = create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    let layout = fixture.layout(SortKey::Cluster);

    // A rescan of the same files changes nothing.
    fixture.scan();
    assert_eq!(fixture.layout(SortKey::Cluster), layout);

    // A changed file (same path, new content and mtime) is re-indexed: same id, same cluster.
    write_jpeg(&fixture.photos().join("a.jpg"), &blob_image(80, 60, 99));
    File::options()
        .write(true)
        .open(fixture.photos().join("a.jpg"))
        .unwrap()
        .set_modified(SystemTime::now() + Duration::from_secs(120))
        .unwrap();
    fixture.scan();
    assert_eq!(fixture.id_of("a.jpg"), ids[0]);
    assert_eq!(fixture.layout(SortKey::Cluster), layout);
    assert_eq!(
        fixture.store().get(ids[0]).unwrap().unwrap().width,
        Some(80),
        "the file really was indexed again"
    );

    // A file that goes: the cluster counts only what is indexed; it gets its cluster back with
    // the file (membership is by path, the new row has a new id).
    fs::remove_file(fixture.photos().join("b.jpg")).unwrap();
    fixture.scan();
    assert_eq!(
        fixture.store().cluster(cluster.id).unwrap().unwrap().size,
        1
    );
    assert_eq!(
        names(&member_refs(&fixture.cache(), cluster.id).unwrap()),
        [ids[0]]
    );
    write_jpeg(&fixture.photos().join("b.jpg"), &blob_image(48, 32, 2));
    fixture.scan();
    assert_eq!(
        fixture.store().cluster(cluster.id).unwrap().unwrap().size,
        2
    );
    assert_ne!(fixture.id_of("b.jpg"), ids[1]);
    assert_eq!(
        fixture.layout(SortKey::Cluster)[..2],
        [
            ("a.jpg".into(), Some(cluster.id)),
            ("b.jpg".into(), Some(cluster.id))
        ]
    );
}

#[test]
fn a_cluster_whose_files_are_all_gone_is_collected_by_the_next_creation() {
    let fixture = Fixture::new();
    fixture.write_photos(&["a.jpg", "b.jpg", "c.jpg"]);
    fixture.scan();
    let gone = create(
        &fixture.cache(),
        &[fixture.id_of("a.jpg"), fixture.id_of("b.jpg")],
    )
    .unwrap();
    fs::remove_file(fixture.photos().join("a.jpg")).unwrap();
    fs::remove_file(fixture.photos().join("b.jpg")).unwrap();
    fixture.scan();
    // Invisible meanwhile: no image carries it.
    assert!(
        fixture
            .layout(SortKey::Cluster)
            .iter()
            .all(|(_, cluster)| cluster.is_none())
    );

    let kept = create(&fixture.cache(), &[fixture.id_of("c.jpg")]).unwrap();
    assert_eq!(fixture.store().cluster(gone.id).unwrap(), None);
    assert_eq!(fixture.store().cluster(kept.id).unwrap().unwrap().size, 1);
}

// --- schema ---------------------------------------------------------------------------------

#[test]
fn an_index_of_the_previous_schema_is_migrated_without_losing_a_row() {
    let fixture = Fixture::new();
    fs::create_dir_all(fixture.cache()).unwrap();
    {
        // What the previous version wrote: schema 1, no cluster table.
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
             INSERT INTO images (path, size, mtime_ns, scanned_at)
                 VALUES ('a.jpg', 10, 1, '2024-01-01T00:00:00Z'),
                        ('b.jpg', 20, 2, '2024-01-01T00:00:00Z');
             PRAGMA user_version = 1;",
        )
        .unwrap();
    }
    // Until a scan migrates it, the queries read it as empty and the cluster commands do nothing.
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
    assert_eq!(code(create(&fixture.cache(), &[1])), "image_not_found");

    let store = fixture.store();
    assert_eq!(
        store.schema_version().unwrap(),
        crate::library::index::SCHEMA_VERSION
    );
    let records = store.list(SortKey::Cluster, 0, 10).unwrap();
    assert_eq!(paths_of(&records), ["a.jpg", "b.jpg"]);
    assert!(records.iter().all(|record| record.cluster_id.is_none()));
    assert_eq!(records[1].size, 20);
    store.close().unwrap();
    let cluster = create(&fixture.cache(), &[records[1].id]).unwrap();
    assert_eq!(cluster.size, 1);
}

#[test]
fn the_cluster_commands_refuse_a_newer_schema() {
    let fixture = Fixture::new();
    fixture.rows(&["a"]);
    let conn = Connection::open(index_path(&fixture.cache())).unwrap();
    conn.pragma_update(None, "user_version", 99).unwrap();
    drop(conn);
    assert_eq!(code(create(&fixture.cache(), &[1])), "index_schema_too_new");
    assert_eq!(
        code(member_refs(&fixture.cache(), 1)),
        "index_schema_too_new"
    );
}

#[test]
fn the_index_can_be_deleted_after_the_cluster_commands() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let cluster = create(&fixture.cache(), &ids).unwrap();
    rename(&fixture.cache(), cluster.id, Some("x")).unwrap();
    member_refs(&fixture.cache(), cluster.id).unwrap();
    dissolve(&fixture.cache(), cluster.id).unwrap();
    let leftovers: Vec<String> = fs::read_dir(fixture.cache())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(leftovers, ["index.db"], "WAL files remain: {leftovers:?}");
    fs::remove_dir_all(fixture.tmp.path().join("session")).unwrap();
}

// --- concurrency ----------------------------------------------------------------------------

#[test]
fn a_cluster_write_waits_for_a_scan_batch_and_then_goes_through() {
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
    let cluster = create(&fixture.cache(), &ids).unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(100),
        "it did wait"
    );
    assert_eq!(cluster.size, 2);
    writer.join().unwrap();
    assert_eq!(fixture.store().count().unwrap(), 3);
}

#[test]
fn a_cluster_read_works_while_a_scan_writes() {
    let fixture = Fixture::new();
    let ids = fixture.rows(&["a", "b"]);
    let cluster = create(&fixture.cache(), &ids).unwrap();
    let mut scan = fixture.store();
    scan.transaction(|store| {
        store.upsert(&ImageData {
            path: "c".into(),
            size: 1,
            mtime_ns: 1,
            ..ImageData::default()
        })?;
        // The write is not committed: the reader sees the cluster as it was.
        assert_eq!(member_refs(&fixture.cache(), cluster.id).unwrap().len(), 2);
        Ok(())
    })
    .unwrap();
}
