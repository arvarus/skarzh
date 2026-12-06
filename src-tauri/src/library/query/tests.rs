use std::path::PathBuf;

use super::*;
use crate::library::index::{ImageData, ImageFilter, Stats};
use crate::library::thumbnail;

const NAME_A: &str = "0123456789abcdef0123456789abcdef.jpg";

struct Fixture {
    _tmp: tempfile::TempDir,
    cache: PathBuf,
    thumbnails: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("session").join("cache");
        let thumbnails = tmp.path().join("session").join("thumbnails");
        Self {
            _tmp: tmp,
            cache,
            thumbnails,
        }
    }

    fn store(&self) -> IndexStore {
        IndexStore::open_in(&self.cache).unwrap()
    }
}

fn data(path: &str, date: Option<&str>, hash: Option<u64>, thumb: Option<&str>) -> ImageData {
    ImageData {
        path: path.to_string(),
        size: 10,
        mtime_ns: 1,
        width: Some(40),
        height: Some(30),
        format: Some("jpeg".into()),
        date_taken: date.map(str::to_string),
        thumbnail: thumb.map(str::to_string),
        dhash: hash,
        ..ImageData::default()
    }
}

#[test]
fn without_an_index_everything_is_empty_and_nothing_is_created() {
    let fixture = Fixture::new();
    assert_eq!(
        stats(&fixture.cache, &CheckedFilter::none()).unwrap(),
        Stats::default()
    );
    let page = list(
        &fixture.cache,
        &fixture.thumbnails,
        SortKey::Path,
        &CheckedFilter::none(),
        0,
        10,
    )
    .unwrap();
    assert!(page.is_empty());
    assert_eq!(get(&fixture.cache, &fixture.thumbnails, 1).unwrap(), None);
    assert!(duplicate_groups(&fixture.cache, None).unwrap().is_empty());
    assert!(
        !fixture.cache.exists(),
        "a query must never create the cache folder"
    );
}

#[test]
fn stats_count_total_failed_and_hashed() {
    let fixture = Fixture::new();
    let store = fixture.store();
    store
        .upsert(&data(r"C:\a.jpg", None, Some(1), None))
        .unwrap();
    store.upsert(&data(r"C:\b.jpg", None, None, None)).unwrap();
    let mut broken = data(r"C:\c.jpg", None, None, None);
    broken.error = Some("decode: bad".into());
    store.upsert(&broken).unwrap();
    assert_eq!(
        stats(&fixture.cache, &CheckedFilter::none()).unwrap(),
        Stats {
            total: 3,
            failed: 1,
            hashed: 1,
            library_total: 3
        }
    );
}

#[test]
fn lists_pages_in_the_requested_order() {
    let fixture = Fixture::new();
    let store = fixture.store();
    store
        .upsert(&data(r"C:\b.jpg", Some("2024-01-02T00:00:00"), None, None))
        .unwrap();
    store
        .upsert(&data(r"C:\a.jpg", Some("2024-03-01T00:00:00"), None, None))
        .unwrap();
    store.upsert(&data(r"C:\c.jpg", None, None, None)).unwrap();
    let paths = |sort, offset, limit| -> Vec<String> {
        list(
            &fixture.cache,
            &fixture.thumbnails,
            sort,
            &CheckedFilter::none(),
            offset,
            limit,
        )
        .unwrap()
        .into_iter()
        .map(|view| view.record.data.path)
        .collect()
    };
    assert_eq!(
        paths(SortKey::Path, 0, 10),
        [r"C:\a.jpg", r"C:\b.jpg", r"C:\c.jpg"]
    );
    assert_eq!(
        paths(SortKey::DateTaken, 0, 10),
        [r"C:\b.jpg", r"C:\a.jpg", r"C:\c.jpg"]
    );
    assert_eq!(paths(SortKey::Path, 1, 1), [r"C:\b.jpg"]);
    assert_eq!(paths(SortKey::Path, 2, 10), [r"C:\c.jpg"]);
    assert!(paths(SortKey::Path, 3, 10).is_empty());
    assert!(paths(SortKey::Path, 0, 0).is_empty());
}

#[test]
fn the_position_of_an_image_is_its_offset_in_the_list() {
    let fixture = Fixture::new();
    assert_eq!(
        position(&fixture.cache, SortKey::Path, &CheckedFilter::none(), 1).unwrap(),
        None
    );
    assert!(
        !fixture.cache.exists(),
        "a query must never create the cache folder"
    );
    let store = fixture.store();
    store
        .upsert(&data(r"C:\b.jpg", Some("2024-01-02T00:00:00"), None, None))
        .unwrap();
    store
        .upsert(&data(r"C:\a.jpg", Some("2024-03-01T00:00:00"), None, None))
        .unwrap();
    store.upsert(&data(r"C:\c.jpg", None, None, None)).unwrap();
    for sort in [SortKey::Path, SortKey::DateTaken] {
        let page = list(
            &fixture.cache,
            &fixture.thumbnails,
            sort,
            &CheckedFilter::none(),
            0,
            10,
        )
        .unwrap();
        for (offset, view) in page.iter().enumerate() {
            assert_eq!(
                position(&fixture.cache, sort, &CheckedFilter::none(), view.record.id).unwrap(),
                Some(offset as u64),
                "{sort:?}"
            );
        }
        assert_eq!(
            position(&fixture.cache, sort, &CheckedFilter::none(), 9999).unwrap(),
            None
        );
    }
}

#[test]
fn the_ids_of_a_range_follow_the_list_with_their_sizes() {
    let fixture = Fixture::new();
    assert!(
        ids(&fixture.cache, SortKey::Path, &CheckedFilter::none(), 0, 10)
            .unwrap()
            .is_empty()
    );
    assert!(
        !fixture.cache.exists(),
        "a query must never create the cache folder"
    );
    let store = fixture.store();
    for (path, date, size) in [
        (r"C:\b.jpg", Some("2024-01-02T00:00:00"), 20),
        (r"C:\a.jpg", Some("2024-03-01T00:00:00"), 10),
        (r"C:\c.jpg", None, 30),
    ] {
        store
            .upsert(&ImageData {
                size,
                ..data(path, date, None, None)
            })
            .unwrap();
    }
    for sort in [SortKey::Path, SortKey::DateTaken] {
        let listed = list(
            &fixture.cache,
            &fixture.thumbnails,
            sort,
            &CheckedFilter::none(),
            0,
            10,
        )
        .unwrap();
        let expected: Vec<ImageRef> = listed
            .iter()
            .map(|view| ImageRef {
                id: view.record.id,
                size: view.record.data.size,
            })
            .collect();
        assert_eq!(
            ids(&fixture.cache, sort, &CheckedFilter::none(), 0, 10).unwrap(),
            expected
        );
        assert_eq!(
            ids(&fixture.cache, sort, &CheckedFilter::none(), 1, 1).unwrap(),
            expected[1..2]
        );
        assert_eq!(
            ids(&fixture.cache, sort, &CheckedFilter::none(), 2, 10).unwrap(),
            expected[2..]
        );
        // Beyond the end, and an empty range.
        assert!(
            ids(&fixture.cache, sort, &CheckedFilter::none(), 3, 10)
                .unwrap()
                .is_empty()
        );
        assert!(
            ids(&fixture.cache, sort, &CheckedFilter::none(), 100, 10)
                .unwrap()
                .is_empty()
        );
        assert!(
            ids(&fixture.cache, sort, &CheckedFilter::none(), 0, 0)
                .unwrap()
                .is_empty()
        );
    }
    let sizes: Vec<u64> = ids(&fixture.cache, SortKey::Path, &CheckedFilter::none(), 0, 10)
        .unwrap()
        .iter()
        .map(|image| image.size)
        .collect();
    assert_eq!(sizes, [10, 20, 30]);
}

#[test]
fn the_ids_of_a_range_are_capped() {
    let fixture = Fixture::new();
    let mut store = fixture.store();
    store
        .transaction(|store| {
            for n in 0..(MAX_IDS_PAGE + 5) {
                store.upsert(&data(&format!(r"C:\img{n:06}.jpg"), None, None, None))?;
            }
            Ok(())
        })
        .unwrap();
    let first = ids(
        &fixture.cache,
        SortKey::Path,
        &CheckedFilter::none(),
        0,
        u64::MAX,
    )
    .unwrap();
    assert_eq!(first.len() as u64, MAX_IDS_PAGE);
    let rest = ids(
        &fixture.cache,
        SortKey::Path,
        &CheckedFilter::none(),
        MAX_IDS_PAGE,
        u64::MAX,
    )
    .unwrap();
    assert_eq!(rest.len(), 5);
    assert!(first.iter().chain(&rest).all(|image| image.size == 10));
}

#[test]
fn the_page_size_is_capped() {
    let fixture = Fixture::new();
    let mut store = fixture.store();
    store
        .transaction(|store| {
            for n in 0..(MAX_PAGE_SIZE + 5) {
                store.upsert(&data(&format!(r"C:\img{n:05}.jpg"), None, None, None))?;
            }
            Ok(())
        })
        .unwrap();
    let page = list(
        &fixture.cache,
        &fixture.thumbnails,
        SortKey::Path,
        &CheckedFilter::none(),
        0,
        50_000,
    )
    .unwrap();
    assert_eq!(page.len() as u64, MAX_PAGE_SIZE);
    let rest = list(
        &fixture.cache,
        &fixture.thumbnails,
        SortKey::Path,
        &CheckedFilter::none(),
        MAX_PAGE_SIZE,
        u64::MAX,
    )
    .unwrap();
    assert_eq!(rest.len(), 5);
}

#[test]
fn queries_work_while_a_writer_has_the_index_open() {
    let fixture = Fixture::new();
    let mut writer = fixture.store();
    writer
        .upsert(&data(r"C:\a.jpg", None, Some(1), None))
        .unwrap();
    writer
        .transaction(|store| {
            store.upsert(&data(r"C:\b.jpg", None, Some(2), None))?;
            // The write is not committed yet: a reader sees the committed state.
            assert_eq!(
                stats(&fixture.cache, &CheckedFilter::none()).unwrap().total,
                1
            );
            Ok(())
        })
        .unwrap();
    assert_eq!(
        stats(&fixture.cache, &CheckedFilter::none()).unwrap().total,
        2
    );
}

#[test]
fn an_image_gets_the_absolute_path_of_its_thumbnail() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let id = store
        .upsert(&data(r"C:\a.jpg", None, None, Some(NAME_A)))
        .unwrap();
    store.upsert(&data(r"C:\b.jpg", None, None, None)).unwrap();

    let view = get(&fixture.cache, &fixture.thumbnails, id)
        .unwrap()
        .unwrap();
    assert_eq!(
        view.thumbnail_path.as_deref(),
        fixture.thumbnails.join(NAME_A).to_str()
    );
    assert!(PathBuf::from(view.thumbnail_path.unwrap()).is_absolute());

    let page = list(
        &fixture.cache,
        &fixture.thumbnails,
        SortKey::Path,
        &CheckedFilter::none(),
        0,
        10,
    )
    .unwrap();
    assert!(page[0].thumbnail_path.is_some());
    assert_eq!(page[1].thumbnail_path, None);
    assert_eq!(
        get(&fixture.cache, &fixture.thumbnails, id + 100).unwrap(),
        None
    );
}

#[test]
fn only_exact_thumbnail_names_produce_a_path() {
    let dir = PathBuf::from(r"C:\data\session\thumbnails");
    let key = thumbnail::key("x", 1, 2);
    let good = thumbnail::file_name(&key);
    assert_eq!(
        thumbnail_path(&dir, Some(&good)),
        Some(dir.join(&good).to_str().unwrap().to_string())
    );
    assert_eq!(thumbnail_path(&dir, None), None);
    for bad in [
        "",
        "..",
        r"..\secret.jpg",
        "../secret.jpg",
        &format!(r"..\{good}"),
        &format!("sub/{good}"),
        &format!(r"sub\{good}"),
        &format!(r"C:\{good}"),
        &format!("{good}.tmp"),
        &format!("{good} "),
        &good.to_uppercase(),
        "photo.jpg",
        &format!("{key}.png"),
    ] {
        assert_eq!(thumbnail_path(&dir, Some(bad)), None, "{bad:?}");
    }
}

#[test]
fn a_hostile_name_in_the_index_gives_no_path() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let id = store
        .upsert(&data(r"C:\a.jpg", None, None, Some(r"..\..\..\secret.jpg")))
        .unwrap();
    let view = get(&fixture.cache, &fixture.thumbnails, id)
        .unwrap()
        .unwrap();
    assert_eq!(view.thumbnail_path, None);
}

#[test]
fn images_serialise_in_camel_case_with_the_thumbnail_path() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let id = store
        .upsert(&data(
            r"C:\a.jpg",
            Some("2024-07-14T10:00:00"),
            Some(0xAB),
            Some(NAME_A),
        ))
        .unwrap();
    let view = get(&fixture.cache, &fixture.thumbnails, id)
        .unwrap()
        .unwrap();
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(json["id"], id);
    assert_eq!(json["path"], r"C:\a.jpg");
    assert_eq!(json["dateTaken"], "2024-07-14T10:00:00");
    assert_eq!(json["thumbnail"], NAME_A);
    assert_eq!(json["dhash"], "00000000000000ab");
    assert!(json["scannedAt"].is_string());
    assert_eq!(
        json["thumbnailPath"],
        fixture.thumbnails.join(NAME_A).to_str().unwrap()
    );
    assert!(json.get("mtimeNs").is_none());
    assert_eq!(json["modifiedMs"], 0);
}

#[test]
fn the_modification_time_is_given_in_milliseconds() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let mut image = data(r"C:.jpg", None, None, None);
    // 2024-07-14T10:00:00.123456789Z, which in nanoseconds is over 2^53.
    image.mtime_ns = 1_720_951_200_123_456_789;
    let id = store.upsert(&image).unwrap();
    let view = get(&fixture.cache, &fixture.thumbnails, id)
        .unwrap()
        .unwrap();
    assert_eq!(view.modified_ms, 1_720_951_200_123);
    let json = serde_json::to_value(&view).unwrap();
    assert_eq!(json["modifiedMs"], 1_720_951_200_123_i64);
}

#[test]
fn groups_duplicates_with_the_default_and_a_custom_distance() {
    let fixture = Fixture::new();
    let store = fixture.store();
    let a = store
        .upsert(&data(r"C:\a.jpg", None, Some(0), None))
        .unwrap();
    // 3 bits away from a.
    let b = store
        .upsert(&data(r"C:\b.jpg", None, Some(0b111), None))
        .unwrap();
    // 10 bits away from a.
    let c = store
        .upsert(&data(r"C:\c.jpg", None, Some(0x3FF), None))
        .unwrap();
    store.upsert(&data(r"C:\d.jpg", None, None, None)).unwrap();

    assert_eq!(
        duplicate_groups(&fixture.cache, None).unwrap(),
        [vec![a, b]]
    );
    assert_eq!(
        duplicate_groups(&fixture.cache, Some(i64::from(DEFAULT_MAX_DISTANCE))).unwrap(),
        [vec![a, b]]
    );
    assert!(
        duplicate_groups(&fixture.cache, Some(2))
            .unwrap()
            .is_empty()
    );
    assert!(
        duplicate_groups(&fixture.cache, Some(0))
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        duplicate_groups(&fixture.cache, Some(10)).unwrap(),
        [vec![a, b, c]]
    );
    assert_eq!(
        duplicate_groups(&fixture.cache, Some(64)).unwrap(),
        [vec![a, b, c]]
    );
}

#[test]
fn a_distance_out_of_range_is_refused() {
    let fixture = Fixture::new();
    fixture.store();
    for bad in [-1, 65, i64::MAX, i64::MIN] {
        let error = duplicate_groups(&fixture.cache, Some(bad)).unwrap_err();
        assert_eq!(error.code(), "invalid_argument", "{bad}");
    }
    // The bounds themselves are fine, even without any index.
    let nothing = Fixture::new();
    assert!(
        duplicate_groups(&nothing.cache, Some(0))
            .unwrap()
            .is_empty()
    );
    assert!(
        duplicate_groups(&nothing.cache, Some(64))
            .unwrap()
            .is_empty()
    );
    // And the range is checked before the index is looked at.
    assert!(duplicate_groups(&nothing.cache, Some(65)).is_err());
}

#[test]
fn library_errors_keep_their_code() {
    let error = QueryError::from(LibraryError::Io("x".into()));
    assert_eq!(error.code(), "io");
}

// --- Filter -----------------------------------------------------------------------------------

fn filter_named(pattern: &str) -> CheckedFilter {
    ImageFilter {
        name: Some(pattern.to_string()),
        ..ImageFilter::default()
    }
    .check()
    .unwrap()
}

#[test]
fn a_filter_is_checked_into_an_invalid_argument_or_kept_empty() {
    assert!(parse_filter(None).unwrap().is_empty());
    assert!(
        parse_filter(Some(&ImageFilter::default()))
            .unwrap()
            .is_empty()
    );
    let bad = ImageFilter {
        min_size: Some(2),
        max_size: Some(1),
        ..ImageFilter::default()
    };
    let error = parse_filter(Some(&bad)).unwrap_err();
    assert_eq!(error.code(), "invalid_argument");
    assert!(error.to_string().contains("minSize"));
}

#[test]
fn the_filtered_reads_agree_and_the_stats_keep_the_whole_total() {
    let fixture = Fixture::new();
    let store = fixture.store();
    for (path, date) in [
        (r"C:\p\b.jpg", None),
        (r"C:\p\A.jpg", Some("2024-01-01T00:00:00")),
        (r"C:\p\c.png", Some("2023-05-05T00:00:00")),
        (r"C:\p\d.jpg", None),
    ] {
        store.upsert(&data(path, date, Some(1), None)).unwrap();
    }
    drop(store);
    let filter = filter_named("*.jpg");
    for sort in [SortKey::Path, SortKey::DateTaken, SortKey::Cluster] {
        let page = list(&fixture.cache, &fixture.thumbnails, sort, &filter, 1, 10).unwrap();
        let ranged = ids(&fixture.cache, sort, &filter, 1, 10).unwrap();
        assert_eq!(page.len(), 2, "{sort:?}");
        assert_eq!(
            ranged.iter().map(|image| image.id).collect::<Vec<_>>(),
            page.iter().map(|view| view.record.id).collect::<Vec<_>>()
        );
        for (offset, view) in page.iter().enumerate() {
            assert_eq!(
                position(&fixture.cache, sort, &filter, view.record.id).unwrap(),
                Some(offset as u64 + 1)
            );
        }
        // The one that does not pass has no position.
        assert_eq!(position(&fixture.cache, sort, &filter, 3).unwrap(), None);
    }
    let stats = stats(&fixture.cache, &filter).unwrap();
    assert_eq!((stats.total, stats.hashed, stats.library_total), (3, 3, 4));
}

#[test]
fn the_extensions_are_listed_and_the_filtered_reads_of_a_session_without_an_index_are_empty() {
    let fixture = Fixture::new();
    let filter = filter_named("*");
    assert!(extensions(&fixture.cache).unwrap().is_empty());
    assert!(
        list(
            &fixture.cache,
            &fixture.thumbnails,
            SortKey::Path,
            &filter,
            0,
            10
        )
        .unwrap()
        .is_empty()
    );
    assert!(
        ids(&fixture.cache, SortKey::Path, &filter, 0, 10)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        position(&fixture.cache, SortKey::Path, &filter, 1).unwrap(),
        None
    );
    assert_eq!(stats(&fixture.cache, &filter).unwrap(), Stats::default());
    // Nothing was created.
    assert!(!fixture.cache.exists());

    let store = fixture.store();
    for path in [r"C:\a.JPG", r"C:\b.jpg", r"C:\c.png", r"C:\noext"] {
        store.upsert(&data(path, None, None, None)).unwrap();
    }
    drop(store);
    let listed: Vec<(String, u64)> = extensions(&fixture.cache)
        .unwrap()
        .into_iter()
        .map(|entry| (entry.extension, entry.count))
        .collect();
    assert_eq!(listed, [("jpg".to_string(), 2), ("png".to_string(), 1)]);
}
