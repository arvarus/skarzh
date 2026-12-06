use std::fs::File;
use std::time::SystemTime;

use image::imageops::{self, FilterType};

use super::*;
use crate::library::hash::{DEFAULT_MAX_DISTANCE, group_duplicates};
use crate::library::index::{ImageRecord, SortKey};
use crate::library::testutil::{
    ExifSpec, blob_image, png_bytes, snapshot, write_jpeg, write_jpeg_with_exif, write_png,
};
use crate::session::SessionPaths;

/// A tree of inputs and a session directory, both under one temporary directory.
struct Fixture {
    tmp: tempfile::TempDir,
    inputs: PathBuf,
    paths: SessionPaths,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let inputs = tmp.path().join("inputs");
        fs::create_dir_all(&inputs).unwrap();
        let paths = SessionPaths::new(tmp.path().join("appdata"));
        Self { tmp, inputs, paths }
    }

    /// Six images: a photo with EXIF, a smaller recompressed copy of it, a PNG, a small photo,
    /// a file with garbage content and a truncated PNG; plus a text file that is not an image.
    fn populate(&self) {
        let original = blob_image(800, 600, 1);
        write_jpeg_with_exif(
            &self.inputs.join("a.jpg"),
            &original,
            &ExifSpec {
                make: Some("Canon"),
                model: Some("Canon EOS R6"),
                date_original: Some("2024:07:14 10:30:05"),
                ..ExifSpec::default()
            },
        );
        let copy = imageops::resize(&original, 400, 300, FilterType::Triangle);
        write_jpeg(&self.inputs.join("sub").join("b.jpg"), &copy);
        write_png(
            &self.inputs.join("sub").join("c.PNG"),
            &blob_image(300, 200, 2),
        );
        write_jpeg(
            &self.inputs.join("sub").join("deeper").join("d.jpeg"),
            &blob_image(100, 80, 3),
        );
        fs::write(self.inputs.join("corrupt.jpg"), b"this is not an image").unwrap();
        let mut truncated = png_bytes(&blob_image(64, 64, 4));
        truncated.truncate(truncated.len() / 2);
        fs::write(self.inputs.join("truncated.png"), truncated).unwrap();
        fs::write(self.inputs.join("notes.txt"), b"not an image").unwrap();
    }

    fn thumbnails(&self) -> PathBuf {
        self.paths.thumbnails_dir()
    }

    fn run(&self, cancel: &CancelToken) -> Summary {
        self.run_with(cancel, &mut |_| {})
    }

    fn run_with(&self, cancel: &CancelToken, on_progress: &mut dyn FnMut(Progress)) -> Summary {
        run_in_dirs(
            std::slice::from_ref(&self.inputs),
            &self.paths.cache_dir(),
            &self.thumbnails(),
            &Options {
                threads: Some(2),
                ..Options::default()
            },
            cancel,
            on_progress,
        )
        .unwrap()
    }

    fn open_index(&self) -> IndexStore {
        IndexStore::open_in(&self.paths.cache_dir()).unwrap()
    }

    fn thumbnail_files(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.thumbnails())
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    fn record(&self, name: &str) -> ImageRecord {
        let path = name
            .split('/')
            .fold(self.inputs.clone(), |path, part| path.join(part))
            .to_string_lossy()
            .into_owned();
        self.open_index().get_by_path(&path).unwrap().unwrap()
    }
}

fn set_mtime(path: &Path, mtime: SystemTime) {
    File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
}

fn in_a_minute() -> SystemTime {
    SystemTime::now() + Duration::from_secs(60)
}

#[test]
fn first_run_indexes_everything() {
    let fixture = Fixture::new();
    fixture.populate();
    let summary = fixture.run(&CancelToken::new());
    assert_eq!(
        summary,
        Summary {
            found: 6,
            new: 6,
            updated: 0,
            unchanged: 0,
            removed: 0,
            failed: 2,
            cancelled: false,
            thumbnails_written: 4,
            warnings: Vec::new(),
        }
    );

    let index = fixture.open_index();
    let counts = index.counts().unwrap();
    assert_eq!((counts.total, counts.failed, counts.hashed), (6, 2, 4));
    assert_eq!(fixture.thumbnail_files().len(), 4);

    let a = fixture.record("a.jpg");
    assert_eq!((a.width, a.height), (Some(800), Some(600)));
    assert_eq!(a.format.as_deref(), Some("jpeg"));
    assert_eq!(a.date_taken.as_deref(), Some("2024-07-14T10:30:05"));
    assert_eq!(a.camera_model.as_deref(), Some("Canon EOS R6"));
    assert!(a.error.is_none());
    let thumbnail = image::open(fixture.thumbnails().join(a.thumbnail.as_ref().unwrap())).unwrap();
    assert_eq!((thumbnail.width(), thumbnail.height()), (256, 192));
    let png = fixture.record("sub/c.PNG");
    assert_eq!(png.format.as_deref(), Some("png"));
    assert_eq!(png.date_taken, None);

    let corrupt = fixture.record("corrupt.jpg");
    assert!(
        corrupt
            .error
            .as_deref()
            .unwrap()
            .starts_with("unsupported_format:")
    );
    assert_eq!((corrupt.data.thumbnail, corrupt.data.dhash), (None, None));
    let truncated = fixture.record("truncated.png");
    let reason = truncated.error.as_deref().unwrap();
    assert!(
        reason.starts_with("decode:") || reason.starts_with("io:"),
        "{reason}"
    );
    assert!(truncated.thumbnail.is_none() && truncated.dhash.is_none());

    // The photo and its recompressed copy are the only duplicates.
    let groups = group_duplicates(&index.all_hashes().unwrap(), DEFAULT_MAX_DISTANCE);
    let mut pair = vec![a.id, fixture.record("sub/b.jpg").id];
    pair.sort();
    assert_eq!(groups, vec![pair]);

    let by_date = index.list(SortKey::DateTaken, 0, 10).unwrap();
    assert_eq!(by_date[0].id, a.id);
}

#[test]
fn a_second_run_does_nothing() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let rows_before = fixture.open_index().list(SortKey::Path, 0, 100).unwrap();
    let thumbnails_before = snapshot(&fixture.thumbnails());
    let inputs_before = snapshot(&fixture.inputs);

    let summary = fixture.run(&CancelToken::new());
    assert_eq!(summary.found, 6);
    assert_eq!(summary.unchanged, 6);
    assert_eq!(
        (
            summary.new,
            summary.updated,
            summary.removed,
            summary.failed
        ),
        (0, 0, 0, 0)
    );
    assert_eq!(summary.thumbnails_written, 0);
    assert!(!summary.cancelled);

    // Same rows (scan times included: nothing was recomputed), same thumbnail files with the same
    // modification times, inputs untouched.
    assert_eq!(
        fixture.open_index().list(SortKey::Path, 0, 100).unwrap(),
        rows_before
    );
    assert_eq!(snapshot(&fixture.thumbnails()), thumbnails_before);
    assert_eq!(snapshot(&fixture.inputs), inputs_before);
}

#[test]
fn the_input_folders_are_never_written() {
    let fixture = Fixture::new();
    fixture.populate();
    let before = snapshot(&fixture.inputs);
    fixture.run(&CancelToken::new());
    assert_eq!(snapshot(&fixture.inputs), before);
    // Everything derived lives in the session directory.
    assert!(fixture.paths.cache_dir().join("index.db").is_file());
    assert!(!fixture.thumbnail_files().is_empty());
}

#[test]
fn a_modified_file_is_recomputed_and_its_old_thumbnail_removed() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let before = fixture.record("sub/c.PNG");
    let old_thumbnail = before.thumbnail.clone().unwrap();

    let path = fixture.inputs.join("sub").join("c.PNG");
    write_png(&path, &blob_image(300, 200, 77));
    set_mtime(&path, in_a_minute());

    let summary = fixture.run(&CancelToken::new());
    assert_eq!((summary.new, summary.updated, summary.unchanged), (0, 1, 5));
    assert_eq!(summary.thumbnails_written, 1);
    let after = fixture.record("sub/c.PNG");
    assert_eq!(after.id, before.id);
    assert_ne!(after.dhash, before.dhash);
    assert_ne!(after.thumbnail.as_deref(), Some(old_thumbnail.as_str()));
    let files = fixture.thumbnail_files();
    assert!(files.contains(after.thumbnail.as_ref().unwrap()));
    assert!(!files.contains(&old_thumbnail));
    assert_eq!(files.len(), 4);
}

#[test]
fn a_fixed_file_loses_its_error_and_a_broken_one_gets_one() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    // An unchanged broken file is not retried.
    let again = fixture.run(&CancelToken::new());
    assert_eq!((again.failed, again.unchanged), (0, 6));

    let corrupt = fixture.inputs.join("corrupt.jpg");
    write_jpeg(&corrupt, &blob_image(50, 50, 8));
    set_mtime(&corrupt, in_a_minute());
    let d = fixture.inputs.join("sub").join("deeper").join("d.jpeg");
    fs::write(&d, b"now broken").unwrap();
    set_mtime(&d, in_a_minute());

    let summary = fixture.run(&CancelToken::new());
    assert_eq!((summary.updated, summary.failed), (2, 1));
    assert!(fixture.record("corrupt.jpg").error.is_none());
    assert!(fixture.record("corrupt.jpg").thumbnail.is_some());
    let broken = fixture.record("sub/deeper/d.jpeg");
    assert!(broken.error.is_some());
    assert_eq!((broken.data.thumbnail, broken.data.dhash), (None, None));
    // The thumbnail of the file that broke is gone, the fixed one has its own.
    assert_eq!(fixture.thumbnail_files().len(), 4);
}

#[test]
fn deleted_files_are_pruned_with_their_thumbnail() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let b = fixture.record("sub/b.jpg");
    let b_thumbnail = b.thumbnail.clone().unwrap();
    fs::remove_file(fixture.inputs.join("sub").join("b.jpg")).unwrap();
    fs::remove_file(fixture.inputs.join("corrupt.jpg")).unwrap();

    let summary = fixture.run(&CancelToken::new());
    assert_eq!(
        (summary.found, summary.removed, summary.unchanged),
        (4, 2, 4)
    );
    let index = fixture.open_index();
    assert!(index.get(b.id).unwrap().is_none());
    assert_eq!(index.count().unwrap(), 4);
    assert!(!fixture.thumbnail_files().contains(&b_thumbnail));
    assert_eq!(fixture.thumbnail_files().len(), 3);
}

#[test]
fn an_unreachable_input_keeps_its_rows() {
    let fixture = Fixture::new();
    fixture.populate();
    let other = fixture.tmp.path().join("other");
    write_jpeg(&other.join("x.jpg"), &blob_image(60, 40, 5));
    let inputs = [fixture.inputs.clone(), other.clone()];
    let run = || {
        run_in_dirs(
            &inputs,
            &fixture.paths.cache_dir(),
            &fixture.thumbnails(),
            &Options::default(),
            &CancelToken::new(),
            &mut |_| {},
        )
        .unwrap()
    };
    assert_eq!(run().new, 7);

    // The folder goes away (an unplugged drive, say): nothing is forgotten.
    let moved = fixture.tmp.path().join("moved");
    fs::rename(&other, &moved).unwrap();
    let summary = run();
    assert_eq!(
        (summary.found, summary.removed, summary.unchanged),
        (6, 0, 6)
    );
    assert_eq!(summary.warnings.len(), 1);
    assert_eq!(summary.warnings[0].path(), other.to_string_lossy());
    assert_eq!(fixture.open_index().count().unwrap(), 7);
    assert_eq!(fixture.thumbnail_files().len(), 5);

    // When it is back, the rows are reused.
    fs::rename(&moved, &other).unwrap();
    let summary = run();
    assert_eq!((summary.new, summary.unchanged, summary.removed), (0, 7, 0));
    assert!(summary.warnings.is_empty());
}

#[test]
fn a_missing_thumbnail_file_is_regenerated() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let a = fixture.record("a.jpg");
    let name = a.thumbnail.clone().unwrap();
    fs::remove_file(fixture.thumbnails().join(&name)).unwrap();

    let summary = fixture.run(&CancelToken::new());
    assert_eq!((summary.updated, summary.unchanged), (1, 5));
    assert_eq!(summary.thumbnails_written, 1);
    assert!(fixture.thumbnails().join(&name).is_file());
    assert_eq!(fixture.record("a.jpg").dhash, a.dhash);
}

#[test]
fn stray_thumbnail_files_are_swept_but_foreign_files_are_kept() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let orphan = format!("{}.jpg", "0".repeat(32));
    fs::write(fixture.thumbnails().join(&orphan), b"x").unwrap();
    fs::write(fixture.thumbnails().join(format!("{orphan}.tmp")), b"x").unwrap();
    fs::write(fixture.thumbnails().join("keep-me.txt"), b"x").unwrap();

    fixture.run(&CancelToken::new());
    let files = fixture.thumbnail_files();
    assert!(!files.contains(&orphan));
    assert!(files.contains(&"keep-me.txt".to_string()));
    assert_eq!(files.len(), 5);
}

#[test]
fn cancelling_before_the_work_starts_leaves_the_index_alone() {
    let fixture = Fixture::new();
    fixture.populate();
    let cancel = CancelToken::new();
    let token = cancel.clone();
    let summary = fixture.run_with(&cancel, &mut |progress| {
        if progress.phase == Phase::Indexing {
            token.cancel();
        }
    });
    assert!(summary.cancelled);
    assert_eq!(summary.found, 6);
    assert_eq!((summary.new, summary.removed), (0, 0));
    assert_eq!(fixture.open_index().count().unwrap(), 0);
    assert!(fixture.thumbnail_files().is_empty());

    let summary = fixture.run(&CancelToken::new());
    assert_eq!((summary.new, summary.cancelled), (6, false));
}

#[test]
fn cancelling_while_scanning_stops_the_walk() {
    let fixture = Fixture::new();
    fixture.populate();
    let cancel = CancelToken::new();
    cancel.cancel();
    let summary = fixture.run(&cancel);
    assert!(summary.cancelled);
    assert_eq!(summary.found, 0);
    assert_eq!(fixture.open_index().count().unwrap(), 0);
}

#[test]
fn cancelling_midway_keeps_a_consistent_index_that_a_new_run_completes() {
    let fixture = Fixture::new();
    for n in 0..150u64 {
        write_jpeg(
            &fixture.inputs.join(format!("{n:03}.jpg")),
            &blob_image(300, 200, n),
        );
    }
    // A row for a file that is gone must survive a cancelled run (nothing is pruned).
    let cache_dir = fixture.paths.cache_dir();
    let gone = fixture
        .inputs
        .join("gone.jpg")
        .to_string_lossy()
        .into_owned();
    let store = IndexStore::open_in(&cache_dir).unwrap();
    store
        .upsert(&ImageData {
            path: gone.clone(),
            size: 1,
            mtime_ns: 1,
            ..ImageData::default()
        })
        .unwrap();
    store.close().unwrap();

    let cancel = CancelToken::new();
    let token = cancel.clone();
    let summary = run_in_dirs(
        std::slice::from_ref(&fixture.inputs),
        &cache_dir,
        &fixture.thumbnails(),
        &Options {
            threads: Some(1),
            ..Options::default()
        },
        &cancel,
        &mut |progress| {
            if progress.phase == Phase::Indexing && progress.done > 0 {
                token.cancel();
            }
        },
    )
    .unwrap();
    assert!(summary.cancelled);
    assert!(summary.new > 0 && summary.new < 150, "new: {}", summary.new);
    assert_eq!(summary.removed, 0);

    // Every row written is complete and has its thumbnail; nothing else is on disk.
    let index = fixture.open_index();
    assert_eq!(index.count().unwrap(), summary.new + 1);
    for row in index.list(SortKey::Path, 0, 1000).unwrap() {
        if row.path == gone {
            continue;
        }
        assert!(row.error.is_none() && row.dhash.is_some());
        assert!(
            fixture
                .thumbnails()
                .join(row.thumbnail.as_ref().unwrap())
                .is_file()
        );
    }
    assert_eq!(fixture.thumbnail_files().len() as u64, summary.new);
    drop(index);

    let done = fixture.run(&CancelToken::new());
    assert!(!done.cancelled);
    assert_eq!(done.unchanged, summary.new);
    assert_eq!(done.new, 150 - summary.new);
    assert_eq!(done.removed, 1);
    assert_eq!(fixture.open_index().count().unwrap(), 150);
    assert_eq!(fixture.thumbnail_files().len(), 150);
}

#[test]
fn progress_is_monotonic_and_ends_complete() {
    let fixture = Fixture::new();
    fixture.populate();
    let mut events = Vec::new();
    fixture.run_with(&CancelToken::new(), &mut |progress| events.push(progress));

    let first_indexing = events
        .iter()
        .position(|event| event.phase == Phase::Indexing)
        .expect("an indexing event");
    assert!(first_indexing > 0, "scanning events come first");
    let (scanning, indexing) = events.split_at(first_indexing);
    assert!(
        scanning
            .iter()
            .all(|event| event.phase == Phase::Scanning && event.total.is_none())
    );
    assert!(indexing.iter().all(|event| event.phase == Phase::Indexing));
    for phase in [scanning, indexing] {
        assert!(
            phase.windows(2).all(|pair| pair[0].done <= pair[1].done),
            "{phase:?}"
        );
    }
    assert_eq!(scanning.last().unwrap().done, 6);
    let last = events.last().unwrap();
    assert_eq!((last.done, last.total), (6, Some(6)));

    // A run with nothing to do still reports both phases; `done` starts at the unchanged files.
    let mut events = Vec::new();
    fixture.run_with(&CancelToken::new(), &mut |progress| events.push(progress));
    let last = events.last().unwrap();
    assert_eq!(
        (last.phase, last.done, last.total),
        (Phase::Indexing, 6, Some(6))
    );
}

#[test]
fn an_empty_or_missing_input_is_not_an_error() {
    let fixture = Fixture::new();
    let missing = fixture.tmp.path().join("nowhere");
    let summary = run_in_dirs(
        &[fixture.inputs.clone(), missing.clone()],
        &fixture.paths.cache_dir(),
        &fixture.thumbnails(),
        &Options::default(),
        &CancelToken::new(),
        &mut |_| {},
    )
    .unwrap();
    assert_eq!((summary.found, summary.new), (0, 0));
    assert_eq!(
        summary.warnings,
        [ScanWarning::InputMissing {
            path: missing.to_string_lossy().into_owned()
        }]
    );
}

#[test]
fn the_session_directory_can_be_deleted_after_a_run() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    fs::remove_dir_all(fixture.paths.dir()).unwrap();
    assert!(!fixture.paths.dir().exists());
    // The inputs are still there.
    assert!(fixture.inputs.join("a.jpg").is_file());
}

/// 24 images of various sizes, formats and orientations, and two files that cannot be decoded.
fn populate_varied(fixture: &Fixture) {
    for n in 0..24u64 {
        let (width, height) = [(640, 480), (300, 200), (400, 300), (64, 64)][n as usize % 4];
        let image = blob_image(width, height, n);
        let dir = fixture.inputs.join(format!("d{}", n % 3));
        match n % 5 {
            0 => write_png(&dir.join(format!("{n:02}.png")), &image),
            1 => write_jpeg_with_exif(
                &dir.join(format!("{n:02}.jpg")),
                &image,
                &ExifSpec {
                    orientation: Some(6),
                    ..ExifSpec::default()
                },
            ),
            _ => write_jpeg(&dir.join(format!("{n:02}.jpg")), &image),
        }
    }
    fs::write(fixture.inputs.join("corrupt.jpg"), b"this is not an image").unwrap();
    let mut truncated = png_bytes(&blob_image(64, 64, 4));
    truncated.truncate(truncated.len() / 2);
    fs::write(fixture.inputs.join("truncated.png"), truncated).unwrap();
}

/// What a run produced: the summary, the rows (without id and scan time), the thumbnail files
/// with their content.
#[derive(Debug, PartialEq)]
struct Produced {
    summary: Summary,
    rows: Vec<ImageData>,
    thumbnails: Vec<(String, Vec<u8>)>,
}

/// Runs with `memory_budget_bytes` and returns what it produced and the peak of the memory in
/// use. The session is wiped first so that every call starts from nothing.
fn run_with_budget(fixture: &Fixture, memory_budget_bytes: Option<u64>) -> (Produced, u64) {
    let _ = fs::remove_dir_all(fixture.paths.dir());
    let options = Options {
        threads: Some(4),
        memory_budget_bytes,
        ..Options::default()
    };
    let limiter = MemoryLimiter::new(memory_budget_bytes.unwrap_or_else(memory::default_budget));
    let mut index = fixture.open_index();
    let summary = run_with_limiter(
        std::slice::from_ref(&fixture.inputs),
        &fixture.thumbnails(),
        &mut index,
        &options,
        &limiter,
        &CancelToken::new(),
        &mut |_| {},
    )
    .unwrap();
    let rows = index
        .list(SortKey::Path, 0, 1000)
        .unwrap()
        .into_iter()
        .map(|record| record.data)
        .collect();
    drop(index);
    let thumbnails = fixture
        .thumbnail_files()
        .into_iter()
        .map(|name| {
            let bytes = fs::read(fixture.thumbnails().join(&name)).unwrap();
            (name, bytes)
        })
        .collect();
    assert_eq!((limiter.in_use(), limiter.waiting()), (0, 0));
    let produced = Produced {
        summary,
        rows,
        thumbnails,
    };
    (produced, limiter.peak_in_use())
}

#[test]
fn a_tiny_memory_budget_gives_the_same_results_one_image_at_a_time() {
    let fixture = Fixture::new();
    populate_varied(&fixture);
    let largest = memory::estimate_decode_cost(640, 480, 3);

    let (produced, peak) = run_with_budget(&fixture, None);
    let summary = &produced.summary;
    assert_eq!((summary.found, summary.new, summary.failed), (26, 26, 2));
    assert_eq!(produced.thumbnails.len(), 24);
    assert!(peak > 0, "the default budget was used");

    // A budget smaller than any image: every decode is oversized and runs alone.
    let (tiny, tiny_peak) = run_with_budget(&fixture, Some(1));
    assert_eq!(tiny, produced);
    assert!(tiny_peak <= largest, "peak {tiny_peak}, largest {largest}");

    // A budget of a few images: they share it, and never go over it.
    let budget = 3 * largest;
    let (shared, shared_peak) = run_with_budget(&fixture, Some(budget));
    assert_eq!(shared, produced);
    assert!(shared_peak <= budget, "peak {shared_peak}, budget {budget}");
}

#[test]
fn cancelling_while_workers_wait_for_memory_ends_the_run_promptly() {
    let fixture = Fixture::new();
    for n in 0..60u64 {
        write_jpeg(
            &fixture.inputs.join(format!("{n:03}.jpg")),
            &blob_image(640, 480, n),
        );
    }
    let cancel = CancelToken::new();
    let token = cancel.clone();
    let cancelled_at = std::cell::Cell::new(None);
    // Only one image fits at a time, so the other three workers are waiting for memory.
    let limiter = MemoryLimiter::new(1);
    let mut index = fixture.open_index();
    let summary = run_with_limiter(
        std::slice::from_ref(&fixture.inputs),
        &fixture.thumbnails(),
        &mut index,
        &Options {
            threads: Some(4),
            memory_budget_bytes: Some(1),
            ..Options::default()
        },
        &limiter,
        &cancel,
        &mut |progress| {
            if progress.phase == Phase::Indexing && progress.done > 0 && !token.is_cancelled() {
                cancelled_at.set(Some(Instant::now()));
                token.cancel();
            }
        },
    )
    .unwrap();
    let cancelled_at = cancelled_at.get().expect("the run was cancelled");
    assert!(summary.cancelled);
    assert!(summary.new > 0 && summary.new < 60, "new: {}", summary.new);
    assert!(
        cancelled_at.elapsed() < Duration::from_secs(5),
        "took {:?} to stop",
        cancelled_at.elapsed()
    );
    assert_eq!((limiter.in_use(), limiter.waiting()), (0, 0));
    // Every row written is complete.
    for row in index.list(SortKey::Path, 0, 1000).unwrap() {
        assert!(row.error.is_none() && row.dhash.is_some());
    }
    assert_eq!(index.count().unwrap(), summary.new);
}

/// Performance smoke test: `cargo test --release --lib perf -- --ignored --nocapture`.
#[test]
#[ignore = "slow: generates about 3000 JPEG files; run with --ignored (preferably --release)"]
fn perf_smoke_3000_images() {
    let fixture = Fixture::new();
    let count = 3000u64;
    let started = Instant::now();
    for n in 0..count {
        let dir = fixture.inputs.join(format!("d{:02}", n % 30));
        write_jpeg(&dir.join(format!("{n:05}.jpg")), &blob_image(800, 600, n));
    }
    println!("generated {count} images in {:?}", started.elapsed());

    let started = Instant::now();
    let first = fixture.run(&CancelToken::new());
    let first_time = started.elapsed();
    println!("first run: {first_time:?} {first:?}");
    assert_eq!((first.found, first.new, first.failed), (count, count, 0));

    let started = Instant::now();
    let second = fixture.run(&CancelToken::new());
    let second_time = started.elapsed();
    println!("second run: {second_time:?} {second:?}");
    assert_eq!(
        (second.unchanged, second.new, second.updated),
        (count, 0, 0)
    );
    assert_eq!(second.thumbnails_written, 0);
    assert!(second_time < first_time / 3);
    assert!(second_time < Duration::from_secs(10));

    let started = Instant::now();
    let groups = group_duplicates(
        &fixture.open_index().all_hashes().unwrap(),
        DEFAULT_MAX_DISTANCE,
    );
    println!(
        "grouping {count} hashes: {:?}, {} groups",
        started.elapsed(),
        groups.len()
    );
}

// --- The content hash -------------------------------------------------------------------------

/// The SHA-256 of a file, computed here with the crate directly (not through `content_hash`).
fn sha256_of(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(fs::read(path).unwrap()))
}

fn path_of(fixture: &Fixture, name: &str) -> String {
    name.split('/')
        .fold(fixture.inputs.clone(), |path, part| path.join(part))
        .to_string_lossy()
        .into_owned()
}

/// The stored content hash of a file of the inputs, `None` when the row has none.
fn stored_hash(fixture: &Fixture, name: &str) -> Option<String> {
    fixture
        .open_index()
        .content_hash_of(&path_of(fixture, name))
        .unwrap()
}

/// The names of `populate`, the broken ones included.
const POPULATED: [&str; 6] = [
    "a.jpg",
    "sub/b.jpg",
    "sub/c.PNG",
    "sub/deeper/d.jpeg",
    "corrupt.jpg",
    "truncated.png",
];

fn stored_hashes(fixture: &Fixture) -> Vec<Option<String>> {
    POPULATED
        .iter()
        .map(|name| stored_hash(fixture, name))
        .collect()
}

/// Turns an index of the current schema into what a version 3 index looked like: no hash column, no
/// index of the hashes, no name columns, `user_version = 3` (what an older application left on the
/// disk).
fn downgrade_to_version_3(fixture: &Fixture) {
    let conn = rusqlite::Connection::open(fixture.paths.cache_dir().join("index.db")).unwrap();
    conn.execute_batch(
        "DROP INDEX images_content_hash; \
         ALTER TABLE images DROP COLUMN content_hash; \
         ALTER TABLE images DROP COLUMN name_key; \
         ALTER TABLE images DROP COLUMN extension; \
         PRAGMA user_version = 3;",
    )
    .unwrap();
}

#[test]
fn every_file_gets_the_hash_of_its_bytes_the_broken_ones_too() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    for name in POPULATED {
        let path = path_of(&fixture, name);
        assert_eq!(
            stored_hash(&fixture, name).as_deref(),
            Some(sha256_of(Path::new(&path)).as_str()),
            "{name}"
        );
    }
    // The files that failed to decode are indexed with an error and still have their hash.
    assert!(fixture.record("corrupt.jpg").error.is_some());
}

#[test]
fn identical_files_share_a_hash_and_a_modified_copy_does_not() {
    let fixture = Fixture::new();
    fixture.populate();
    let original = fixture.inputs.join("a.jpg");
    fs::copy(&original, fixture.inputs.join("copy.jpg")).unwrap();
    // Same size, one byte different.
    let mut bytes = fs::read(&original).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0x01;
    fs::write(fixture.inputs.join("tweak.jpg"), &bytes).unwrap();
    fixture.run(&CancelToken::new());

    let (a, copy, tweak) = (
        stored_hash(&fixture, "a.jpg"),
        stored_hash(&fixture, "copy.jpg"),
        stored_hash(&fixture, "tweak.jpg"),
    );
    assert!(a.is_some());
    assert_eq!(a, copy);
    assert_ne!(a, tweak);
    assert!(tweak.is_some());
    assert_eq!(
        fixture.record("a.jpg").size,
        fixture.record("tweak.jpg").size
    );
}

#[test]
fn a_second_run_keeps_the_hashes_and_writes_nothing() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let hashes = stored_hashes(&fixture);
    let rows = fixture.open_index().list(SortKey::Path, 0, 100).unwrap();

    let summary = fixture.run(&CancelToken::new());
    assert_eq!((summary.unchanged, summary.new, summary.updated), (6, 0, 0));
    assert_eq!(summary.thumbnails_written, 0);
    assert_eq!(hashes, stored_hashes(&fixture));
    // Not a row was written: the scan times are the ones of the first run.
    assert_eq!(
        rows,
        fixture.open_index().list(SortKey::Path, 0, 100).unwrap()
    );
}

#[test]
fn a_modified_file_gets_its_new_hash() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let before = stored_hash(&fixture, "sub/c.PNG");

    let path = fixture.inputs.join("sub").join("c.PNG");
    write_png(&path, &blob_image(300, 200, 77));
    set_mtime(&path, in_a_minute());
    fixture.run(&CancelToken::new());

    let after = stored_hash(&fixture, "sub/c.PNG");
    assert_ne!(before, after);
    assert_eq!(after.as_deref(), Some(sha256_of(&path).as_str()));
}

#[test]
fn a_version_3_index_gets_its_hashes_without_decoding_or_rewriting_a_row() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    let hashes = stored_hashes(&fixture);
    let rows = fixture.open_index().list(SortKey::Path, 0, 100).unwrap();
    let thumbnails = snapshot(&fixture.thumbnails());
    downgrade_to_version_3(&fixture);

    // The queries read it as empty until the scan migrates it.
    assert!(
        IndexStore::open_read_only(&fixture.paths.cache_dir())
            .unwrap()
            .is_none()
    );

    let mut done = Vec::new();
    let summary = fixture.run_with(&CancelToken::new(), &mut |progress| {
        if progress.phase == Phase::Indexing {
            done.push(progress.done);
        }
    });
    // Every row was kept as it is: counted unchanged, nothing decoded or written but the hash.
    assert_eq!(
        summary,
        Summary {
            found: 6,
            unchanged: 6,
            ..Summary::default()
        }
    );
    assert_eq!(done.first(), Some(&0));
    assert_eq!(done.last(), Some(&6));
    assert!(done.windows(2).all(|pair| pair[0] <= pair[1]), "{done:?}");

    let after = stored_hashes(&fixture);
    assert_eq!(after, hashes);
    assert!(after.iter().all(Option::is_some));
    assert_eq!(
        rows,
        fixture.open_index().list(SortKey::Path, 0, 100).unwrap()
    );
    assert_eq!(thumbnails, snapshot(&fixture.thumbnails()));
    assert!(
        IndexStore::open_read_only(&fixture.paths.cache_dir())
            .unwrap()
            .is_some()
    );

    // And the next run has nothing left to do.
    let summary = fixture.run(&CancelToken::new());
    assert_eq!(summary.unchanged, 6);
}

#[test]
fn cancelling_the_hashing_of_an_older_index_writes_no_partial_hash() {
    let fixture = Fixture::new();
    fixture.populate();
    fixture.run(&CancelToken::new());
    downgrade_to_version_3(&fixture);

    let cancel = CancelToken::new();
    let token = cancel.clone();
    let summary = fixture.run_with(&cancel, &mut |progress| {
        if progress.phase == Phase::Indexing {
            token.cancel();
        }
    });
    assert!(summary.cancelled);
    assert_eq!(summary.removed, 0);
    // The rows are all there, none has a hash (not even a part of one).
    assert_eq!(fixture.open_index().count().unwrap(), 6);
    assert!(stored_hashes(&fixture).iter().all(Option::is_none));

    let summary = fixture.run(&CancelToken::new());
    assert_eq!((summary.unchanged, summary.cancelled), (6, false));
    for name in POPULATED {
        let path = path_of(&fixture, name);
        assert_eq!(
            stored_hash(&fixture, name).as_deref(),
            Some(sha256_of(Path::new(&path)).as_str())
        );
    }
}

#[test]
fn cancelling_a_first_run_leaves_no_row_and_so_no_hash() {
    let fixture = Fixture::new();
    fixture.populate();
    let cancel = CancelToken::new();
    let token = cancel.clone();
    fixture.run_with(&cancel, &mut |progress| {
        if progress.phase == Phase::Indexing {
            token.cancel();
        }
    });
    assert_eq!(fixture.open_index().count().unwrap(), 0);
    fixture.run(&CancelToken::new());
    assert!(stored_hash(&fixture, "a.jpg").is_some());
}

#[test]
fn a_file_that_cannot_be_read_gets_no_hash_and_a_stopped_read_gives_nothing() {
    let fixture = Fixture::new();
    fixture.populate();
    let missing = ScannedFile {
        path: path_of(&fixture, "missing.jpg"),
        size: 1,
        mtime_ns: 1,
    };
    // Unreadable: no hash, but not a stop.
    assert_eq!(hash_content(&missing, &|| false), Some(None));
    let real = ScannedFile {
        path: path_of(&fixture, "a.jpg"),
        size: 1,
        mtime_ns: 1,
    };
    // Stopped: nothing to record at all.
    assert_eq!(hash_content(&real, &|| true), None);
    assert_eq!(
        hash_content(&real, &|| false),
        Some(Some(sha256_of(Path::new(&real.path))))
    );
}

/// A file another process holds open without sharing (Windows): the scan lists it, can neither
/// decode nor hash it, records the image with its error and no hash, and the next run, once the
/// file is free again, only hashes it.
#[cfg(windows)]
#[test]
fn a_locked_file_does_not_stop_the_run_and_is_hashed_once_free() {
    use std::os::windows::fs::OpenOptionsExt;

    let fixture = Fixture::new();
    fixture.populate();
    let locked_path = fixture.inputs.join("a.jpg");
    let lock = File::options()
        .read(true)
        .share_mode(0)
        .open(&locked_path)
        .unwrap();

    let summary = fixture.run(&CancelToken::new());
    assert_eq!(
        (summary.found, summary.new, summary.cancelled),
        (6, 6, false)
    );
    let record = fixture.record("a.jpg");
    assert!(record.error.as_deref().unwrap().starts_with("io:"));
    assert_eq!(stored_hash(&fixture, "a.jpg"), None);
    assert!(stored_hash(&fixture, "sub/b.jpg").is_some());

    drop(lock);
    let summary = fixture.run(&CancelToken::new());
    // The row (with its error) is unchanged: only its hash is read.
    assert_eq!((summary.unchanged, summary.new, summary.updated), (6, 0, 0));
    assert_eq!(
        stored_hash(&fixture, "a.jpg").as_deref(),
        Some(sha256_of(&locked_path).as_str())
    );
    assert!(fixture.record("a.jpg").error.is_some());
}
