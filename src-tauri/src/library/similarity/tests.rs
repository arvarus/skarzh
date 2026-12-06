use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;

use super::*;
use crate::library::index::{ImageData, ImageFilter};
use crate::library::testutil::Lcg;

/// Rows already in path order: ids 1 to n, hashes as given.
fn rows(hashes: &[Option<u64>]) -> Vec<(i64, Option<u64>)> {
    hashes
        .iter()
        .enumerate()
        .map(|(n, hash)| (n as i64 + 1, *hash))
        .collect()
}

const FAR: u64 = u64::MAX;

#[test]
fn groups_come_first_then_singletons_then_unhashed() {
    // By path: 1 alone, 2 unhashed, 3 ~ 5, 4 alone, 6 unhashed, 7 ~ 8 ~ 9.
    let ordered = order(
        &rows(&[
            Some(0xAAAA_AAAA_AAAA_AAAA),
            None,
            Some(0),
            Some(0x00FF_FF00_00FF_FF00),
            Some(0b1),
            None,
            Some(FAR),
            Some(FAR - 1),
            Some(FAR - 3),
        ]),
        5,
    );
    // The group of three first, then the pair, then the singletons by path, then no hash.
    assert_eq!(ordered, [7, 8, 9, 3, 5, 1, 4, 2, 6]);
}

#[test]
fn inside_a_group_the_images_follow_the_path_not_the_id() {
    // Ids are not in path order here: the position is the rank by path.
    let rows = vec![(30, Some(0)), (10, Some(1)), (20, Some(0b11))];
    assert_eq!(order(&rows, 5), [30, 10, 20]);
}

#[test]
fn groups_of_the_same_size_are_ordered_by_the_path_of_their_first_image() {
    // Pair B (ranks 0 and 2) starts before pair A (ranks 1 and 4) by path, whatever the ids.
    let rows = vec![
        (50, Some(0xFF)),
        (40, Some(0)),
        (30, Some(0xFE)),
        (20, Some(FAR)),
        (10, Some(1)),
    ];
    assert_eq!(order(&rows, 2), [50, 30, 40, 10, 20]);
    // A larger group comes first even when it starts later.
    let rows = vec![
        (1, Some(0)),
        (2, Some(0xF0F0_F0F0_F0F0_F0F0)),
        (3, Some(0xF0F0_F0F0_F0F0_F0F1)),
        (4, Some(0xF0F0_F0F0_F0F0_F0F3)),
        (5, Some(1)),
    ];
    assert_eq!(order(&rows, 2), [2, 3, 4, 1, 5]);
}

#[test]
fn the_distance_changes_the_groups() {
    let rows = rows(&[Some(0), Some(0xFF), Some(0), Some(0xFF)]);
    // Strict: only the identical hashes are together.
    assert_eq!(order(&rows, 0), [1, 3, 2, 4]);
    // Wide: everything is one group, in path order.
    assert_eq!(order(&rows, 10), [1, 2, 3, 4]);
}

#[test]
fn an_empty_library_has_an_empty_order() {
    assert!(order(&[], 5).is_empty());
    assert_eq!(order(&rows(&[None, None]), 5), [1, 2]);
}

#[test]
fn every_row_appears_once() {
    let mut random = Lcg::new(3);
    let hashes: Vec<Option<u64>> = (0..300)
        .map(|_| {
            let base = u64::from(random.next_u32() % 4) << 60;
            (!random.next_u32().is_multiple_of(10))
                .then_some(base | u64::from(random.next_u32() % 64))
        })
        .collect();
    let rows = rows(&hashes);
    let mut ordered = order(&rows, 10);
    ordered.sort_unstable();
    let expected: Vec<i64> = (1..=300).collect();
    assert_eq!(ordered, expected);
}

// --- The cache ------------------------------------------------------------------------------

fn counted(counter: &AtomicUsize, ids: Vec<i64>) -> Result<Vec<i64>, ()> {
    counter.fetch_add(1, Ordering::SeqCst);
    Ok(ids)
}

#[test]
fn the_same_key_is_computed_once() {
    let cache = SimilarityCache::new();
    let computed = AtomicUsize::new(0);
    let (first, generation) = cache
        .get_or_compute(5, || counted(&computed, vec![1, 2]))
        .unwrap();
    let (second, again) = cache
        .get_or_compute(5, || counted(&computed, vec![9]))
        .unwrap();
    assert_eq!(computed.load(Ordering::SeqCst), 1);
    assert_eq!((&*first, generation), (&*second, again));
    assert_eq!(&*first, [1, 2]);
    // Another distance is another entry.
    let (other, _) = cache
        .get_or_compute(2, || counted(&computed, vec![3]))
        .unwrap();
    assert_eq!(&*other, [3]);
    assert_eq!(computed.load(Ordering::SeqCst), 2);
    assert_eq!(cache.len(), 2);
}

#[test]
fn a_new_generation_recomputes_and_drops_the_old_entries() {
    let cache = SimilarityCache::new();
    let computed = AtomicUsize::new(0);
    cache
        .get_or_compute(5, || counted(&computed, vec![1]))
        .unwrap();
    cache
        .get_or_compute(2, || counted(&computed, vec![1]))
        .unwrap();
    cache.bump();
    let (order, generation) = cache
        .get_or_compute(5, || counted(&computed, vec![1, 2]))
        .unwrap();
    assert_eq!(computed.load(Ordering::SeqCst), 3);
    assert_eq!((&*order, generation), (&[1, 2][..], cache.generation()));
    assert_eq!(cache.len(), 1, "the entries of the old generation are gone");
}

#[test]
fn only_the_last_distances_are_kept() {
    let cache = SimilarityCache::new();
    let computed = AtomicUsize::new(0);
    for distance in 0..5 {
        cache
            .get_or_compute(distance, || counted(&computed, vec![]))
            .unwrap();
    }
    assert_eq!(cache.len(), MAX_CACHED);
    // The latest is still there, the oldest was dropped.
    cache
        .get_or_compute(4, || counted(&computed, vec![]))
        .unwrap();
    assert_eq!(computed.load(Ordering::SeqCst), 5);
    cache
        .get_or_compute(0, || counted(&computed, vec![]))
        .unwrap();
    assert_eq!(computed.load(Ordering::SeqCst), 6);
}

#[test]
fn a_failed_computation_leaves_nothing_behind() {
    let cache = SimilarityCache::new();
    assert_eq!(
        cache.get_or_compute(5, || Err::<Vec<i64>, _>("boom")).err(),
        Some("boom")
    );
    assert!(cache.is_empty());
    let (order, _) = cache.get_or_compute(5, || Ok::<_, &str>(vec![7])).unwrap();
    assert_eq!(&*order, [7]);
}

#[test]
fn a_panicking_computation_leaves_nothing_behind() {
    let cache = SimilarityCache::new();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = cache.get_or_compute::<()>(5, || panic!("boom"));
    }));
    assert!(result.is_err());
    assert!(cache.is_empty());
    assert!(cache.get_or_compute(5, || Ok::<_, ()>(vec![1])).is_ok());
}

/// Waits, without sleeping for a fixed time, until `condition` holds.
fn wait_until(condition: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !condition() {
        assert!(Instant::now() < deadline, "timeout");
        thread::yield_now();
    }
}

#[test]
fn two_callers_of_the_same_key_compute_once() {
    let cache = SimilarityCache::new();
    let computed = AtomicUsize::new(0);
    let (started_tx, started) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    thread::scope(|scope| {
        let (cache, computed) = (&cache, &computed);
        let owner = scope.spawn(move || {
            cache
                .get_or_compute(5, || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    counted(computed, vec![1, 2, 3])
                })
                .unwrap()
        });
        started.recv().unwrap();
        // The second caller finds the computation in progress and waits for it.
        let waiter = scope.spawn(move || {
            cache
                .get_or_compute(5, || counted(computed, vec![9]))
                .unwrap()
        });
        wait_until(|| cache.waiting.load(Ordering::SeqCst) == 1);
        assert!(!waiter.is_finished());
        release.send(()).unwrap();
        let (a, _) = owner.join().unwrap();
        let (b, _) = waiter.join().unwrap();
        assert_eq!(&*a, [1, 2, 3]);
        assert_eq!(&*b, [1, 2, 3]);
    });
    assert_eq!(computed.load(Ordering::SeqCst), 1);
}

#[test]
fn a_waiter_starts_over_when_the_owner_fails() {
    let cache = SimilarityCache::new();
    let (started_tx, started) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    thread::scope(|scope| {
        let cache = &cache;
        let owner = scope.spawn(move || {
            cache.get_or_compute(5, || {
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                Err::<Vec<i64>, _>("boom")
            })
        });
        started.recv().unwrap();
        let waiter = scope.spawn(move || cache.get_or_compute(5, || Ok::<_, &str>(vec![4])));
        wait_until(|| cache.waiting.load(Ordering::SeqCst) == 1);
        release.send(()).unwrap();
        assert_eq!(owner.join().unwrap().err(), Some("boom"));
        let (order, _) = waiter.join().unwrap().unwrap();
        assert_eq!(&*order, [4]);
    });
}

#[test]
fn one_order_is_computed_at_a_time() {
    let cache = SimilarityCache::new();
    let active = AtomicUsize::new(0);
    let overlaps = AtomicUsize::new(0);
    let (started_tx, started) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let second_started = AtomicBool::new(false);
    thread::scope(|scope| {
        let (cache, active, overlaps, second_started) =
            (&cache, &active, &overlaps, &second_started);
        let first = scope.spawn(move || {
            cache
                .get_or_compute(1, || {
                    active.fetch_add(1, Ordering::SeqCst);
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok::<_, ()>(vec![1])
                })
                .unwrap()
        });
        started.recv().unwrap();
        // Another distance waits for its turn, and starts only when the first one ended.
        let second = scope.spawn(move || {
            cache
                .get_or_compute(2, || {
                    second_started.store(true, Ordering::SeqCst);
                    if active.fetch_add(1, Ordering::SeqCst) != 0 {
                        overlaps.fetch_add(1, Ordering::SeqCst);
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok::<_, ()>(vec![2])
                })
                .unwrap()
        });
        wait_until(|| cache.queued.load(Ordering::SeqCst) == 1);
        assert!(!second_started.load(Ordering::SeqCst));
        release.send(()).unwrap();
        assert_eq!(&*first.join().unwrap().0, [1]);
        assert_eq!(&*second.join().unwrap().0, [2]);
    });
    assert_eq!(overlaps.load(Ordering::SeqCst), 0);
}

#[test]
fn a_computation_in_flight_is_never_evicted_and_new_callers_join_it() {
    let cache = SimilarityCache::new();
    let computed = AtomicUsize::new(0);
    let (started_tx, started) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    thread::scope(|scope| {
        let (cache, computed) = (&cache, &computed);
        let first = scope.spawn(move || {
            cache
                .get_or_compute(0, || {
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    counted(computed, vec![0])
                })
                .unwrap()
        });
        started.recv().unwrap();
        // More distances than the cache keeps, all waiting for their turn behind the first.
        let others: Vec<_> = (1..=MAX_CACHED as u32)
            .map(|distance| {
                scope.spawn(move || {
                    cache
                        .get_or_compute(distance, || counted(computed, vec![i64::from(distance)]))
                        .unwrap()
                })
            })
            .collect();
        wait_until(|| cache.queued.load(Ordering::SeqCst) == MAX_CACHED);
        assert_eq!(cache.len(), MAX_CACHED + 1, "nothing in flight is evicted");
        // The first distance again: it joins the computation of the first caller.
        let joiner = scope.spawn(move || {
            cache
                .get_or_compute(0, || counted(computed, vec![99]))
                .unwrap()
        });
        wait_until(|| cache.waiting.load(Ordering::SeqCst) == 1);
        release.send(()).unwrap();
        assert_eq!(&*first.join().unwrap().0, [0]);
        assert_eq!(&*joiner.join().unwrap().0, [0]);
        for other in others {
            other.join().unwrap();
        }
    });
    // One computation per distance, none for the joiner.
    assert_eq!(computed.load(Ordering::SeqCst), MAX_CACHED + 1);
    assert_eq!(cache.len(), MAX_CACHED, "trimmed once everything is ready");
}

#[test]
fn progress_bumps_the_generation_lazily_without_losing_a_report() {
    let cache = SimilarityCache::new();
    let start = Instant::now();
    // The first report bumps at once.
    assert!(cache.note_progress(start));
    assert_eq!(cache.generation_at(start), 1);
    // A second one, within the interval, only marks the cache dirty...
    assert!(!cache.note_progress(start + BUMP_INTERVAL / 2));
    assert_eq!(cache.generation_at(start + BUMP_INTERVAL / 2), 1);
    // ...and the next look once the interval has elapsed finds the bump.
    assert_eq!(cache.generation_at(start + BUMP_INTERVAL), 2);
    // Nothing is pending any more.
    assert_eq!(cache.generation_at(start + BUMP_INTERVAL * 5), 2);
    // A report after the interval bumps at once.
    assert!(cache.note_progress(start + BUMP_INTERVAL * 6));
    assert_eq!(cache.generation_at(start + BUMP_INTERVAL * 6), 3);
}

#[test]
fn a_hard_bump_covers_the_pending_reports_and_the_epoch_moves_only_when_asked() {
    let cache = SimilarityCache::new();
    let start = Instant::now();
    let later = start + BUMP_INTERVAL * 3;
    cache.note_progress(start);
    cache.note_progress(start + BUMP_INTERVAL / 4);
    assert_eq!((cache.generation_at(start), cache.epoch()), (1, 0));
    cache.bump();
    assert_eq!((cache.generation_at(later), cache.epoch()), (2, 0));
    cache.bump_epoch();
    assert_eq!((cache.generation_at(later), cache.epoch()), (3, 1));
}

// --- Pages ----------------------------------------------------------------------------------

struct Fixture {
    _tmp: tempfile::TempDir,
    cache: PathBuf,
    thumbnails: PathBuf,
    job: LibraryJob,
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
            job: LibraryJob::new(),
        }
    }

    fn store(&self) -> IndexStore {
        IndexStore::open_in(&self.cache).unwrap()
    }

    /// Adds images named `name` with the given hashes; returns their ids.
    fn add(&self, images: &[(&str, Option<u64>)]) -> Vec<i64> {
        let store = self.store();
        images
            .iter()
            .map(|(name, hash)| {
                store
                    .upsert(&ImageData {
                        path: format!(r"C:\photos\{name}"),
                        size: 1,
                        mtime_ns: 1,
                        dhash: *hash,
                        ..ImageData::default()
                    })
                    .unwrap()
            })
            .collect()
    }

    /// The ids of a range of the order, as `list_ids` serves them.
    fn range(&self, distance: u32, offset: u64, limit: u64) -> Vec<ImageRef> {
        list_ids(
            &self.job,
            &self.cache,
            distance,
            &CheckedFilter::none(),
            offset,
            limit,
        )
        .unwrap()
    }

    fn page(&self, distance: u32, offset: u64, limit: u64) -> Vec<String> {
        list_page(
            &self.job,
            &self.cache,
            &self.thumbnails,
            distance,
            &CheckedFilter::none(),
            offset,
            limit,
        )
        .unwrap()
        .into_iter()
        .map(|view| {
            view.record
                .data
                .path
                .trim_start_matches(r"C:\photos\")
                .to_string()
        })
        .collect()
    }
}

/// Three pairs, a singleton and two images without a hash, inserted in a scrambled order.
fn sample(fixture: &Fixture) -> Vec<i64> {
    fixture.add(&[
        ("z-pair2-b.jpg", Some(FAR - 1)),
        ("bad.jpg", None),
        ("m-single.jpg", Some(0x0F0F_0F0F_0F0F_0F0F)),
        ("a-pair1-b.jpg", Some(1)),
        ("Z-pair2-a.jpg", Some(FAR)),
        ("b-pair3-a.jpg", Some(0xF0F0_0000_0000_0000)),
        ("a-pair1-a.jpg", Some(0)),
        ("b-pair3-b.jpg", Some(0xF0F0_0000_0000_0001)),
        ("corrupt.jpg", None),
    ])
}

// The pairs are ordered by the path of their first image (a, b, Z: case-insensitive), the
// singleton follows, the images without a hash are last.
const SAMPLE_ORDER: [&str; 9] = [
    "a-pair1-a.jpg",
    "a-pair1-b.jpg",
    "b-pair3-a.jpg",
    "b-pair3-b.jpg",
    "Z-pair2-a.jpg",
    "z-pair2-b.jpg",
    "m-single.jpg",
    "bad.jpg",
    "corrupt.jpg",
];

#[test]
fn a_page_is_the_similarity_order_of_the_index() {
    let fixture = Fixture::new();
    sample(&fixture);
    assert_eq!(fixture.page(5, 0, 100), SAMPLE_ORDER);
    let views = list_page(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        5,
        &CheckedFilter::none(),
        0,
        1,
    )
    .unwrap();
    assert_eq!(views.len(), 1);
    assert_eq!(views[0].record.data.dhash, Some(0));
}

#[test]
fn groups_stay_contiguous_across_page_boundaries() {
    let fixture = Fixture::new();
    sample(&fixture);
    for size in 1..=9 {
        let mut pages = Vec::new();
        for offset in (0..9).step_by(size) {
            pages.extend(fixture.page(5, offset as u64, size as u64));
        }
        assert_eq!(pages, SAMPLE_ORDER, "pages of {size}");
    }
    assert!(fixture.page(5, 9, 10).is_empty());
    assert!(fixture.page(5, 1000, 10).is_empty());
    assert!(fixture.page(5, u64::MAX, 10).is_empty());
    assert!(fixture.page(5, 0, 0).is_empty());
    assert_eq!(fixture.page(5, 7, u64::MAX), ["bad.jpg", "corrupt.jpg"]);
}

#[test]
fn two_distances_give_two_orders() {
    let fixture = Fixture::new();
    fixture.add(&[
        ("a.jpg", Some(0)),
        ("b.jpg", Some(FAR)),
        ("c.jpg", Some(0xFF)),
        ("d.jpg", Some(1)),
    ]);
    // 0 and 1 are one bit apart, 0 and 0xFF eight.
    assert_eq!(fixture.page(1, 0, 10), ["a.jpg", "d.jpg", "b.jpg", "c.jpg"]);
    assert_eq!(fixture.page(8, 0, 10), ["a.jpg", "c.jpg", "d.jpg", "b.jpg"]);
    assert_eq!(fixture.page(0, 0, 10), ["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
    assert_eq!(fixture.job.similarity().len(), 3);
}

#[test]
fn without_an_index_the_page_is_empty_and_nothing_is_created() {
    let fixture = Fixture::new();
    assert!(fixture.page(5, 0, 10).is_empty());
    assert!(!fixture.cache.exists());
}

#[test]
fn the_cache_is_used_until_the_generation_changes() {
    let fixture = Fixture::new();
    sample(&fixture);
    assert_eq!(fixture.page(5, 0, 100), SAMPLE_ORDER);
    // A new image the cached order does not know about: not served yet.
    fixture.add(&[("0-new.jpg", Some(0))]);
    assert_eq!(fixture.page(5, 0, 100), SAMPLE_ORDER);
    // After a job end (or a reset) it is.
    fixture.job.similarity().bump();
    let page = fixture.page(5, 0, 100);
    assert_eq!(page.len(), 10);
    assert_eq!(&page[..3], ["0-new.jpg", "a-pair1-a.jpg", "a-pair1-b.jpg"]);
}

#[test]
fn an_image_that_disappeared_is_skipped() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    assert_eq!(fixture.page(5, 0, 100), SAMPLE_ORDER);
    // "a-pair1-b" and "bad" are deleted behind the cache's back.
    fixture.store().delete(&[ids[3], ids[1]]).unwrap();
    let expected: Vec<&str> = SAMPLE_ORDER
        .iter()
        .copied()
        .filter(|name| *name != "a-pair1-b.jpg" && *name != "bad.jpg")
        .collect();
    assert_eq!(fixture.page(5, 0, 100), expected);
    // A page made only of vanished ids is empty, not an error.
    assert!(fixture.page(5, 1, 1).is_empty());
}

#[test]
fn a_reset_is_not_blocked_by_the_computation_and_the_order_is_computed_again() {
    let fixture = Fixture::new();
    sample(&fixture);
    let calls = AtomicUsize::new(0);
    let order_of = |rows: &[(i64, Option<u64>)], distance: u32| {
        // The first computation is overtaken by a reset: the gate must be free (the reset would
        // wait for ever otherwise, here it has 5 s).
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            let guard = fixture
                .job
                .begin_reset(Duration::from_secs(5))
                .expect("a reset does not wait for the computation of an order");
            drop(guard);
        }
        order(rows, distance)
    };
    let page = list_page_using(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        5,
        &CheckedFilter::none(),
        0,
        100,
        &order_of,
    )
    .unwrap();
    // The stale result was thrown away and the order computed once more.
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(page.len(), 9);
}

#[test]
fn an_order_one_progress_generation_old_is_served_without_computing_again() {
    let fixture = Fixture::new();
    sample(&fixture);
    let calls = AtomicUsize::new(0);
    let order_of = |rows: &[(i64, Option<u64>)], distance: u32| {
        // A batch is committed and reported while the order is being computed.
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            fixture.job.similarity().bump();
        }
        order(rows, distance)
    };
    let page = list_page_using(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        5,
        &CheckedFilter::none(),
        0,
        100,
        &order_of,
    )
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(page.len(), 9);
    // The next request finds a newer generation and computes again.
    list_page_using(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        5,
        &CheckedFilter::none(),
        0,
        100,
        &order_of,
    )
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn a_page_is_empty_when_the_epoch_moves_twice_during_the_request() {
    let fixture = Fixture::new();
    sample(&fixture);
    let calls = AtomicUsize::new(0);
    let order_of = |rows: &[(i64, Option<u64>)], distance: u32| {
        calls.fetch_add(1, Ordering::SeqCst);
        fixture.job.similarity().bump_epoch();
        order(rows, distance)
    };
    let page = list_page_using(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        5,
        &CheckedFilter::none(),
        0,
        100,
        &order_of,
    )
    .unwrap();
    assert!(page.is_empty(), "no id of a previous epoch is served");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    // Once things are quiet the page comes back.
    assert_eq!(fixture.page(5, 0, 100), SAMPLE_ORDER);
}

// --- Ids of a range -------------------------------------------------------------------------

fn page_ids(fixture: &Fixture, distance: u32, offset: u64, limit: u64) -> Vec<i64> {
    list_page(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        distance,
        &CheckedFilter::none(),
        offset,
        limit,
    )
    .unwrap()
    .into_iter()
    .map(|view| view.record.id)
    .collect()
}

#[test]
fn the_ids_of_a_range_are_the_ids_of_the_pages_with_their_sizes() {
    let fixture = Fixture::new();
    sample(&fixture);
    for distance in [0, 5, 64] {
        let all = page_ids(&fixture, distance, 0, 100);
        let range = fixture.range(distance, 0, 100);
        assert_eq!(range.iter().map(|r| r.id).collect::<Vec<_>>(), all);
        assert!(range.iter().all(|image| image.size == 1));
        // Any slice of the order, in the order of the pages.
        for (offset, limit) in [(0, 1), (2, 3), (4, 100), (8, 5)] {
            let slice = fixture.range(distance, offset, limit);
            assert_eq!(
                slice.iter().map(|r| r.id).collect::<Vec<_>>(),
                page_ids(&fixture, distance, offset, limit),
                "distance {distance}, offset {offset}"
            );
        }
        // Beyond the end and an empty range.
        assert!(fixture.range(distance, 9, 10).is_empty());
        assert!(fixture.range(distance, 1000, 10).is_empty());
        assert!(fixture.range(distance, 0, 0).is_empty());
        assert!(fixture.range(distance, u64::MAX, u64::MAX).is_empty());
    }
}

#[test]
fn without_an_index_the_ids_are_empty_and_nothing_is_created() {
    let fixture = Fixture::new();
    assert!(fixture.range(5, 0, 10).is_empty());
    assert!(!fixture.cache.exists());
}

#[test]
fn an_image_that_disappeared_is_skipped_from_the_ids() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    let before = fixture.range(5, 0, 100);
    assert_eq!(before.len(), 9);
    // The order is cached, then a row is deleted behind its back.
    fixture.store().delete(&[ids[0]]).unwrap();
    let after = fixture.range(5, 0, 100);
    assert_eq!(after.len(), 8);
    assert!(after.iter().all(|image| image.id != ids[0]));
    // The other offsets are still positions of the cached order.
    let from_one: Vec<i64> = before[1..]
        .iter()
        .map(|image| image.id)
        .filter(|id| *id != ids[0])
        .collect();
    let served: Vec<i64> = fixture.range(5, 1, 100).iter().map(|r| r.id).collect();
    assert_eq!(served, from_one);
}

#[test]
fn the_ids_are_empty_when_the_epoch_moves_twice_and_wait_for_a_reset() {
    let fixture = Fixture::new();
    sample(&fixture);
    let calls = AtomicUsize::new(0);
    let order_of = |rows: &[(i64, Option<u64>)], distance: u32| {
        calls.fetch_add(1, Ordering::SeqCst);
        fixture.job.similarity().bump_epoch();
        order(rows, distance)
    };
    let range = list_ids_using(
        &fixture.job,
        &fixture.cache,
        5,
        &CheckedFilter::none(),
        0,
        100,
        &order_of,
    )
    .unwrap();
    assert!(range.is_empty(), "no id of a previous epoch is served");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(fixture.range(5, 0, 100).len(), 9);

    let guard = fixture.job.begin_reset(Duration::from_secs(5)).unwrap();
    thread::scope(|scope| {
        let query = scope.spawn(|| fixture.range(5, 0, 100));
        thread::sleep(Duration::from_millis(100));
        assert!(!query.is_finished(), "the gate is closed during the reset");
        drop(guard);
        assert_eq!(query.join().unwrap().len(), 9);
    });
}

#[test]
fn a_reset_is_not_blocked_by_the_computation_of_the_ids() {
    let fixture = Fixture::new();
    sample(&fixture);
    let calls = AtomicUsize::new(0);
    let order_of = |rows: &[(i64, Option<u64>)], distance: u32| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            let guard = fixture
                .job
                .begin_reset(Duration::from_secs(5))
                .expect("a reset does not wait for the computation of an order");
            drop(guard);
        }
        order(rows, distance)
    };
    let range = list_ids_using(
        &fixture.job,
        &fixture.cache,
        5,
        &CheckedFilter::none(),
        0,
        100,
        &order_of,
    )
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(range.len(), 9);
}

// --- Positions ------------------------------------------------------------------------------

#[test]
fn the_position_of_an_image_is_its_offset_in_the_similarity_pages() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    for distance in [0, 5, 64] {
        let order: Vec<i64> = list_page(
            &fixture.job,
            &fixture.cache,
            &fixture.thumbnails,
            distance,
            &CheckedFilter::none(),
            0,
            100,
        )
        .unwrap()
        .into_iter()
        .map(|view| view.record.id)
        .collect();
        assert_eq!(order.len(), ids.len());
        for (offset, id) in order.iter().enumerate() {
            assert_eq!(
                position(
                    &fixture.job,
                    &fixture.cache,
                    distance,
                    &CheckedFilter::none(),
                    *id
                )
                .unwrap(),
                Some(offset as u64),
                "distance {distance}"
            );
        }
    }
    // An unknown id, and an empty library that has no index at all.
    assert_eq!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            9999
        )
        .unwrap(),
        None
    );
    let empty = Fixture::new();
    assert_eq!(
        position(&empty.job, &empty.cache, 5, &CheckedFilter::none(), 1).unwrap(),
        None
    );
    assert!(!empty.cache.exists());
}

#[test]
fn a_position_moves_with_the_order_and_a_new_image_is_found() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    let singleton = ids[2]; // "m-single.jpg", after the three pairs
    assert_eq!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            singleton
        )
        .unwrap(),
        Some(6)
    );
    // A new pair that sorts first, seen from the next generation: the singleton moves down.
    let added = fixture.add(&[
        ("0-new-a.jpg", Some(0x00FF_00FF_00FF_00FF)),
        ("0-new-b.jpg", Some(0x00FF_00FF_00FF_00FE)),
    ]);
    fixture.job.similarity().bump();
    assert_eq!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            singleton
        )
        .unwrap(),
        Some(8)
    );
    assert_eq!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            added[0]
        )
        .unwrap(),
        Some(0)
    );
    // An image the cached order does not know yet (added after it) is found at once: the order is
    // computed again.
    let later = fixture.add(&[("0-later.jpg", None)]);
    assert!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            later[0]
        )
        .unwrap()
        .is_some()
    );
}

#[test]
fn an_image_the_order_does_not_know_never_bumps_the_generation_more_than_once_per_interval() {
    let fixture = Fixture::new();
    sample(&fixture);
    let cache = fixture.job.similarity();
    // The order is computed and cached.
    assert_eq!(fixture.page(5, 0, 100), SAMPLE_ORDER);
    let first = fixture.add(&[("0-first.jpg", None)]);

    // The first request marks the cache (it bumps at once: nothing was bumped before) and finds
    // the image in the order made again.
    assert!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            first[0]
        )
        .unwrap()
        .is_some()
    );
    let second = fixture.add(&[("0-second.jpg", None)]);
    let generation = cache.generation();
    // Within the interval, requests for images added since are not answered and bump nothing.
    for _ in 0..5 {
        assert_eq!(
            position(
                &fixture.job,
                &fixture.cache,
                5,
                &CheckedFilter::none(),
                second[0]
            )
            .unwrap(),
            None
        );
    }
    assert_eq!(cache.generation(), generation);
}

#[test]
fn a_deleted_image_has_no_position_even_when_the_cached_order_has_it() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    assert!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            ids[0]
        )
        .unwrap()
        .is_some()
    );
    fixture.store().delete(&[ids[0]]).unwrap();
    assert_eq!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            ids[0]
        )
        .unwrap(),
        None
    );
    // The others keep the position of the cached order, like the offsets of the pages.
    assert_eq!(
        position(
            &fixture.job,
            &fixture.cache,
            5,
            &CheckedFilter::none(),
            ids[6]
        )
        .unwrap(),
        Some(0)
    );
}

#[test]
fn a_position_waits_for_a_reset_in_progress() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    let guard = fixture.job.begin_reset(Duration::from_secs(5)).unwrap();
    thread::scope(|scope| {
        let query = scope.spawn(|| {
            position(
                &fixture.job,
                &fixture.cache,
                5,
                &CheckedFilter::none(),
                ids[0],
            )
        });
        thread::sleep(Duration::from_millis(100));
        assert!(!query.is_finished(), "the gate is closed during the reset");
        drop(guard);
        assert!(query.join().unwrap().unwrap().is_some());
    });
}

#[test]
fn a_query_waits_for_a_reset_in_progress() {
    let fixture = Fixture::new();
    sample(&fixture);
    let guard = fixture.job.begin_reset(Duration::from_secs(5)).unwrap();
    thread::scope(|scope| {
        let query = scope.spawn(|| fixture.page(5, 0, 100));
        thread::sleep(Duration::from_millis(100));
        assert!(!query.is_finished(), "the gate is closed during the reset");
        drop(guard);
        assert_eq!(query.join().unwrap(), SAMPLE_ORDER);
    });
}

// --- A filter -------------------------------------------------------------------------------

fn named(pattern: &str) -> CheckedFilter {
    ImageFilter {
        name: Some(pattern.to_string()),
        ..ImageFilter::default()
    }
    .check()
    .unwrap()
}

fn filtered_page(
    fixture: &Fixture,
    filter: &CheckedFilter,
    distance: u32,
    offset: u64,
    limit: u64,
) -> Vec<i64> {
    list_page(
        &fixture.job,
        &fixture.cache,
        &fixture.thumbnails,
        distance,
        filter,
        offset,
        limit,
    )
    .unwrap()
    .into_iter()
    .map(|view| view.record.id)
    .collect()
}

fn filtered_range(
    fixture: &Fixture,
    filter: &CheckedFilter,
    distance: u32,
    offset: u64,
    limit: u64,
) -> Vec<i64> {
    list_ids(
        &fixture.job,
        &fixture.cache,
        distance,
        filter,
        offset,
        limit,
    )
    .unwrap()
    .into_iter()
    .map(|image| image.id)
    .collect()
}

#[test]
fn a_filter_cuts_the_similarity_order_and_the_offsets_count_the_images_that_pass() {
    let fixture = Fixture::new();
    sample(&fixture);
    let filters = [
        named("*-a.jpg"),
        named("*pair*"),
        named("zzz"),
        named("*"),
        named("b*"),
        ImageFilter {
            extensions: Some(vec!["JPG".into()]),
            ..ImageFilter::default()
        }
        .check()
        .unwrap(),
    ];
    for distance in [0, 5, 64] {
        let whole = page_ids(&fixture, distance, 0, 100);
        for filter in &filters {
            let matching = fixture.store().matching_ids(filter).unwrap();
            // The order of the whole library, only the images that pass.
            let expected: Vec<i64> = whole
                .iter()
                .copied()
                .filter(|id| matching.contains(id))
                .collect();
            assert_eq!(
                filtered_page(&fixture, filter, distance, 0, 100),
                expected,
                "distance {distance}"
            );
            assert_eq!(filtered_range(&fixture, filter, distance, 0, 100), expected);
            // `offset` and `limit` are positions of the filtered order, whatever is cut: a page
            // is as long as it can be, never short because of the images that are out.
            for (offset, limit) in [(0, 1), (1, 2), (2, 100), (3, 2), (100, 5)] {
                let from = offset.min(expected.len());
                let to = (offset + limit).min(expected.len());
                assert_eq!(
                    filtered_page(&fixture, filter, distance, offset as u64, limit as u64),
                    expected[from..to],
                    "distance {distance}, offset {offset}, limit {limit}"
                );
                assert_eq!(
                    filtered_range(&fixture, filter, distance, offset as u64, limit as u64),
                    expected[from..to]
                );
            }
            // The position of an image is its offset in the filtered pages; the others have none.
            for id in &whole {
                assert_eq!(
                    position(&fixture.job, &fixture.cache, distance, filter, *id).unwrap(),
                    expected
                        .iter()
                        .position(|candidate| candidate == id)
                        .map(|n| n as u64),
                    "distance {distance}"
                );
            }
            assert_eq!(
                position(&fixture.job, &fixture.cache, distance, filter, 9999).unwrap(),
                None
            );
        }
    }
}

#[test]
fn the_filtered_similarity_pages_keep_the_groups_and_the_unhashed_last() {
    let fixture = Fixture::new();
    sample(&fixture);
    let names = |filter: &CheckedFilter, offset, limit| -> Vec<String> {
        list_page(
            &fixture.job,
            &fixture.cache,
            &fixture.thumbnails,
            5,
            filter,
            offset,
            limit,
        )
        .unwrap()
        .into_iter()
        .map(|view| {
            view.record
                .data
                .path
                .trim_start_matches(r"C:\photos\")
                .to_string()
        })
        .collect()
    };
    let seconds = named("*-a.jpg");
    assert_eq!(
        names(&seconds, 0, 100),
        ["a-pair1-a.jpg", "b-pair3-a.jpg", "Z-pair2-a.jpg"]
    );
    assert_eq!(names(&seconds, 1, 1), ["b-pair3-a.jpg"]);
    assert_eq!(
        names(&named("*r*"), 0, 100),
        [
            "a-pair1-a.jpg",
            "a-pair1-b.jpg",
            "b-pair3-a.jpg",
            "b-pair3-b.jpg",
            "Z-pair2-a.jpg",
            "z-pair2-b.jpg",
            "corrupt.jpg"
        ]
    );
    assert_eq!(names(&named("*m*"), 0, 100), ["m-single.jpg"]);
    assert_eq!(names(&named("*o*"), 0, 100), ["corrupt.jpg"]);
    assert_eq!(
        names(&named("*.jpg"), 6, 100),
        ["m-single.jpg", "bad.jpg", "corrupt.jpg"]
    );
}

#[test]
fn the_filter_does_not_enter_the_cache() {
    let fixture = Fixture::new();
    sample(&fixture);
    let computed = AtomicUsize::new(0);
    let counting: OrderFn<'_> = &|rows, distance| {
        computed.fetch_add(1, Ordering::SeqCst);
        order(rows, distance)
    };
    for filter in [
        CheckedFilter::none(),
        named("*-a.jpg"),
        named("zzz"),
        named("*"),
    ] {
        list_page_using(
            &fixture.job,
            &fixture.cache,
            &fixture.thumbnails,
            5,
            &filter,
            0,
            100,
            counting,
        )
        .unwrap();
        list_ids_using(&fixture.job, &fixture.cache, 5, &filter, 0, 100, counting).unwrap();
    }
    // One order of the whole library served every request, and the cache holds that one.
    assert_eq!(computed.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.job.similarity().len(), 1);
}

#[test]
fn an_image_that_disappeared_is_not_a_hole_in_a_filtered_page() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    let filter = named("*-a.jpg");
    assert_eq!(filtered_page(&fixture, &filter, 5, 0, 100).len(), 3);
    // "b-pair3-a" is deleted behind the cache's back: the filtered order is the live one, so the
    // pages are not short and the positions follow.
    fixture.store().delete(&[ids[5]]).unwrap();
    let page = filtered_page(&fixture, &filter, 5, 0, 100);
    assert_eq!(page, [ids[6], ids[4]]);
    assert_eq!(filtered_page(&fixture, &filter, 5, 1, 1), [ids[4]]);
    assert_eq!(filtered_range(&fixture, &filter, 5, 1, 1), [ids[4]]);
    assert_eq!(
        position(&fixture.job, &fixture.cache, 5, &filter, ids[4]).unwrap(),
        Some(1)
    );
    assert_eq!(
        position(&fixture.job, &fixture.cache, 5, &filter, ids[5]).unwrap(),
        None
    );
}

#[test]
fn a_new_image_that_passes_the_filter_is_served_with_the_next_order() {
    let fixture = Fixture::new();
    sample(&fixture);
    let filter = named("*-a.jpg");
    let before = filtered_page(&fixture, &filter, 5, 0, 100);
    let added = fixture.add(&[("0-new-a.jpg", Some(0)), ("0-new-b.jpg", Some(0))]);
    // The cached order does not know them yet, whether they pass the filter or not.
    assert_eq!(filtered_page(&fixture, &filter, 5, 0, 100), before);
    // Once the order is made again they are in it, and only the one that passes is served.
    fixture.job.similarity().bump();
    // One that does not pass has no position, whatever the order.
    assert_eq!(
        position(&fixture.job, &fixture.cache, 5, &filter, added[1]).unwrap(),
        None
    );
    let after = filtered_page(&fixture, &filter, 5, 0, 100);
    assert_eq!(after.len(), 4);
    assert!(after.contains(&added[0]) && !after.contains(&added[1]));
    assert_eq!(
        position(&fixture.job, &fixture.cache, 5, &filter, added[0]).unwrap(),
        after
            .iter()
            .position(|id| *id == added[0])
            .map(|n| n as u64)
    );
}

#[test]
fn a_filter_that_keeps_everything_is_the_unfiltered_read_and_a_removed_image_is_never_served() {
    let fixture = Fixture::new();
    let ids = sample(&fixture);
    let all = page_ids(&fixture, 5, 0, 100);
    assert_eq!(filtered_page(&fixture, &named("*"), 5, 0, 100), all);
    assert_eq!(
        filtered_page(&fixture, &CheckedFilter::none(), 5, 0, 100),
        all
    );
    // Removed from the session behind the cache's back: out of the filtered reads too.
    let store = fixture.store();
    let removal = store.exclude_images(&[ids[4]]).unwrap().unwrap();
    drop(store);
    let kept: Vec<i64> = all.iter().copied().filter(|id| *id != ids[4]).collect();
    assert_eq!(filtered_page(&fixture, &named("*"), 5, 0, 100), kept);
    assert_eq!(filtered_range(&fixture, &named("*"), 5, 0, 100), kept);
    assert_eq!(
        position(&fixture.job, &fixture.cache, 5, &named("*"), ids[4]).unwrap(),
        None
    );
    fixture.store().restore_removal(removal.id).unwrap();
    assert_eq!(filtered_page(&fixture, &named("*"), 5, 0, 100), all);
}

/// About 20 000 images: `cargo test --release --lib perf_similarity -- --ignored --nocapture`.
#[test]
#[ignore = "slow: orders 20 000 random hashes (O(n^2)); run with --ignored, preferably --release"]
fn perf_similarity_order_of_20000_hashes() {
    let mut random = Lcg::new(9);
    // Mostly unrelated hashes, some near-duplicates and a few images without a hash.
    let rows: Vec<(i64, Option<u64>)> = (0..20_000)
        .map(|n| {
            let hash = (u64::from(random.next_u32()) << 32) | u64::from(random.next_u32());
            let hash = match n % 10 {
                0 => None,
                1 => Some(hash & !0xFF),
                _ => Some(hash),
            };
            (i64::from(n), hash)
        })
        .collect();
    for distance in [2, 5, 10] {
        let started = Instant::now();
        let ordered = order(&rows, distance);
        println!(
            "order of {} hashes, distance {distance}: {:?}",
            rows.len(),
            started.elapsed()
        );
        assert_eq!(ordered.len(), rows.len());
    }
}
