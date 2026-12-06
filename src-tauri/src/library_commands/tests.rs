use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Instant;

use super::*;
use crate::library::cluster::ClusterError;
use crate::library::index::Stats;
use crate::library::removal::RemovalError;
use crate::library::testutil::{blob_image, write_jpeg};
use crate::library::{Phase, Summary};
use crate::session::{SessionStatus, SessionStore};

/// An application data folder, a tree of photos and the managed states built on them.
struct Fixture {
    tmp: tempfile::TempDir,
    session: Arc<SessionState>,
    job: LibraryJob,
}

impl Fixture {
    fn new(images: u64) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        for n in 0..images {
            write_jpeg(
                &tmp.path().join("photos").join(format!("img{n:03}.jpg")),
                &blob_image(64, 48, n + 1),
            );
        }
        fs::create_dir_all(tmp.path().join("photos")).unwrap();
        let session = Arc::new(SessionState::new(SessionStore::new(
            tmp.path().join("appdata"),
        )));
        Self {
            tmp,
            session,
            job: LibraryJob::new(),
        }
    }

    fn config(&self) -> SessionConfig {
        SessionConfig {
            input_folders: vec![self.tmp.path().join("photos")],
            output_folder: self.tmp.path().join("sorted"),
            path_template: "{year}/{filename}".to_string(),
        }
    }

    fn create(&self) {
        create_session(&self.session, &self.job, self.config()).unwrap();
    }

    fn session_dir(&self) -> PathBuf {
        self.tmp.path().join("appdata").join("session")
    }

    fn dirs(&self) -> Dirs {
        Dirs::of(&self.session)
    }

    fn start(&self) -> Result<(), CommandError> {
        start_scan(&self.session, &self.job, silent_sink())
    }

    fn wait(&self) -> ScanStatus {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let status = self.job.status();
            if !matches!(status, ScanStatus::Running { .. }) {
                return status;
            }
            assert!(Instant::now() < deadline, "timeout");
            thread::sleep(Duration::from_millis(5));
        }
    }
}

fn silent_sink() -> EventSink {
    Arc::new(|_| {})
}

/// A sink that holds the job on its first indexing progress report until released.
struct Hold {
    reached: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

fn holding_sink() -> (EventSink, Hold) {
    let (reached_tx, reached) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let reached_tx = Mutex::new(reached_tx);
    let release_rx = Mutex::new(release_rx);
    let held = AtomicBool::new(false);
    let sink: EventSink = Arc::new(move |event| {
        if matches!(&event, ScanEvent::Progress(p) if p.phase == Phase::Indexing)
            && !held.swap(true, Ordering::SeqCst)
        {
            let _ = reached_tx
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .send(());
            let _ = release_rx
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .recv();
        }
    });
    (sink, Hold { reached, release })
}

fn error_code<T: std::fmt::Debug>(result: Result<T, CommandError>) -> &'static str {
    result.unwrap_err().code()
}

// --- scan_start -----------------------------------------------------------------------------

#[test]
fn starting_without_a_session_is_refused() {
    let fixture = Fixture::new(1);
    assert_eq!(error_code(fixture.start()), "no_session");
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
    // Nothing was created.
    assert!(!fixture.session_dir().exists());
}

#[test]
fn starting_with_an_unreadable_session_reports_why() {
    let fixture = Fixture::new(1);
    fs::create_dir_all(fixture.session_dir()).unwrap();
    fs::write(fixture.session_dir().join("session.json"), b"{ broken").unwrap();
    assert_eq!(error_code(fixture.start()), "session_corrupted");
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
}

#[test]
fn scans_the_inputs_of_the_session_and_the_queries_see_the_result() {
    let fixture = Fixture::new(6);
    fixture.create();
    fixture.start().unwrap();
    let ScanStatus::Finished { summary } = fixture.wait() else {
        panic!("not finished");
    };
    assert_eq!((summary.found, summary.new, summary.failed), (6, 6, 0));

    let dirs = fixture.dirs();
    let counts = stats_in(&fixture.job, &dirs, None).unwrap();
    assert_eq!((counts.total, counts.failed, counts.hashed), (6, 0, 6));

    let page = list_in(&fixture.job, &dirs, Sort::Path, 0, 4, None, None).unwrap();
    assert_eq!(page.len(), 4);
    assert!(page[0].record.data.path.ends_with("img000.jpg"));
    for view in &page {
        let thumbnail = view.thumbnail_path.as_deref().unwrap();
        assert!(Path::new(thumbnail).starts_with(&dirs.thumbnails));
        assert!(Path::new(thumbnail).is_file(), "{thumbnail}");
    }
    let one = get_in(&fixture.job, &dirs, page[1].record.id)
        .unwrap()
        .unwrap();
    assert_eq!(one, page[1]);
    assert_eq!(get_in(&fixture.job, &dirs, 9999).unwrap(), None);
    assert_eq!(
        error_code(duplicates_in(&fixture.job, &dirs, Some(65))),
        "invalid_argument"
    );
    duplicates_in(&fixture.job, &dirs, None).unwrap();
}

#[test]
fn a_second_start_is_a_quick_no_op() {
    let fixture = Fixture::new(5);
    fixture.create();
    fixture.start().unwrap();
    fixture.wait();
    let started = Instant::now();
    fixture.start().unwrap();
    let ScanStatus::Finished { summary } = fixture.wait() else {
        panic!("not finished");
    };
    assert_eq!((summary.new, summary.updated, summary.unchanged), (0, 0, 5));
    assert_eq!(summary.thumbnails_written, 0);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn a_scan_cannot_start_twice_at_once() {
    let fixture = Fixture::new(3);
    fixture.create();
    let (sink, hold) = holding_sink();
    start_scan(&fixture.session, &fixture.job, sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(error_code(fixture.start()), "scan_already_running");
    // The queries work while the job is running.
    let dirs = fixture.dirs();
    stats_in(&fixture.job, &dirs, None).unwrap();
    list_in(&fixture.job, &dirs, Sort::DateTaken, 0, 10, None, None).unwrap();
    hold.release.send(()).unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
}

// --- Queries without an index ---------------------------------------------------------------

#[test]
fn the_queries_of_a_session_without_an_index_are_empty() {
    let fixture = Fixture::new(2);
    fixture.create();
    let dirs = fixture.dirs();
    assert_eq!(
        stats_in(&fixture.job, &dirs, None).unwrap(),
        Stats::default()
    );
    assert!(
        list_in(&fixture.job, &dirs, Sort::Path, 0, 10, None, None)
            .unwrap()
            .is_empty()
    );
    assert_eq!(get_in(&fixture.job, &dirs, 1).unwrap(), None);
    assert!(duplicates_in(&fixture.job, &dirs, None).unwrap().is_empty());
    // Reading never creates the index.
    assert!(!dirs.cache.join("index.db").exists());
}

#[test]
fn the_queries_after_a_reset_are_empty_and_recreate_nothing() {
    let fixture = Fixture::new(2);
    fixture.create();
    let dirs = fixture.dirs();
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    assert_eq!(
        stats_in(&fixture.job, &dirs, None).unwrap(),
        Stats::default()
    );
    assert!(
        list_in(&fixture.job, &dirs, Sort::Path, 0, 10, None, None)
            .unwrap()
            .is_empty()
    );
    assert!(!fixture.session_dir().exists());
}

// --- Previews -------------------------------------------------------------------------------

/// A fixture with a scanned session: the ids of its images, in path order.
fn scanned(images: u64) -> (Fixture, Vec<i64>) {
    let fixture = Fixture::new(images);
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    let ids = list_in(
        &fixture.job,
        &fixture.dirs(),
        Sort::Path,
        0,
        100,
        None,
        None,
    )
    .unwrap()
    .iter()
    .map(|view| view.record.id)
    .collect();
    (fixture, ids)
}

#[test]
fn a_preview_is_made_under_the_session_previews_folder() {
    let (fixture, ids) = scanned(2);
    let dirs = fixture.dirs();
    assert!(!dirs.previews.exists(), "created by the first preview");

    let path = preview_in(&fixture.job, &dirs, ids[0]).unwrap();
    assert!(Path::new(&path).starts_with(&dirs.previews));
    assert!(Path::new(&path).is_file());
    assert_eq!(preview_in(&fixture.job, &dirs, ids[0]).unwrap(), path);
    assert_ne!(preview_in(&fixture.job, &dirs, ids[1]).unwrap(), path);
    assert_eq!(fs::read_dir(&dirs.previews).unwrap().count(), 2);
    // The photos are only read.
    assert_eq!(
        fs::read_dir(fixture.tmp.path().join("photos"))
            .unwrap()
            .count(),
        2
    );

    assert_eq!(
        error_code(preview_in(&fixture.job, &dirs, 9999)),
        "image_not_found"
    );
}

#[test]
fn a_preview_without_a_session_finds_nothing_and_creates_nothing() {
    let fixture = Fixture::new(3);
    let dirs = fixture.dirs();
    assert_eq!(
        error_code(preview_in(&fixture.job, &dirs, 1)),
        "image_not_found"
    );
    assert!(!fixture.session_dir().exists());
}

#[test]
fn a_reset_deletes_the_previews() {
    let (fixture, ids) = scanned(2);
    let dirs = fixture.dirs();
    preview_in(&fixture.job, &dirs, ids[0]).unwrap();
    assert!(dirs.previews.is_dir());

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();

    assert!(!dirs.previews.exists());
    assert!(!fixture.session_dir().exists());
    // A preview asked afterwards finds no image and recreates nothing.
    assert_eq!(
        error_code(preview_in(&fixture.job, &dirs, ids[0])),
        "image_not_found"
    );
    assert!(!fixture.session_dir().exists());
}

#[test]
fn a_reset_cancels_a_preview_that_waits_for_memory() {
    let (fixture, ids) = scanned(1);
    let dirs = fixture.dirs();
    // Another decode uses the whole budget: the preview waits for it.
    let limiter = fixture.job.memory_limiter();
    let hold = limiter.acquire(limiter.budget(), &|| false).unwrap();

    let waiting = {
        let job = fixture.job.clone();
        let dirs = dirs.clone();
        let id = ids[0];
        thread::spawn(move || preview_in(&job, &dirs, id))
    };
    let deadline = Instant::now() + Duration::from_secs(30);
    while limiter.waiting() == 0 {
        assert!(Instant::now() < deadline, "the preview never waited");
        thread::sleep(Duration::from_millis(5));
    }

    // The reset does not wait for the memory: it cancels the preview first.
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)).unwrap();
    assert_eq!(error_code(waiting.join().unwrap()), "preview_cancelled");
    drop(hold);
    assert!(!fixture.session_dir().exists());

    // The cancellation was for that reset only: a new session gets its previews.
    assert!(!fixture.job.preview_cancel_token().is_cancelled());
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    let id = list_in(&fixture.job, &fixture.dirs(), Sort::Path, 0, 1, None, None).unwrap()[0]
        .record
        .id;
    preview_in(&fixture.job, &fixture.dirs(), id).unwrap();
}

#[test]
fn a_reset_that_times_out_does_not_leave_previews_cancelled() {
    let (fixture, ids) = scanned(3);
    let (sink, hold) = holding_sink();
    start_scan(&fixture.session, &fixture.job, sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();

    let error = reset_session(&fixture.session, &fixture.job, Duration::from_millis(150));
    assert_eq!(error_code(error), "scan_cancel_timeout");
    assert!(!fixture.job.preview_cancel_token().is_cancelled());
    preview_in(&fixture.job, &fixture.dirs(), ids[0]).unwrap();

    hold.release.send(()).unwrap();
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(30)).unwrap();
}

// --- Reset ----------------------------------------------------------------------------------

#[test]
fn a_reset_during_a_scan_cancels_it_and_deletes_everything() {
    let fixture = Fixture::new(20);
    fixture.create();
    let (sink, hold) = holding_sink();
    start_scan(&fixture.session, &fixture.job, sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();
    assert!(fixture.dirs().cache.join("index.db").is_file());

    let release = hold.release.clone();
    let releaser = thread::spawn(move || {
        thread::sleep(Duration::from_millis(100));
        release.send(()).unwrap();
    });
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(30)).unwrap();
    releaser.join().unwrap();

    // The whole session directory is gone (on Windows an index connection left open would have
    // made the deletion fail), the job is idle and nothing was recreated.
    assert!(!fixture.session_dir().exists());
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
    assert_eq!(fixture.session.lock().status(), SessionStatus::None);
    thread::sleep(Duration::from_millis(100));
    assert!(!fixture.session_dir().exists());
    // The photos are untouched.
    assert_eq!(
        fs::read_dir(fixture.tmp.path().join("photos"))
            .unwrap()
            .count(),
        20
    );

    // A new session can be created and scanned.
    fixture.create();
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
}

#[test]
fn a_reset_that_cannot_stop_the_scan_deletes_nothing() {
    let fixture = Fixture::new(3);
    fixture.create();
    let (sink, hold) = holding_sink();
    start_scan(&fixture.session, &fixture.job, sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();

    let error = reset_session(&fixture.session, &fixture.job, Duration::from_millis(150));
    assert_eq!(error_code(error), "scan_cancel_timeout");
    assert!(fixture.session_dir().join("session.json").is_file());
    assert!(matches!(
        fixture.session.lock().status(),
        SessionStatus::Existing { .. }
    ));

    hold.release.send(()).unwrap();
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(30)).unwrap();
    assert!(!fixture.session_dir().exists());
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
}

#[test]
fn a_reset_without_a_session_is_not_an_error() {
    let fixture = Fixture::new(0);
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(1)).unwrap();
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(1)).unwrap();
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
}

#[test]
fn a_reset_clears_the_result_of_a_finished_job() {
    let fixture = Fixture::new(2);
    fixture.create();
    fixture.start().unwrap();
    fixture.wait();
    assert!(matches!(fixture.job.status(), ScanStatus::Finished { .. }));
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    assert_eq!(fixture.job.status(), ScanStatus::Idle);
}

#[test]
fn creating_a_session_leaves_the_job_idle() {
    let fixture = Fixture::new(2);
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    // The session data disappears behind the application's back; the stale result must not
    // survive into the new session.
    fs::remove_dir_all(fixture.session_dir()).unwrap();
    assert!(matches!(fixture.job.status(), ScanStatus::Finished { .. }));
    fixture.create();
    assert_eq!(fixture.job.status(), ScanStatus::Idle);

    // A refused creation changes nothing.
    fixture.start().unwrap();
    fixture.wait();
    let error = create_session(&fixture.session, &fixture.job, fixture.config()).unwrap_err();
    assert_eq!(error.code(), "session_already_exists");
    assert!(matches!(fixture.job.status(), ScanStatus::Finished { .. }));
}

// --- Errors and events ----------------------------------------------------------------------

#[test]
fn errors_serialise_with_the_code_of_what_failed() {
    let cases: Vec<(CommandError, &str)> = vec![
        (SessionError::NoSession.into(), "no_session"),
        (JobError::AlreadyRunning.into(), "scan_already_running"),
        (JobError::CancelTimeout.into(), "scan_cancel_timeout"),
        (JobError::Spawn("x".into()).into(), "internal_error"),
        (
            QueryError::InvalidArgument("bad".into()).into(),
            "invalid_argument",
        ),
        (LibraryError::Database("x".into()).into(), "index_database"),
        (
            LibraryError::SchemaTooNew {
                found: 9,
                supported: 1,
            }
            .into(),
            "index_schema_too_new",
        ),
        (LibraryError::Io("x".into()).into(), "io"),
        (PreviewError::NotFound.into(), "image_not_found"),
        (PreviewError::Cancelled.into(), "preview_cancelled"),
        (
            PreviewError::Image(crate::library::ImageError::TooLarge {
                width: 1,
                height: 1,
            })
            .into(),
            "too_large",
        ),
        (PreviewError::Write("x".into()).into(), "io"),
        (ClusterError::ClusterNotFound.into(), "cluster_not_found"),
        (ClusterError::ImageNotFound.into(), "image_not_found"),
        (
            ClusterError::InvalidArgument("bad".into()).into(),
            "invalid_argument",
        ),
        (
            ClusterError::Library(LibraryError::Io("x".into())).into(),
            "io",
        ),
        (RemovalError::ImageNotFound.into(), "image_not_found"),
        (
            RemovalError::InvalidArgument("bad".into()).into(),
            "invalid_argument",
        ),
        (CommandError::Internal("x".into()), "internal_error"),
    ];
    for (error, code) in cases {
        let json = serde_json::to_value(&error).unwrap();
        assert_eq!(json["code"], code);
        assert!(json["message"].as_str().is_some_and(|m| !m.is_empty()));
        assert!(json.get("context").is_none(), "{code}");
    }
}

#[test]
fn a_wrapped_session_error_keeps_its_context() {
    let error: CommandError = SessionError::NestedInputs {
        outer: PathBuf::from(r"C:\a"),
        inner: PathBuf::from(r"C:\a\b"),
    }
    .into();
    let json = serde_json::to_value(&error).unwrap();
    assert_eq!(json["code"], "nested_inputs");
    assert_eq!(
        json["context"],
        serde_json::json!({ "path": r"C:\a\b", "otherPath": r"C:\a" })
    );
}

#[test]
fn event_names_are_the_documented_ones() {
    assert_eq!(PROGRESS_EVENT, "scan://progress");
    assert_eq!(FINISHED_EVENT, "scan://finished");
    assert_eq!(FAILED_EVENT, "scan://failed");
}

#[test]
fn payloads_are_the_documented_ones() {
    let progress = serde_json::to_value(crate::library::Progress {
        phase: Phase::Indexing,
        done: 3,
        total: Some(10),
    })
    .unwrap();
    assert_eq!(
        progress,
        serde_json::json!({ "phase": "indexing", "done": 3, "total": 10 })
    );
    let finished = serde_json::to_value(Summary {
        cancelled: true,
        ..Summary::default()
    })
    .unwrap();
    for key in [
        "found",
        "new",
        "updated",
        "unchanged",
        "removed",
        "failed",
        "cancelled",
        "thumbnailsWritten",
        "warnings",
    ] {
        assert!(finished.get(key).is_some(), "{key}");
    }
    assert_eq!(finished["cancelled"], true);
    let failed = serde_json::to_value(crate::library::job::JobFailure {
        code: "io".into(),
        message: "disk".into(),
    })
    .unwrap();
    assert_eq!(
        failed,
        serde_json::json!({ "code": "io", "message": "disk" })
    );
}

// --- Similarity sort ------------------------------------------------------------------------

/// Names of the images of a similarity page, in order.
fn similar_names(fixture: &Fixture, offset: u64, limit: u64, distance: Option<i64>) -> Vec<String> {
    list_in(
        &fixture.job,
        &fixture.dirs(),
        Sort::Similarity,
        offset,
        limit,
        distance,
        None,
    )
    .unwrap()
    .into_iter()
    .map(|view| {
        Path::new(&view.record.data.path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned()
    })
    .collect()
}

/// Three different pictures, a copy of the first one, a copy of the second one that sorts last,
/// and a file that is not an image (no hash).
fn similarity_fixture() -> Fixture {
    let fixture = Fixture::new(3);
    let photos = fixture.tmp.path().join("photos");
    write_jpeg(&photos.join("copy-of-img000.jpg"), &blob_image(64, 48, 1));
    write_jpeg(
        &photos.join("zz-copy-of-img001.jpg"),
        &blob_image(64, 48, 2),
    );
    fs::write(photos.join("aa-broken.jpg"), b"not a jpeg").unwrap();
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    fixture
}

const SIMILAR_ORDER: [&str; 6] = [
    "copy-of-img000.jpg",
    "img000.jpg",
    "img001.jpg",
    "zz-copy-of-img001.jpg",
    "img002.jpg",
    "aa-broken.jpg",
];

#[test]
fn the_similarity_sort_groups_the_copies_and_puts_unhashed_images_last() {
    let fixture = similarity_fixture();
    assert_eq!(similar_names(&fixture, 0, 100, None), SIMILAR_ORDER);
    assert_eq!(similar_names(&fixture, 0, 100, Some(0)), SIMILAR_ORDER);
    // Pages cut the groups anywhere without losing or repeating an image.
    let mut paged = similar_names(&fixture, 0, 2, Some(5));
    paged.extend(similar_names(&fixture, 2, 3, Some(5)));
    paged.extend(similar_names(&fixture, 5, 3, Some(5)));
    assert_eq!(paged, SIMILAR_ORDER);
    // The other sorts are untouched: by path, the broken file comes first.
    let by_path = list_in(&fixture.job, &fixture.dirs(), Sort::Path, 0, 1, None, None).unwrap();
    assert!(by_path[0].record.data.path.ends_with("aa-broken.jpg"));
}

#[test]
fn the_similarity_distance_is_checked_only_for_the_similarity_sort() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    for distance in [-1, 65, i64::MAX] {
        assert_eq!(
            error_code(list_in(
                &fixture.job,
                &dirs,
                Sort::Similarity,
                0,
                10,
                Some(distance),
                None
            )),
            "invalid_argument"
        );
        // Ignored by the other sorts.
        assert_eq!(
            list_in(&fixture.job, &dirs, Sort::Path, 0, 10, Some(distance), None)
                .unwrap()
                .len(),
            6
        );
    }
    assert_eq!(similar_names(&fixture, 0, 10, Some(64)).len(), 6);
}

#[test]
fn the_similarity_order_follows_a_new_scan_and_a_reset() {
    let fixture = similarity_fixture();
    assert_eq!(similar_names(&fixture, 0, 100, None), SIMILAR_ORDER);
    let generation = fixture.job.similarity().generation();

    // A new copy of the third picture, found by the next scan: it joins the order at the end of
    // the job, without anybody having to ask for it.
    write_jpeg(
        &fixture
            .tmp
            .path()
            .join("photos")
            .join("a-copy-of-img002.jpg"),
        &blob_image(64, 48, 3),
    );
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert!(fixture.job.similarity().generation() > generation);
    assert_eq!(
        similar_names(&fixture, 0, 100, None),
        [
            "a-copy-of-img002.jpg",
            "img002.jpg",
            "copy-of-img000.jpg",
            "img000.jpg",
            "img001.jpg",
            "zz-copy-of-img001.jpg",
            "aa-broken.jpg"
        ]
    );

    // A reset forgets everything: nothing is served from the cache, nothing is recreated.
    let generation = fixture.job.similarity().generation();
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    assert!(fixture.job.similarity().generation() > generation);
    assert!(similar_names(&fixture, 0, 100, None).is_empty());
    assert!(!fixture.session_dir().exists());
}

#[test]
fn a_reset_does_not_wait_for_an_order_being_computed() {
    let fixture = similarity_fixture();
    // The computation of an order runs outside the gate: a reset in the middle is not blocked.
    let result = thread::scope(|scope| {
        let query = scope.spawn(|| similar_names(&fixture, 0, 100, Some(3)));
        let reset = reset_session(&fixture.session, &fixture.job, Duration::from_secs(10));
        query.join().unwrap();
        reset
    });
    result.unwrap();
    assert!(!fixture.session_dir().exists());
    assert!(similar_names(&fixture, 0, 100, Some(3)).is_empty());
}

// --- Previews and the gate ------------------------------------------------------------------

/// A preview stuck in the read of its original: `reached` says it is there, `release` lets it go.
struct StuckPreview {
    handle: thread::JoinHandle<Result<String, CommandError>>,
    reached: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

fn stuck_preview(fixture: &Fixture, id: i64) -> StuckPreview {
    let (reached_tx, reached) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let job = fixture.job.clone();
    let dirs = fixture.dirs();
    let handle = thread::spawn(move || {
        preview_in_using(&job, &dirs, id, &|| {
            let _ = reached_tx.send(());
            let _ = release_rx.recv();
        })
    });
    reached.recv_timeout(Duration::from_secs(30)).unwrap();
    StuckPreview {
        handle,
        reached,
        release,
    }
}

/// Runs `work` on another thread and returns its result, or `None` when it did not complete in
/// five seconds (the thread is then left behind).
fn within_five_seconds<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(work());
    });
    rx.recv_timeout(Duration::from_secs(5)).ok()
}

#[test]
fn a_reset_does_not_wait_for_a_preview_stuck_in_a_slow_read() {
    let (fixture, ids) = scanned(2);
    let stuck = stuck_preview(&fixture, ids[0]);
    let _ = &stuck.reached;

    let reset = within_five_seconds({
        let (session, job) = (fixture.session.clone(), fixture.job.clone());
        move || reset_session(&session, &job, Duration::from_secs(10))
    });
    // Let the preview go in any case, so that a failure does not leave a thread stuck.
    stuck.release.send(()).unwrap();

    assert_eq!(reset.expect("the reset waited for the preview"), Ok(()));
    assert!(!fixture.session_dir().exists());
    // The preview that ends after the reset writes nothing and says it was cancelled.
    assert_eq!(
        error_code(stuck.handle.join().unwrap()),
        "preview_cancelled"
    );
    assert!(!fixture.session_dir().exists(), "nothing was recreated");
    assert!(!fixture.dirs().previews.exists());
}

#[test]
fn a_preview_that_ends_after_a_reset_and_a_new_session_writes_nothing() {
    let (fixture, ids) = scanned(1);
    let stuck = stuck_preview(&fixture, ids[0]);

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)).unwrap();
    // A new session already exists (and is scanned) when the old preview ends.
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    stuck.release.send(()).unwrap();

    assert_eq!(
        error_code(stuck.handle.join().unwrap()),
        "preview_cancelled"
    );
    assert!(!fixture.dirs().previews.exists());
}

#[test]
fn the_queries_do_not_wait_for_a_preview_stuck_in_a_slow_read() {
    let (fixture, ids) = scanned(2);
    let stuck = stuck_preview(&fixture, ids[0]);
    let dirs = fixture.dirs();
    let run_queries = |job: LibraryJob, dirs: Dirs| {
        within_five_seconds(move || {
            let stats = stats_in(&job, &dirs, None).map(|counts| counts.total);
            let list = list_in(&job, &dirs, Sort::Path, 0, 10, None, None).map(|views| views.len());
            let similar =
                list_in(&job, &dirs, Sort::Similarity, 0, 10, None, None).map(|v| v.len());
            let one = get_in(&job, &dirs, 1).map(|view| view.is_some());
            (stats, list, similar, one)
        })
    };

    // While the read is stuck.
    let before = run_queries(fixture.job.clone(), dirs.clone());
    // While a reset runs and once it is done.
    let reset = within_five_seconds({
        let (session, job) = (fixture.session.clone(), fixture.job.clone());
        move || reset_session(&session, &job, Duration::from_secs(10))
    });
    let after = run_queries(fixture.job.clone(), dirs);
    stuck.release.send(()).unwrap();
    let _ = stuck.handle.join().unwrap();

    let before = before.expect("a query waited for the preview");
    assert_eq!(before.0, Ok(2));
    assert_eq!(before.1, Ok(2));
    assert_eq!(before.3, Ok(true));
    assert_eq!(reset.expect("the reset waited for the preview"), Ok(()));
    let after = after.expect("a query waited after the reset");
    assert_eq!(after.0, Ok(0));
    assert_eq!(after.1, Ok(0));
    assert_eq!(after.2, Ok(0));
    assert_eq!(after.3, Ok(false));
}

#[test]
fn a_preview_stuck_in_a_slow_read_still_ends_normally_without_a_reset() {
    let (fixture, ids) = scanned(1);
    let dirs = fixture.dirs();
    let stuck = stuck_preview(&fixture, ids[0]);
    stuck.release.send(()).unwrap();
    let path = stuck.handle.join().unwrap().unwrap();
    assert!(Path::new(&path).starts_with(&dirs.previews));
    assert!(Path::new(&path).is_file());
}

#[test]
fn a_preview_that_took_the_token_of_a_previous_reset_is_cancelled_by_the_next_one() {
    // Two overlapping resets, R0 then R1. R0's guard drop stores a live token under the gate;
    // the preview takes it before R1 holds the write side (R1 had only cancelled the old one).
    let (fixture, ids) = scanned(1);
    let dirs = fixture.dirs();
    let job = &fixture.job;

    let (read_tx, read_reached) = mpsc::channel();
    let (read_release, read_release_rx) = mpsc::channel::<()>();
    let (gate_tx, gate_reached) = mpsc::channel();
    let (gate_release, gate_release_rx) = mpsc::channel::<()>();

    thread::scope(|scope| {
        // R0 holds the gate: the preview below waits for it, R1 has nothing to cancel yet.
        let first = job.begin_reset(Duration::from_secs(10)).unwrap();
        let (job_ref, dirs_ref, id) = (job, &dirs, ids[0]);
        let preview = scope.spawn(move || {
            preview_in_using(job_ref, dirs_ref, id, &|| {
                let _ = read_tx.send(());
                let _ = read_release_rx.recv();
            })
        });
        // R1 stops after its first cancellation, before it asks for the write side.
        let session = &fixture.session;
        let second = scope.spawn(move || {
            let guard = job
                .begin_reset_using(Duration::from_secs(10), &|| {
                    let _ = gate_tx.send(());
                    let _ = gate_release_rx.recv();
                })
                .unwrap();
            session.lock().reset().unwrap();
            drop(guard);
        });
        gate_reached.recv_timeout(Duration::from_secs(30)).unwrap();

        // R0 ends (its guard stores a live token); the preview takes it and reaches its read.
        drop(first);
        read_reached.recv_timeout(Duration::from_secs(30)).unwrap();

        // R1 goes on: it holds the write side (the preview holds nothing), deletes the session.
        gate_release.send(()).unwrap();
        second.join().unwrap();
        assert!(!fixture.session_dir().exists());

        // A new session exists, with an index, when the old preview ends.
        fixture.create();
        fixture.start().unwrap();
        assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
        read_release.send(()).unwrap();

        assert_eq!(error_code(preview.join().unwrap()), "preview_cancelled");
    });
    assert!(!fixture.dirs().previews.exists(), "nothing was written");
}

// --- Positions ------------------------------------------------------------------------------

#[test]
fn the_position_of_an_image_is_its_index_in_every_sort() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    for (sort, distance) in [
        (Sort::Path, None),
        (Sort::DateTaken, None),
        (Sort::Similarity, None),
        (Sort::Similarity, Some(0)),
        (Sort::Similarity, Some(64)),
    ] {
        let page = list_in(&fixture.job, &dirs, sort, 0, 100, distance, None).unwrap();
        assert_eq!(page.len(), 6);
        for (index, view) in page.iter().enumerate() {
            assert_eq!(
                position_in(&fixture.job, &dirs, view.record.id, sort, distance, None).unwrap(),
                Some(index as u64),
                "{sort:?} {distance:?}"
            );
        }
        assert_eq!(
            position_in(&fixture.job, &dirs, 9999, sort, distance, None).unwrap(),
            None
        );
    }
    assert_eq!(
        error_code(position_in(
            &fixture.job,
            &dirs,
            1,
            Sort::Similarity,
            Some(65),
            None
        )),
        "invalid_argument"
    );
    // Ignored by the other sorts, like for `list_in`.
    position_in(&fixture.job, &dirs, 1, Sort::Path, Some(65), None).unwrap();
}

#[test]
fn a_position_follows_a_new_scan_and_is_none_after_a_reset() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let id = list_in(&fixture.job, &dirs, Sort::Path, 5, 1, None, None).unwrap()[0]
        .record
        .id;
    assert_eq!(
        position_in(&fixture.job, &dirs, id, Sort::Path, None, None).unwrap(),
        Some(5)
    );
    let similar_before = position_in(&fixture.job, &dirs, id, Sort::Similarity, None, None)
        .unwrap()
        .unwrap();
    // An image that sorts first by path (and is not similar to anything) appears: the image moves
    // down by one by path.
    write_jpeg(
        &fixture.tmp.path().join("photos").join("0-new.jpg"),
        &blob_image(64, 48, 9),
    );
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(
        position_in(&fixture.job, &dirs, id, Sort::Path, None, None).unwrap(),
        Some(6)
    );
    // In the similarity order it follows the page of the new order, whatever it is.
    let page = list_in(&fixture.job, &dirs, Sort::Similarity, 0, 100, None, None).unwrap();
    let offset = page.iter().position(|view| view.record.id == id).unwrap();
    assert_eq!(
        position_in(&fixture.job, &dirs, id, Sort::Similarity, None, None).unwrap(),
        Some(offset as u64)
    );
    assert!(similar_before < 6 && offset < 7);

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    for sort in [Sort::Path, Sort::DateTaken, Sort::Similarity] {
        assert_eq!(
            position_in(&fixture.job, &dirs, id, sort, None, None).unwrap(),
            None
        );
    }
    assert!(!fixture.session_dir().exists());
}

// --- Ids of a range -------------------------------------------------------------------------

fn listed_ids(
    fixture: &Fixture,
    sort: Sort,
    offset: u64,
    limit: u64,
    distance: Option<i64>,
) -> Vec<i64> {
    list_in(
        &fixture.job,
        &fixture.dirs(),
        sort,
        offset,
        limit,
        distance,
        None,
    )
    .unwrap()
    .iter()
    .map(|view| view.record.id)
    .collect()
}

#[test]
fn the_ids_of_a_range_are_the_ids_of_the_pages_in_every_sort() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    for (sort, distance) in [
        (Sort::Path, None),
        (Sort::DateTaken, None),
        (Sort::Similarity, None),
        (Sort::Similarity, Some(0)),
        (Sort::Similarity, Some(64)),
    ] {
        for (offset, limit) in [(0, 100), (0, 2), (2, 3), (5, 10), (6, 10), (100, 10)] {
            let range = ids_in(&fixture.job, &dirs, sort, offset, limit, distance, None).unwrap();
            assert_eq!(
                range.iter().map(|image| image.id).collect::<Vec<_>>(),
                listed_ids(&fixture, sort, offset, limit, distance),
                "{sort:?} {distance:?} {offset}+{limit}"
            );
        }
        // The size is the one of the record.
        let views = list_in(&fixture.job, &dirs, sort, 0, 100, distance, None).unwrap();
        let range = ids_in(&fixture.job, &dirs, sort, 0, 100, distance, None).unwrap();
        for (view, image) in views.iter().zip(&range) {
            assert_eq!(view.record.data.size, image.size);
        }
    }
}

#[test]
fn the_ids_of_a_range_check_the_distance_only_for_the_similarity_sort() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    for distance in [-1, 65, i64::MAX] {
        assert_eq!(
            error_code(ids_in(
                &fixture.job,
                &dirs,
                Sort::Similarity,
                0,
                10,
                Some(distance),
                None
            )),
            "invalid_argument"
        );
        // Ignored by the other sorts, like for `list_in`.
        assert_eq!(
            ids_in(&fixture.job, &dirs, Sort::Path, 0, 10, Some(distance), None)
                .unwrap()
                .len(),
            6
        );
    }
}

#[test]
fn the_ids_of_a_range_follow_a_new_scan_and_are_empty_after_a_reset() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let before = ids_in(&fixture.job, &dirs, Sort::Similarity, 0, 100, None, None).unwrap();
    write_jpeg(
        &fixture.tmp.path().join("photos").join("0-new.jpg"),
        &blob_image(64, 48, 9),
    );
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    for sort in [Sort::Path, Sort::DateTaken, Sort::Similarity] {
        let range = ids_in(&fixture.job, &dirs, sort, 0, 100, None, None).unwrap();
        assert_eq!(range.len(), 7, "{sort:?}");
        assert_eq!(
            range.iter().map(|image| image.id).collect::<Vec<_>>(),
            listed_ids(&fixture, sort, 0, 100, None),
            "{sort:?}"
        );
    }
    assert!(before.len() < 7);

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    for sort in [Sort::Path, Sort::DateTaken, Sort::Similarity] {
        assert!(
            ids_in(&fixture.job, &dirs, sort, 0, 100, None, None)
                .unwrap()
                .is_empty(),
            "{sort:?}"
        );
    }
    assert!(!fixture.session_dir().exists());
}

#[test]
fn the_ids_of_a_range_wait_for_a_reset_in_progress() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    for sort in [Sort::Path, Sort::Similarity] {
        let guard = fixture.job.begin_reset(Duration::from_secs(5)).unwrap();
        thread::scope(|scope| {
            let query = scope.spawn(|| ids_in(&fixture.job, &dirs, sort, 0, 100, None, None));
            thread::sleep(Duration::from_millis(100));
            assert!(!query.is_finished(), "{sort:?}: the gate is closed");
            drop(guard);
            assert_eq!(query.join().unwrap().unwrap().len(), 6, "{sort:?}");
        });
    }
}

// --- Clusters -------------------------------------------------------------------------------

/// The file names of the images of a page, with the cluster each one is in.
fn clustered(fixture: &Fixture, sort: Sort, distance: Option<i64>) -> Vec<(String, Option<i64>)> {
    list_in(&fixture.job, &fixture.dirs(), sort, 0, 100, distance, None)
        .unwrap()
        .into_iter()
        .map(|view| {
            let name = Path::new(&view.record.data.path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned();
            (name, view.record.cluster_id)
        })
        .collect()
}

/// The ids of the images with these file names, in the order given.
fn ids_named(fixture: &Fixture, names: &[&str]) -> Vec<i64> {
    let views = list_in(
        &fixture.job,
        &fixture.dirs(),
        Sort::Path,
        0,
        100,
        None,
        None,
    )
    .unwrap();
    names
        .iter()
        .map(|name| {
            views
                .iter()
                .find(|view| {
                    Path::new(&view.record.data.path)
                        .file_name()
                        .is_some_and(|file| file == *name)
                })
                .unwrap()
                .record
                .id
        })
        .collect()
}

#[test]
fn the_cluster_commands_make_dissolve_and_rename_and_every_sort_sees_them() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(
        &fixture,
        &["img002.jpg", "zz-copy-of-img001.jpg", "img000.jpg"],
    );
    let cluster = cluster_create_in(&fixture.job, &dirs, &ids).unwrap();
    assert_eq!((cluster.name.clone(), cluster.size), (None, 3));

    // The cluster sort: its images by path, then the others by path.
    let names: Vec<String> = clustered(&fixture, Sort::Cluster, None)
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    assert_eq!(
        names,
        [
            "img000.jpg",
            "img002.jpg",
            "zz-copy-of-img001.jpg",
            "aa-broken.jpg",
            "copy-of-img000.jpg",
            "img001.jpg",
        ]
    );
    // Every sort serves the cluster of an image; the similarity pages see a change at once (their
    // order is cached, the records are not).
    for (sort, distance) in [
        (Sort::Path, None),
        (Sort::DateTaken, None),
        (Sort::Cluster, None),
        (Sort::Similarity, None),
        (Sort::Similarity, Some(0)),
    ] {
        let members = clustered(&fixture, sort, distance)
            .into_iter()
            .filter(|(_, id)| *id == Some(cluster.id))
            .count();
        assert_eq!(members, 3, "{sort:?} {distance:?}");
    }
    // List, position and ids agree.
    let listed = listed_ids(&fixture, Sort::Cluster, 0, 100, None);
    let ranged = ids_in(&fixture.job, &dirs, Sort::Cluster, 0, 100, None, None).unwrap();
    assert_eq!(
        ranged.iter().map(|image| image.id).collect::<Vec<_>>(),
        listed
    );
    for (index, id) in listed.iter().enumerate() {
        assert_eq!(
            position_in(&fixture.job, &dirs, *id, Sort::Cluster, None, None).unwrap(),
            Some(index as u64)
        );
    }
    let members = cluster_members_in(&fixture.job, &dirs, cluster.id).unwrap();
    assert_eq!(members.cluster.id, cluster.id);
    assert_eq!(members.cluster.size, 3);
    assert_eq!(
        members
            .images
            .iter()
            .map(|image| image.id)
            .collect::<Vec<_>>(),
        listed[..3]
    );

    let renamed = cluster_rename_in(&fixture.job, &dirs, cluster.id, Some(" Trip ")).unwrap();
    assert_eq!(renamed.name.as_deref(), Some("Trip"));
    let view = &list_in(&fixture.job, &dirs, Sort::Cluster, 0, 1, None, None).unwrap()[0];
    assert_eq!(view.record.cluster_name.as_deref(), Some("Trip"));
    let json = serde_json::to_value(view).unwrap();
    assert_eq!(json["clusterId"], cluster.id);
    assert_eq!(json["clusterName"], "Trip");
    let too_long = "x".repeat(81);
    assert_eq!(
        error_code(cluster_rename_in(
            &fixture.job,
            &dirs,
            cluster.id,
            Some(&too_long)
        )),
        "invalid_argument"
    );

    cluster_dissolve_in(&fixture.job, &dirs, cluster.id).unwrap();
    assert!(
        clustered(&fixture, Sort::Similarity, None)
            .iter()
            .all(|(_, id)| id.is_none())
    );
    assert_eq!(
        listed_ids(&fixture, Sort::Cluster, 0, 100, None),
        listed_ids(&fixture, Sort::Path, 0, 100, None)
    );
    assert_eq!(
        error_code(cluster_members_in(&fixture.job, &dirs, cluster.id)),
        "cluster_not_found"
    );
    assert_eq!(
        error_code(cluster_dissolve_in(&fixture.job, &dirs, cluster.id)),
        "cluster_not_found"
    );
}

#[test]
fn the_clusters_are_kept_by_a_new_scan_and_wiped_by_a_reset() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(&fixture, &["img000.jpg", "img001.jpg"]);
    let cluster = cluster_create_in(&fixture.job, &dirs, &ids).unwrap();
    let before = clustered(&fixture, Sort::Cluster, None);

    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(clustered(&fixture, Sort::Cluster, None), before);

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    assert!(!fixture.session_dir().exists());
    assert_eq!(
        error_code(cluster_members_in(&fixture.job, &dirs, cluster.id)),
        "cluster_not_found"
    );
    assert_eq!(
        error_code(cluster_create_in(&fixture.job, &dirs, &ids)),
        "image_not_found"
    );
    assert_eq!(
        error_code(cluster_rename_in(&fixture.job, &dirs, cluster.id, None)),
        "cluster_not_found"
    );
    assert_eq!(
        error_code(cluster_dissolve_in(&fixture.job, &dirs, cluster.id)),
        "cluster_not_found"
    );
    assert!(!fixture.session_dir().exists(), "nothing was recreated");

    // A new session starts clean: no cluster, and the numbering starts again.
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert!(
        clustered(&fixture, Sort::Cluster, None)
            .iter()
            .all(|(_, id)| id.is_none())
    );
    let ids = ids_named(&fixture, &["img000.jpg"]);
    assert_eq!(cluster_create_in(&fixture.job, &dirs, &ids).unwrap().id, 1);
}

#[test]
fn the_cluster_commands_wait_for_a_reset_in_progress() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(&fixture, &["img000.jpg"]);
    let other = ids_named(&fixture, &["img001.jpg"]);
    let cluster = cluster_create_in(&fixture.job, &dirs, &ids).unwrap();
    let guard = fixture.job.begin_reset(Duration::from_secs(5)).unwrap();
    thread::scope(|scope| {
        let create = scope.spawn(|| cluster_create_in(&fixture.job, &dirs, &other));
        let rename = scope.spawn(|| cluster_rename_in(&fixture.job, &dirs, cluster.id, None));
        let members = scope.spawn(|| cluster_members_in(&fixture.job, &dirs, cluster.id));
        thread::sleep(Duration::from_millis(150));
        assert!(!create.is_finished(), "the gate is closed");
        assert!(!rename.is_finished());
        assert!(!members.is_finished());
        drop(guard);
        // Nothing was deleted in this reset: they all go through.
        create.join().unwrap().unwrap();
        rename.join().unwrap().unwrap();
        members.join().unwrap().unwrap();
    });
}

#[test]
fn a_reset_does_not_deadlock_with_cluster_commands_and_they_recreate_nothing() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(&fixture, &["img000.jpg", "img001.jpg", "img002.jpg"]);
    let stop = AtomicBool::new(false);
    thread::scope(|scope| {
        let workers: Vec<_> = (0..3)
            .map(|worker| {
                let (job, dirs, ids, stop) = (&fixture.job, &dirs, &ids, &stop);
                scope.spawn(move || {
                    let mut calls = 0u32;
                    while !stop.load(Ordering::SeqCst) {
                        match cluster_create_in(job, dirs, &ids[worker..]) {
                            Ok(cluster) => {
                                let _ = cluster_rename_in(job, dirs, cluster.id, Some("n"));
                                let _ = cluster_members_in(job, dirs, cluster.id);
                                if worker == 0 {
                                    let _ = cluster_dissolve_in(job, dirs, cluster.id);
                                }
                            }
                            Err(error) => assert!(
                                ["image_not_found", "cluster_not_found"].contains(&error.code()),
                                "{error}"
                            ),
                        }
                        calls += 1;
                    }
                    calls
                })
            })
            .collect();
        thread::sleep(Duration::from_millis(100));
        // The reset waits for the writers that hold the gate, and gets it.
        let reset =
            scope.spawn(|| reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !reset.is_finished() {
            assert!(Instant::now() < deadline, "the reset deadlocked");
            thread::sleep(Duration::from_millis(10));
        }
        reset.join().unwrap().unwrap();
        thread::sleep(Duration::from_millis(100));
        stop.store(true, Ordering::SeqCst);
        for worker in workers {
            assert!(worker.join().unwrap() > 0);
        }
    });
    assert!(
        !fixture.session_dir().exists(),
        "a command recreated the session"
    );
}

// --- Removing images ------------------------------------------------------------------------

/// The file names of a page of any sort.
fn names_of(fixture: &Fixture, sort: Sort, distance: Option<i64>) -> Vec<String> {
    clustered(fixture, sort, distance)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}

fn similar_ids(job: &LibraryJob, dirs: &Dirs) -> Vec<i64> {
    list_in(job, dirs, Sort::Similarity, 0, 100, None, None)
        .unwrap()
        .iter()
        .map(|view| view.record.id)
        .collect()
}

#[test]
fn a_removed_image_is_in_no_sort_and_the_similarity_orders_follow_at_once() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    // Fill the cache of two distances before the removal: they must not serve the removed images.
    assert_eq!(similar_names(&fixture, 0, 100, None), SIMILAR_ORDER);
    assert_eq!(similar_names(&fixture, 0, 100, Some(0)), SIMILAR_ORDER);
    let generation = fixture.job.similarity().generation();

    let gone = ids_named(&fixture, &["img000.jpg", "aa-broken.jpg"]);
    let removed = remove_in(&fixture.job, &dirs, &gone).unwrap();
    assert_eq!(removed.removed, 2);
    assert!(fixture.job.similarity().generation() > generation);

    // The pair first, then the pictures that have no copy left.
    let expected = [
        "img001.jpg",
        "zz-copy-of-img001.jpg",
        "copy-of-img000.jpg",
        "img002.jpg",
    ];
    assert_eq!(similar_names(&fixture, 0, 100, None), expected);
    assert_eq!(similar_names(&fixture, 0, 100, Some(0)), expected);
    // Pages cut the order anywhere without a hole: the removed images are not in the order.
    let mut paged = similar_names(&fixture, 0, 3, None);
    paged.extend(similar_names(&fixture, 3, 3, None));
    assert_eq!(paged, expected);
    for sort in [Sort::Path, Sort::DateTaken, Sort::Cluster] {
        let names = names_of(&fixture, sort, None);
        assert_eq!(names.len(), 4, "{sort:?}");
        assert!(!names.contains(&"img000.jpg".to_string()), "{sort:?}");
        assert!(!names.contains(&"aa-broken.jpg".to_string()), "{sort:?}");
    }

    // Stats, get, position, ids and the duplicate groups agree.
    let stats = stats_in(&fixture.job, &dirs, None).unwrap();
    assert_eq!((stats.total, stats.failed), (4, 0));
    for id in &gone {
        assert!(get_in(&fixture.job, &dirs, *id).unwrap().is_none());
        for (sort, distance) in [
            (Sort::Path, None),
            (Sort::DateTaken, None),
            (Sort::Cluster, None),
            (Sort::Similarity, None),
            (Sort::Similarity, Some(0)),
        ] {
            assert_eq!(
                position_in(&fixture.job, &dirs, *id, sort, distance, None).unwrap(),
                None,
                "{sort:?}"
            );
        }
        assert_eq!(
            error_code(preview_in(&fixture.job, &dirs, *id)),
            "image_not_found"
        );
    }
    for (sort, distance) in [
        (Sort::Path, None),
        (Sort::Cluster, None),
        (Sort::Similarity, None),
    ] {
        let listed = listed_ids(&fixture, sort, 0, 100, distance);
        assert_eq!(listed.len(), 4);
        let ranged = ids_in(&fixture.job, &dirs, sort, 0, 100, distance, None).unwrap();
        assert_eq!(
            ranged.iter().map(|image| image.id).collect::<Vec<_>>(),
            listed,
            "{sort:?}"
        );
        for (index, id) in listed.iter().enumerate() {
            assert_eq!(
                position_in(&fixture.job, &dirs, *id, sort, distance, None).unwrap(),
                Some(index as u64),
                "{sort:?}"
            );
        }
    }
    let groups = duplicates_in(&fixture.job, &dirs, None).unwrap();
    assert!(groups.iter().flatten().all(|id| !gone.contains(id)));

    // The undo brings them back everywhere, in the order they had.
    let restored = restore_in(&fixture.job, &dirs, removed.removal_id).unwrap();
    assert_eq!(restored.restored, 2);
    assert_eq!(similar_names(&fixture, 0, 100, None), SIMILAR_ORDER);
    assert_eq!(similar_names(&fixture, 0, 100, Some(0)), SIMILAR_ORDER);
    assert_eq!(names_of(&fixture, Sort::Path, None).len(), 6);
    assert_eq!(stats_in(&fixture.job, &dirs, None).unwrap().total, 6);
    assert!(get_in(&fixture.job, &dirs, gone[0]).unwrap().is_some());
    // A second undo of the same removal changes nothing.
    assert_eq!(
        restore_in(&fixture.job, &dirs, removed.removal_id)
            .unwrap()
            .restored,
        0
    );
}

#[test]
fn the_removal_commands_check_their_arguments_and_a_refused_call_invalidates_nothing() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let generation = fixture.job.similarity().generation();
    assert_eq!(
        error_code(remove_in(&fixture.job, &dirs, &[])),
        "invalid_argument"
    );
    assert_eq!(
        error_code(remove_in(&fixture.job, &dirs, &[9999])),
        "image_not_found"
    );
    assert_eq!(
        error_code(restore_in(&fixture.job, &dirs, 0)),
        "invalid_argument"
    );
    assert_eq!(stats_in(&fixture.job, &dirs, None).unwrap().total, 6);
    assert_eq!(fixture.job.similarity().generation(), generation);
}

#[test]
fn a_removal_is_kept_by_a_new_scan_even_one_that_runs_meanwhile_and_wiped_by_a_reset() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let gone = ids_named(&fixture, &["img001.jpg", "zz-copy-of-img001.jpg"]);
    remove_in(&fixture.job, &dirs, &gone).unwrap();
    let before = names_of(&fixture, Sort::Path, None);
    assert_eq!(before.len(), 4);

    // A scan of the unchanged files, and one that finds a new one while a removal is made.
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(names_of(&fixture, Sort::Path, None), before);
    write_jpeg(
        &fixture.tmp.path().join("photos").join("new.jpg"),
        &blob_image(64, 48, 11),
    );
    fixture.start().unwrap();
    let more = ids_named(&fixture, &["img002.jpg"]);
    let _ = remove_in(&fixture.job, &dirs, &more);
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    let names = names_of(&fixture, Sort::Path, None);
    assert!(names.contains(&"new.jpg".to_string()));
    for hidden in ["img001.jpg", "zz-copy-of-img001.jpg", "img002.jpg"] {
        assert!(!names.contains(&hidden.to_string()), "{hidden}");
    }
    assert_eq!(
        similar_ids(&fixture.job, &dirs).len(),
        names.len(),
        "the similarity order follows the end of the scan too"
    );

    // A reset forgets the removals with the session: a new one starts clean.
    let last = remove_in(&fixture.job, &dirs, &ids_named(&fixture, &["img000.jpg"])).unwrap();
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(5)).unwrap();
    assert!(!fixture.session_dir().exists());
    assert_eq!(
        error_code(remove_in(&fixture.job, &dirs, &gone)),
        "image_not_found"
    );
    assert_eq!(
        restore_in(&fixture.job, &dirs, last.removal_id)
            .unwrap()
            .restored,
        0
    );
    assert!(!fixture.session_dir().exists(), "nothing was recreated");
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(names_of(&fixture, Sort::Path, None).len(), 7);
    assert_eq!(similar_ids(&fixture.job, &dirs).len(), 7);
}

#[test]
fn removing_takes_the_images_out_of_their_cluster() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(&fixture, &["img000.jpg", "img001.jpg", "img002.jpg"]);
    let cluster = cluster_create_in(&fixture.job, &dirs, &ids).unwrap();
    let removed = remove_in(&fixture.job, &dirs, &ids[..1]).unwrap();
    let members = cluster_members_in(&fixture.job, &dirs, cluster.id).unwrap();
    assert_eq!(members.cluster.size, 2);
    assert_eq!(members.images.len(), 2);
    assert_eq!(
        clustered(&fixture, Sort::Cluster, None)[0].1,
        Some(cluster.id)
    );
    let in_cluster = clustered(&fixture, Sort::Path, None)
        .into_iter()
        .filter(|(_, id)| *id == Some(cluster.id))
        .count();
    assert_eq!(in_cluster, 2);

    restore_in(&fixture.job, &dirs, removed.removal_id).unwrap();
    assert_eq!(
        cluster_members_in(&fixture.job, &dirs, cluster.id)
            .unwrap()
            .images
            .len(),
        3
    );
}

#[test]
fn the_removal_commands_wait_for_a_reset_in_progress() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(&fixture, &["img000.jpg"]);
    let removed = remove_in(&fixture.job, &dirs, &ids).unwrap();
    let other = ids_named(&fixture, &["img001.jpg"]);
    let guard = fixture.job.begin_reset(Duration::from_secs(5)).unwrap();
    thread::scope(|scope| {
        let remove = scope.spawn(|| remove_in(&fixture.job, &dirs, &other));
        let restore = scope.spawn(|| restore_in(&fixture.job, &dirs, removed.removal_id));
        thread::sleep(Duration::from_millis(150));
        assert!(!remove.is_finished(), "the gate is closed");
        assert!(!restore.is_finished());
        drop(guard);
        // Nothing was deleted in this reset: they both go through (the undo restores the image
        // only if it ran before the other removal made its own final).
        remove.join().unwrap().unwrap();
        assert!(restore.join().unwrap().unwrap().restored <= 1);
    });
}

#[test]
fn a_reset_does_not_deadlock_with_removal_commands_and_they_recreate_nothing() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(
        &fixture,
        &["img000.jpg", "img001.jpg", "img002.jpg", "aa-broken.jpg"],
    );
    let stop = AtomicBool::new(false);
    thread::scope(|scope| {
        let workers: Vec<_> = (0..3)
            .map(|worker| {
                let (job, dirs, ids, stop) = (&fixture.job, &dirs, &ids, &stop);
                scope.spawn(move || {
                    let mut calls = 0u32;
                    while !stop.load(Ordering::SeqCst) {
                        match remove_in(job, dirs, &ids[worker..]) {
                            Ok(removed) => {
                                let _ = restore_in(job, dirs, removed.removal_id);
                            }
                            Err(error) => assert_eq!(error.code(), "image_not_found", "{error}"),
                        }
                        let _ = similar_ids(job, dirs);
                        calls += 1;
                    }
                    calls
                })
            })
            .collect();
        thread::sleep(Duration::from_millis(100));
        // The reset waits for the writers that hold the gate, and gets it.
        let reset =
            scope.spawn(|| reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !reset.is_finished() {
            assert!(Instant::now() < deadline, "the reset deadlocked");
            thread::sleep(Duration::from_millis(10));
        }
        reset.join().unwrap().unwrap();
        thread::sleep(Duration::from_millis(100));
        stop.store(true, Ordering::SeqCst);
        for worker in workers {
            assert!(worker.join().unwrap() > 0);
        }
    });
    assert!(
        !fixture.session_dir().exists(),
        "a command recreated the session"
    );
}

// --- Moving files to the Recycle Bin --------------------------------------------------------

/// A fake Recycle Bin that takes the file away (as a move does) and, when told, holds its first
/// call until released: a slow disk, a network share, an antivirus.
struct SlowTrash {
    reached: Mutex<Option<mpsc::Sender<()>>>,
    release: Mutex<Option<mpsc::Receiver<()>>>,
    moved: Mutex<Vec<PathBuf>>,
}

impl SlowTrash {
    /// A trash that blocks on its first call; `reached` says it is there, `release` lets it go.
    fn holding() -> (Self, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (reached_tx, reached) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let trash = Self {
            reached: Mutex::new(Some(reached_tx)),
            release: Mutex::new(Some(release_rx)),
            moved: Mutex::new(Vec::new()),
        };
        (trash, reached, release)
    }

    fn instant() -> Self {
        Self {
            reached: Mutex::new(None),
            release: Mutex::new(None),
            moved: Mutex::new(Vec::new()),
        }
    }

    fn moved(&self) -> Vec<PathBuf> {
        self.moved.lock().unwrap().clone()
    }
}

impl Trash for SlowTrash {
    fn move_to_trash(&self, path: &Path) -> Result<(), crate::library::recycle_bin::TrashError> {
        if let Some(reached) = self.reached.lock().unwrap().take() {
            let _ = reached.send(());
            if let Some(release) = self.release.lock().unwrap().take() {
                let _ = release.recv();
            }
        }
        self.moved.lock().unwrap().push(path.to_path_buf());
        fs::remove_file(path)
            .map_err(|error| crate::library::recycle_bin::TrashError::Failed(error.to_string()))
    }
}

fn inputs_of(fixture: &Fixture) -> Vec<PathBuf> {
    fixture.config().input_folders
}

#[test]
fn deleting_moves_the_files_and_every_sort_and_the_similarity_cache_follow() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let inputs = inputs_of(&fixture);
    assert_eq!(similar_names(&fixture, 0, 100, None), SIMILAR_ORDER);
    assert_eq!(similar_names(&fixture, 0, 100, Some(0)), SIMILAR_ORDER);
    let generation = fixture.job.similarity().generation();
    let epoch = fixture.job.similarity().epoch();
    let gone = ids_named(&fixture, &["img000.jpg", "aa-broken.jpg"]);
    // A cluster of one deleted image and one that stays; a preview exists.
    let pair = ids_named(&fixture, &["img000.jpg", "img001.jpg"]);
    cluster_create_in(&fixture.job, &dirs, &pair).unwrap();
    let preview = preview_in(&fixture.job, &dirs, gone[0]).unwrap();

    let trash = SlowTrash::instant();
    let answer = delete_in(&fixture.job, &dirs, &inputs, &gone, &trash).unwrap();

    assert_eq!(answer.deleted, gone);
    assert!(answer.failed.is_empty());
    assert_eq!(trash.moved().len(), 2);
    assert!(
        !fixture
            .tmp
            .path()
            .join("photos")
            .join("img000.jpg")
            .exists()
    );
    assert!(!Path::new(&preview).exists());
    assert!(fixture.job.similarity().generation() > generation);
    assert_eq!(fixture.job.similarity().epoch(), epoch);

    // The cached orders do not serve the deleted ids; every other read agrees.
    let expected = [
        "img001.jpg",
        "zz-copy-of-img001.jpg",
        "copy-of-img000.jpg",
        "img002.jpg",
    ];
    assert_eq!(similar_names(&fixture, 0, 100, None), expected);
    assert_eq!(similar_names(&fixture, 0, 100, Some(0)), expected);
    for sort in [Sort::Path, Sort::DateTaken, Sort::Cluster] {
        assert_eq!(names_of(&fixture, sort, None).len(), 4, "{sort:?}");
    }
    assert_eq!(stats_in(&fixture.job, &dirs, None).unwrap().total, 4);
    for id in &gone {
        assert!(get_in(&fixture.job, &dirs, *id).unwrap().is_none());
        assert_eq!(
            error_code(preview_in(&fixture.job, &dirs, *id)),
            "image_not_found"
        );
    }
    // The cluster lives on with the image that stayed.
    let record = get_in(&fixture.job, &dirs, pair[1])
        .unwrap()
        .unwrap()
        .record;
    let members = cluster_members_in(&fixture.job, &dirs, record.cluster_id.unwrap()).unwrap();
    assert_eq!(members.images.len(), 1);
}

#[test]
fn an_undo_of_a_removal_does_not_bring_a_deleted_image_back() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let inputs = inputs_of(&fixture);
    let removed_ids = ids_named(&fixture, &["img000.jpg", "img001.jpg"]);
    let ids = ids_named(&fixture, &["img001.jpg", "img002.jpg"]);
    let removed = remove_in(&fixture.job, &dirs, &removed_ids).unwrap();
    // A removed image can not be deleted (the user does not see it), a visible one can.
    let trash = SlowTrash::instant();
    let answer = delete_in(&fixture.job, &dirs, &inputs, &ids, &trash).unwrap();
    assert_eq!(answer.deleted, [ids[1]]);
    assert_eq!(answer.failed.len(), 1);
    assert_eq!(answer.failed[0].code, "image_not_found");
    assert_eq!(trash.moved().len(), 1);

    let restored = restore_in(&fixture.job, &dirs, removed.removal_id).unwrap();
    assert_eq!(restored.restored, 2);
    assert!(
        !names_of(&fixture, Sort::Path, None).contains(&"img002.jpg".to_string()),
        "the deleted image stayed deleted"
    );
    assert_eq!(names_of(&fixture, Sort::Path, None).len(), 5);
}

#[test]
fn deleting_checks_its_arguments_and_a_call_that_moved_nothing_bumps_nothing() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let inputs = inputs_of(&fixture);
    let trash = SlowTrash::instant();
    let generation = fixture.job.similarity().generation();
    assert_eq!(
        error_code(delete_in(&fixture.job, &dirs, &inputs, &[], &trash)),
        "invalid_argument"
    );
    // Unknown ids are a per-image answer.
    let answer = delete_in(&fixture.job, &dirs, &inputs, &[9999], &trash).unwrap();
    assert_eq!(answer.failed[0].code, "image_not_found");
    assert_eq!(fixture.job.similarity().generation(), generation);
    assert!(trash.moved().is_empty());
}

#[test]
fn a_reset_does_not_wait_for_a_file_that_is_slow_to_move() {
    let (fixture, ids) = scanned(3);
    let (trash, reached, release) = SlowTrash::holding();
    let trash = Arc::new(trash);
    let (job, dirs, inputs) = (fixture.job.clone(), fixture.dirs(), inputs_of(&fixture));
    let call = thread::spawn({
        let trash = trash.clone();
        let ids = ids.clone();
        move || delete_in(&job, &dirs, &inputs, &ids, &*trash)
    });
    reached.recv_timeout(Duration::from_secs(30)).unwrap();

    // The queries and the reset do not wait for the move that is stuck.
    let queries = within_five_seconds({
        let (job, dirs) = (fixture.job.clone(), fixture.dirs());
        move || {
            (
                stats_in(&job, &dirs, None).map(|counts| counts.total),
                list_in(&job, &dirs, Sort::Path, 0, 10, None, None).map(|views| views.len()),
            )
        }
    });
    let reset = within_five_seconds({
        let (session, job) = (fixture.session.clone(), fixture.job.clone());
        move || reset_session(&session, &job, Duration::from_secs(10))
    });
    // Let it go in any case, so that a failure does not leave a thread stuck.
    release.send(()).unwrap();

    let queries = queries.expect("a query waited for the file that was moving");
    assert_eq!(queries.0, Ok(3));
    assert_eq!(queries.1, Ok(3));
    assert_eq!(
        reset.expect("the reset waited for the file that was moving"),
        Ok(())
    );
    // The call ends as cancelled: no file is started after the reset, nothing is recreated.
    assert_eq!(error_code(call.join().unwrap()), "delete_cancelled");
    assert_eq!(trash.moved().len(), 1);
    assert!(!fixture.session_dir().exists(), "nothing was recreated");
}

#[test]
fn a_call_that_ends_after_a_reset_and_a_new_session_leaves_the_new_one_alone() {
    let (fixture, ids) = scanned(2);
    let (trash, reached, release) = SlowTrash::holding();
    let trash = Arc::new(trash);
    let (job, dirs, inputs) = (fixture.job.clone(), fixture.dirs(), inputs_of(&fixture));
    let call = thread::spawn({
        let trash = trash.clone();
        let first = ids[..1].to_vec();
        move || delete_in(&job, &dirs, &inputs, &first, &*trash)
    });
    reached.recv_timeout(Duration::from_secs(30)).unwrap();

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)).unwrap();
    // A new session over the folder is already scanned when the old call ends.
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    let dirs = fixture.dirs();
    let listed = |fixture: &Fixture, dirs: &Dirs| -> Vec<i64> {
        list_in(&fixture.job, dirs, Sort::Path, 0, 100, None, None)
            .unwrap()
            .iter()
            .map(|view| view.record.id)
            .collect()
    };
    let before = listed(&fixture, &dirs);
    let files_before = fs::read_dir(&dirs.thumbnails).unwrap().count();
    release.send(()).unwrap();

    assert_eq!(error_code(call.join().unwrap()), "delete_cancelled");
    // The file the old call moved is in the (fake) bin, and the new index and its files stand.
    assert_eq!(trash.moved().len(), 1);
    let after = listed(&fixture, &dirs);
    assert_eq!(after, before);
    assert_eq!(
        fs::read_dir(&dirs.thumbnails).unwrap().count(),
        files_before
    );
    assert!(!dirs.previews.exists());
}

#[test]
fn deleting_next_to_a_scan_and_after_a_reset_creates_nothing() {
    let (fixture, ids) = scanned(6);
    let trash = SlowTrash::instant();
    let inputs = inputs_of(&fixture);
    // A scan runs while the call works (an unchanged library: it only reads).
    fixture.start().unwrap();
    let answer = delete_in(&fixture.job, &fixture.dirs(), &inputs, &ids[..3], &trash).unwrap();
    assert_eq!(answer.deleted.len() + answer.failed.len(), 3);
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)).unwrap();
    assert!(!fixture.session_dir().exists());
    // After a reset the same call finds no image and creates nothing.
    let answer = delete_in(&fixture.job, &fixture.dirs(), &inputs, &ids[3..], &trash).unwrap();
    assert!(answer.deleted.is_empty());
    assert!(!fixture.session_dir().exists());
}

// --- Identical images -----------------------------------------------------------------------

/// Five photos: `img000.jpg` with two byte-identical copies (`copy-a.jpg`, `copy-b.jpg`), `img001.jpg`
/// with a copy that has the same size and one byte different (`tweak-of-img001.jpg`), and `img002.jpg`
/// alone; scanned.
fn copies_fixture() -> Fixture {
    let fixture = Fixture::new(3);
    let photos = fixture.tmp.path().join("photos");
    fs::copy(photos.join("img000.jpg"), photos.join("copy-a.jpg")).unwrap();
    fs::copy(photos.join("img000.jpg"), photos.join("copy-b.jpg")).unwrap();
    let mut bytes = fs::read(photos.join("img001.jpg")).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0x01;
    fs::write(photos.join("tweak-of-img001.jpg"), bytes).unwrap();
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    fixture
}

/// The file names of the copies of the image with this file name, as `library_identical` gives
/// them (in its order).
fn copies_of(fixture: &Fixture, name: &str) -> Vec<String> {
    let id = ids_named(fixture, &[name])[0];
    identical_in(&fixture.job, &fixture.dirs(), id)
        .unwrap()
        .into_iter()
        .map(|copy| {
            Path::new(&copy.path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect()
}

#[test]
fn identical_copies_flag_each_other_and_a_modified_copy_or_a_different_image_is_not_one() {
    let fixture = copies_fixture();
    assert_eq!(
        copies_of(&fixture, "img000.jpg"),
        ["copy-a.jpg", "copy-b.jpg"]
    );
    assert_eq!(
        copies_of(&fixture, "copy-a.jpg"),
        ["copy-b.jpg", "img000.jpg"]
    );
    assert_eq!(
        copies_of(&fixture, "copy-b.jpg"),
        ["copy-a.jpg", "img000.jpg"]
    );
    // Same size, one byte apart: not the same file.
    assert!(copies_of(&fixture, "img001.jpg").is_empty());
    assert!(copies_of(&fixture, "tweak-of-img001.jpg").is_empty());
    assert!(copies_of(&fixture, "img002.jpg").is_empty());
}

#[test]
fn the_answer_is_a_list_of_id_and_path() {
    let fixture = copies_fixture();
    let dirs = fixture.dirs();
    let ids = ids_named(&fixture, &["img000.jpg", "copy-a.jpg", "copy-b.jpg"]);
    let json = serde_json::to_value(identical_in(&fixture.job, &dirs, ids[0]).unwrap()).unwrap();
    let path = |name: &str| {
        fixture
            .tmp
            .path()
            .join("photos")
            .join(name)
            .to_string_lossy()
            .into_owned()
    };
    assert_eq!(
        json,
        serde_json::json!([
            { "id": ids[1], "path": path("copy-a.jpg") },
            { "id": ids[2], "path": path("copy-b.jpg") },
        ])
    );
}

#[test]
fn an_unknown_image_and_a_session_without_an_index_have_no_copies() {
    let fixture = copies_fixture();
    assert!(
        identical_in(&fixture.job, &fixture.dirs(), 9999)
            .unwrap()
            .is_empty()
    );
    let empty = Fixture::new(2);
    empty.create();
    assert!(
        identical_in(&empty.job, &empty.dirs(), 1)
            .unwrap()
            .is_empty()
    );
    // Reading never creates the index.
    assert!(!empty.dirs().cache.join("index.db").exists());
}

#[test]
fn a_removed_copy_is_not_counted_and_is_counted_again_after_the_undo() {
    let fixture = copies_fixture();
    let dirs = fixture.dirs();
    let gone = ids_named(&fixture, &["copy-a.jpg"]);
    let removed = remove_in(&fixture.job, &dirs, &gone).unwrap();
    assert_eq!(copies_of(&fixture, "img000.jpg"), ["copy-b.jpg"]);
    assert_eq!(copies_of(&fixture, "copy-b.jpg"), ["img000.jpg"]);
    // The removed image is not in the library: it has no copies to show.
    assert!(
        identical_in(&fixture.job, &dirs, gone[0])
            .unwrap()
            .is_empty()
    );
    // A scan meanwhile keeps working on the hidden row and changes nothing for the reads.
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(copies_of(&fixture, "img000.jpg"), ["copy-b.jpg"]);

    assert_eq!(
        restore_in(&fixture.job, &dirs, removed.removal_id)
            .unwrap()
            .restored,
        1
    );
    assert_eq!(
        copies_of(&fixture, "img000.jpg"),
        ["copy-a.jpg", "copy-b.jpg"]
    );
    assert_eq!(
        copies_of(&fixture, "copy-a.jpg"),
        ["copy-b.jpg", "img000.jpg"]
    );
}

#[test]
fn a_copy_moved_to_the_recycle_bin_is_no_stale_match() {
    let fixture = copies_fixture();
    let dirs = fixture.dirs();
    let inputs = inputs_of(&fixture);
    let moved = ids_named(&fixture, &["copy-b.jpg"]);
    let trash = SlowTrash::instant();
    let answer = delete_in(&fixture.job, &dirs, &inputs, &moved, &trash).unwrap();
    assert_eq!(answer.deleted, moved);
    assert_eq!(copies_of(&fixture, "img000.jpg"), ["copy-a.jpg"]);
    assert_eq!(copies_of(&fixture, "copy-a.jpg"), ["img000.jpg"]);

    // A rescan after the move leaves things as they are (the file is not there any more).
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(copies_of(&fixture, "img000.jpg"), ["copy-a.jpg"]);

    // The last copy goes too: the image is alone.
    let other = ids_named(&fixture, &["copy-a.jpg"]);
    delete_in(&fixture.job, &dirs, &inputs, &other, &trash).unwrap();
    assert!(copies_of(&fixture, "img000.jpg").is_empty());
}

#[test]
fn a_rescan_keeps_the_copies_and_follows_a_file_deleted_or_changed_outside() {
    let fixture = copies_fixture();
    let photos = fixture.tmp.path().join("photos");
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(
        copies_of(&fixture, "img000.jpg"),
        ["copy-a.jpg", "copy-b.jpg"]
    );

    // A file deleted outside the application: its row goes with the next scan.
    fs::remove_file(photos.join("copy-a.jpg")).unwrap();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert_eq!(copies_of(&fixture, "img000.jpg"), ["copy-b.jpg"]);

    // A copy that is modified (here: another picture, newer) is not a copy any more.
    write_jpeg(&photos.join("copy-b.jpg"), &blob_image(64, 48, 40));
    let later = std::time::SystemTime::now() + Duration::from_secs(60);
    fs::File::options()
        .write(true)
        .open(photos.join("copy-b.jpg"))
        .unwrap()
        .set_modified(later)
        .unwrap();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    assert!(copies_of(&fixture, "img000.jpg").is_empty());
}

// --- Filter -----------------------------------------------------------------------------------

const FILTER_NAMES: [&str; 6] = [
    "100%_done.jpeg",
    "IMG-20240101-WA0001.jpg",
    "IMG-20240215-WA0002.JPG",
    "Holiday-Beach.PNG",
    "zzz.jpg",
    "aa-broken.jpg",
];

/// Six scanned files: three with a date taken (the second at 23:59:59 with an offset), a PNG, a
/// JPEG inside a folder named `holiday` and a file that is not an image (10 bytes, no date).
fn filter_fixture() -> Fixture {
    use crate::library::testutil::{ExifSpec, write_jpeg_with_exif, write_png};
    let fixture = Fixture::new(0);
    let photos = fixture.tmp.path().join("photos");
    let dated = |name: &str, seed: u64, date: &str, offset: Option<&str>| {
        write_jpeg_with_exif(
            &photos.join(name),
            &blob_image(64, 48, seed),
            &ExifSpec {
                date_original: Some(date),
                offset_original: offset,
                ..ExifSpec::default()
            },
        );
    };
    dated("100%_done.jpeg", 1, "2023:07:14 08:00:00", None);
    dated("IMG-20240101-WA0001.jpg", 2, "2024:01:01 10:00:00", None);
    dated(
        "IMG-20240215-WA0002.JPG",
        3,
        "2024:02:15 23:59:59",
        Some("+02:00"),
    );
    write_png(&photos.join("Holiday-Beach.PNG"), &blob_image(64, 48, 4));
    write_jpeg(
        &photos.join("holiday").join("zzz.jpg"),
        &blob_image(64, 48, 5),
    );
    fs::write(photos.join("aa-broken.jpg"), b"not a jpeg").unwrap();
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    fixture
}

fn filter_of(json: serde_json::Value) -> ImageFilter {
    serde_json::from_value(json).unwrap()
}

fn file_name(view: &ImageView) -> String {
    Path::new(&view.record.data.path)
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned()
}

const SORTS: [Sort; 4] = [Sort::Path, Sort::DateTaken, Sort::Similarity, Sort::Cluster];

fn filtered(fixture: &Fixture, sort: Sort, filter: &ImageFilter) -> Vec<ImageView> {
    list_in(
        &fixture.job,
        &fixture.dirs(),
        sort,
        0,
        100,
        None,
        Some(filter),
    )
    .unwrap()
}

#[test]
fn each_criterion_and_their_combinations_work_on_every_sort_and_the_commands_agree() {
    use serde_json::json;
    let fixture = filter_fixture();
    let dirs = fixture.dirs();
    // Two clusters, so that the cluster order is not the path order.
    let whole = |sort| filtered(&fixture, sort, &ImageFilter::default());
    let by_name = |name: &str| {
        whole(Sort::Path)
            .into_iter()
            .find(|view| file_name(view) == name)
            .unwrap()
            .record
            .id
    };
    cluster_create_in(
        &fixture.job,
        &dirs,
        &[by_name("zzz.jpg"), by_name("100%_done.jpeg")],
    )
    .unwrap();
    cluster_create_in(
        &fixture.job,
        &dirs,
        &[by_name("IMG-20240215-WA0002.JPG"), by_name("aa-broken.jpg")],
    )
    .unwrap();

    let cases: Vec<(serde_json::Value, Vec<&str>)> = vec![
        (json!({}), FILTER_NAMES.to_vec()),
        (
            json!({ "dateTaken": "present" }),
            vec![
                "100%_done.jpeg",
                "IMG-20240101-WA0001.jpg",
                "IMG-20240215-WA0002.JPG",
            ],
        ),
        (
            json!({ "dateTaken": "absent" }),
            vec!["Holiday-Beach.PNG", "zzz.jpg", "aa-broken.jpg"],
        ),
        (
            json!({ "takenFrom": "2024-01-01", "takenTo": "2024-02-15" }),
            vec!["IMG-20240101-WA0001.jpg", "IMG-20240215-WA0002.JPG"],
        ),
        (json!({ "takenTo": "2023-12-31" }), vec!["100%_done.jpeg"]),
        (json!({ "takenFrom": "2024-02-16" }), vec![]),
        (json!({ "maxSize": 10 }), vec!["aa-broken.jpg"]),
        (json!({ "minSize": 11, "maxSize": 100_000_000 }), {
            let mut names = FILTER_NAMES.to_vec();
            names.retain(|name| *name != "aa-broken.jpg");
            names
        }),
        (json!({ "name": "holiday*" }), vec!["Holiday-Beach.PNG"]),
        (
            json!({ "name": "img*wa*JPG" }),
            vec!["IMG-20240101-WA0001.jpg", "IMG-20240215-WA0002.JPG"],
        ),
        (json!({ "name": "100%_done.jpeg" }), vec!["100%_done.jpeg"]),
        (json!({ "name": "100_done.jpeg" }), vec![]),
        (json!({ "name": "?zz.jpg" }), vec!["zzz.jpg"]),
        (json!({ "name": "zzz" }), vec![]),
        (json!({ "extensions": ["png"] }), vec!["Holiday-Beach.PNG"]),
        (
            json!({ "extensions": ["JPEG", "png"] }),
            vec!["100%_done.jpeg", "Holiday-Beach.PNG"],
        ),
        (
            json!({ "extensions": ["jpg"], "dateTaken": "present" }),
            vec!["IMG-20240101-WA0001.jpg", "IMG-20240215-WA0002.JPG"],
        ),
        (
            json!({ "name": "*", "minSize": 11, "dateTaken": "absent" }),
            vec!["Holiday-Beach.PNG", "zzz.jpg"],
        ),
        (
            json!({
                "dateTaken": "present", "takenFrom": "2024-01-01", "takenTo": "2024-12-31",
                "minSize": 11, "name": "img*", "extensions": ["jpg"]
            }),
            vec!["IMG-20240101-WA0001.jpg", "IMG-20240215-WA0002.JPG"],
        ),
    ];
    for sort in SORTS {
        let everything: Vec<String> = whole(sort).iter().map(file_name).collect();
        assert_eq!(everything.len(), 6, "{sort:?}");
        for (json, expected) in &cases {
            let filter = filter_of(json.clone());
            let page = filtered(&fixture, sort, &filter);
            let names: Vec<String> = page.iter().map(file_name).collect();
            // The images that pass, in the order of the whole library.
            let in_order: Vec<String> = everything
                .iter()
                .filter(|name| expected.contains(&name.as_str()))
                .cloned()
                .collect();
            assert_eq!(names, in_order, "{sort:?} {json}");

            // The ids, the positions and the counts are those of the pages.
            let ids: Vec<i64> = page.iter().map(|view| view.record.id).collect();
            let ranged = ids_in(&fixture.job, &dirs, sort, 0, 100, None, Some(&filter)).unwrap();
            assert_eq!(
                ranged.iter().map(|image| image.id).collect::<Vec<_>>(),
                ids,
                "{sort:?} {json}"
            );
            let tail = ids_in(&fixture.job, &dirs, sort, 1, 100, None, Some(&filter)).unwrap();
            assert_eq!(
                tail.iter().map(|image| image.id).collect::<Vec<_>>(),
                ids.iter().skip(1).copied().collect::<Vec<_>>()
            );
            for view in whole(sort) {
                let id = view.record.id;
                assert_eq!(
                    position_in(&fixture.job, &dirs, id, sort, None, Some(&filter)).unwrap(),
                    ids.iter()
                        .position(|candidate| *candidate == id)
                        .map(|n| n as u64),
                    "{sort:?} {json}"
                );
            }
            let stats = stats_in(&fixture.job, &dirs, Some(&filter)).unwrap();
            assert_eq!(stats.total, ids.len() as u64, "{sort:?} {json}");
            assert_eq!(stats.library_total, 6);
        }
    }
}

#[test]
fn a_filtered_page_starts_at_an_offset_of_the_filtered_order() {
    let fixture = filter_fixture();
    let filter = filter_of(serde_json::json!({ "extensions": ["jpg", "jpeg"] }));
    for sort in SORTS {
        let all = filtered(&fixture, sort, &filter);
        assert_eq!(all.len(), 5, "{sort:?}");
        for (offset, limit) in [(0, 2), (2, 2), (4, 2), (1, 100), (5, 3)] {
            let page = list_in(
                &fixture.job,
                &fixture.dirs(),
                sort,
                offset,
                limit,
                None,
                Some(&filter),
            )
            .unwrap();
            let expected: Vec<&ImageView> = all
                .iter()
                .skip(offset as usize)
                .take(limit as usize)
                .collect();
            assert_eq!(
                page.iter().collect::<Vec<_>>(),
                expected,
                "{sort:?} {offset}"
            );
        }
    }
}

#[test]
fn the_stats_say_how_many_images_pass_next_to_how_many_there_are() {
    let fixture = filter_fixture();
    let dirs = fixture.dirs();
    let filter = filter_of(serde_json::json!({ "extensions": ["jpg"] }));
    let stats = stats_in(&fixture.job, &dirs, Some(&filter)).unwrap();
    assert_eq!(
        (stats.total, stats.failed, stats.hashed, stats.library_total),
        (4, 1, 3, 6)
    );
    // Without a filter, or with one that keeps everything, `total` is `libraryTotal`.
    for filter in [None, Some(ImageFilter::default())] {
        let stats = stats_in(&fixture.job, &dirs, filter.as_ref()).unwrap();
        assert_eq!(
            (stats.total, stats.failed, stats.hashed, stats.library_total),
            (6, 1, 5, 6)
        );
    }
    // The wire shape the front end reads.
    assert_eq!(
        serde_json::to_value(stats_in(&fixture.job, &dirs, Some(&filter)).unwrap()).unwrap(),
        serde_json::json!({ "total": 4, "failed": 1, "hashed": 3, "libraryTotal": 6 })
    );
    // Without an index: all zero.
    let empty = Fixture::new(1);
    empty.create();
    assert_eq!(
        stats_in(&empty.job, &empty.dirs(), Some(&filter)).unwrap(),
        Stats::default()
    );
}

#[test]
fn invalid_filters_are_invalid_arguments_on_every_command_and_sort() {
    use serde_json::json;
    let fixture = filter_fixture();
    let dirs = fixture.dirs();
    let long_pattern = "x".repeat(256);
    let many: Vec<String> = (0..65).map(|n| format!("e{n}")).collect();
    let bad = [
        json!({ "takenFrom": "2024-13-01" }),
        json!({ "takenFrom": "2024-02-30" }),
        json!({ "takenTo": "yesterday" }),
        json!({ "takenFrom": "2024-02-02", "takenTo": "2024-02-01" }),
        json!({ "minSize": -1 }),
        json!({ "maxSize": -1 }),
        json!({ "minSize": 10, "maxSize": 9 }),
        json!({ "name": long_pattern }),
        json!({ "name": "tab\there" }),
        json!({ "extensions": many }),
        json!({ "extensions": [".jpg"] }),
        json!({ "extensions": [""] }),
        json!({ "extensions": ["tar.gz"] }),
    ];
    for json in bad {
        let filter = filter_of(json.clone());
        assert_eq!(
            error_code(stats_in(&fixture.job, &dirs, Some(&filter))),
            "invalid_argument",
            "{json}"
        );
        for sort in SORTS {
            assert_eq!(
                error_code(list_in(
                    &fixture.job,
                    &dirs,
                    sort,
                    0,
                    10,
                    None,
                    Some(&filter)
                )),
                "invalid_argument",
                "{sort:?} {json}"
            );
            assert_eq!(
                error_code(ids_in(
                    &fixture.job,
                    &dirs,
                    sort,
                    0,
                    10,
                    None,
                    Some(&filter)
                )),
                "invalid_argument",
                "{sort:?} {json}"
            );
            assert_eq!(
                error_code(position_in(
                    &fixture.job,
                    &dirs,
                    1,
                    sort,
                    None,
                    Some(&filter)
                )),
                "invalid_argument",
                "{sort:?} {json}"
            );
        }
    }
    // The limits themselves are fine.
    let edge = filter_of(json!({
        "name": "x".repeat(255),
        "extensions": (0..64).map(|n| format!("e{n}")).collect::<Vec<_>>(),
        "minSize": 0, "maxSize": 0, "takenFrom": "2024-01-01", "takenTo": "2024-01-01"
    }));
    assert!(stats_in(&fixture.job, &dirs, Some(&edge)).is_ok());
    // A value that is not of the type of the wire never reaches the commands: serde refuses it.
    assert!(serde_json::from_value::<ImageFilter>(json!({ "dateTaken": "sometimes" })).is_err());
    assert!(serde_json::from_value::<ImageFilter>(json!({ "minSize": "ten" })).is_err());
}

#[test]
fn the_extensions_of_the_library_follow_removals_and_their_undo() {
    let fixture = filter_fixture();
    let dirs = fixture.dirs();
    let listed = |fixture: &Fixture| -> Vec<(String, u64)> {
        extensions_in(&fixture.job, &fixture.dirs())
            .unwrap()
            .into_iter()
            .map(|entry| (entry.extension, entry.count))
            .collect()
    };
    let expected = |pairs: &[(&str, u64)]| -> Vec<(String, u64)> {
        pairs.iter().map(|(e, n)| (e.to_string(), *n)).collect()
    };
    // `.JPG` and `.jpg` are `jpg`; the file that is not an image is indexed (with an error) too.
    assert_eq!(
        listed(&fixture),
        expected(&[("jpeg", 1), ("jpg", 4), ("png", 1)])
    );
    assert_eq!(
        serde_json::to_value(extensions_in(&fixture.job, &dirs).unwrap()).unwrap(),
        serde_json::json!([
            { "extension": "jpeg", "count": 1 },
            { "extension": "jpg", "count": 4 },
            { "extension": "png", "count": 1 }
        ])
    );
    let png = filtered(
        &fixture,
        Sort::Path,
        &filter_of(serde_json::json!({ "extensions": ["png"] })),
    );
    let removal = remove_in(&fixture.job, &dirs, &[png[0].record.id]).unwrap();
    assert_eq!(listed(&fixture), expected(&[("jpeg", 1), ("jpg", 4)]));
    // The removed image is out of the filtered reads, the library total is smaller.
    let filter = filter_of(serde_json::json!({ "extensions": ["png"] }));
    assert!(filtered(&fixture, Sort::Similarity, &filter).is_empty());
    let stats = stats_in(&fixture.job, &dirs, Some(&filter)).unwrap();
    assert_eq!((stats.total, stats.library_total), (0, 5));
    restore_in(&fixture.job, &dirs, removal.removal_id).unwrap();
    assert_eq!(
        listed(&fixture),
        expected(&[("jpeg", 1), ("jpg", 4), ("png", 1)])
    );
    assert_eq!(filtered(&fixture, Sort::Similarity, &filter).len(), 1);
}

#[test]
fn the_extensions_without_an_index_or_after_a_reset_are_empty() {
    let fixture = Fixture::new(2);
    fixture.create();
    let dirs = fixture.dirs();
    assert!(extensions_in(&fixture.job, &dirs).unwrap().is_empty());
    assert!(!dirs.cache.join("index.db").exists());
    let scanned = filter_fixture();
    assert!(
        !extensions_in(&scanned.job, &scanned.dirs())
            .unwrap()
            .is_empty()
    );
    let dirs = scanned.dirs();
    reset_session(&scanned.session, &scanned.job, Duration::from_secs(5)).unwrap();
    assert!(extensions_in(&scanned.job, &dirs).unwrap().is_empty());
    assert!(!scanned.session_dir().exists());
}

#[test]
fn a_filtered_similarity_page_follows_a_removal_without_a_hole() {
    let fixture = filter_fixture();
    let dirs = fixture.dirs();
    let filter = filter_of(serde_json::json!({ "extensions": ["jpg"] }));
    let before = filtered(&fixture, Sort::Similarity, &filter);
    assert_eq!(before.len(), 4);
    // The first one goes (the order was cached: the removal bumps it, and the filter is the live set).
    remove_in(&fixture.job, &dirs, &[before[0].record.id]).unwrap();
    let after = filtered(&fixture, Sort::Similarity, &filter);
    assert_eq!(
        after.iter().map(file_name).collect::<Vec<_>>(),
        before.iter().skip(1).map(file_name).collect::<Vec<_>>()
    );
    assert_eq!(
        position_in(
            &fixture.job,
            &dirs,
            after[0].record.id,
            Sort::Similarity,
            None,
            Some(&filter)
        )
        .unwrap(),
        Some(0)
    );
    assert_eq!(
        position_in(
            &fixture.job,
            &dirs,
            before[0].record.id,
            Sort::Similarity,
            None,
            Some(&filter)
        )
        .unwrap(),
        None
    );
}

// --- Sending images to the destination folder -----------------------------------------------

/// A copier that holds its first call (before it reads anything, the temporary file being empty)
/// until released: a slow disk, a card, a share.
struct SlowCopier {
    reached: Mutex<Option<mpsc::Sender<()>>>,
    release: Mutex<Option<mpsc::Receiver<()>>>,
}

impl SlowCopier {
    fn holding() -> (Self, mpsc::Receiver<()>, mpsc::Sender<()>) {
        let (reached_tx, reached) = mpsc::channel();
        let (release, release_rx) = mpsc::channel();
        let copier = Self {
            reached: Mutex::new(Some(reached_tx)),
            release: Mutex::new(Some(release_rx)),
        };
        (copier, reached, release)
    }
}

impl transfer::Copier for SlowCopier {
    fn copy(
        &self,
        source: &Path,
        temp: &mut fs::File,
        expected: &transfer::Snapshot,
    ) -> std::io::Result<transfer::Copied> {
        if let Some(reached) = self.reached.lock().unwrap().take() {
            let _ = reached.send(());
            if let Some(release) = self.release.lock().unwrap().take() {
                let _ = release.recv();
            }
        }
        FileCopier.copy(source, temp, expected)
    }
}

fn send_in(
    fixture: &Fixture,
    ids: &[i64],
    operation: Operation,
    trash: &dyn Trash,
    copier: &dyn transfer::Copier,
) -> Result<Transfer, CommandError> {
    let config = transfer_config(&fixture.session)?;
    transfer_in(
        &fixture.job,
        &fixture.dirs(),
        &config,
        Request {
            ids,
            operation,
            conflict_choices: &HashMap::new(),
        },
        Effects { trash, copier },
    )
}

/// The names of the files the transfers wrote in the output folder (`<year>/<name>`).
fn sorted_files(fixture: &Fixture) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(fixture.tmp.path().join("sorted"))
        .map(|years| {
            years
                .flat_map(|year| fs::read_dir(year.unwrap().path()).unwrap())
                .map(|file| file.unwrap().file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[test]
fn the_plan_and_the_transfer_use_the_template_and_output_folder_of_the_session() {
    let (fixture, ids) = scanned(3);
    let config = transfer_config(&fixture.session).unwrap();
    assert_eq!(config.output_folder, fixture.tmp.path().join("sorted"));
    assert_eq!(config.path_template, "{year}/{filename}");
    let plan = transfer_plan_in(
        &fixture.job,
        &fixture.dirs(),
        &config,
        &ids,
        Operation::Copy,
    )
    .unwrap();
    assert!(
        plan.iter()
            .all(|entry| entry.status == transfer::PlanStatus::Ready)
    );
    assert!(
        plan.iter().all(|entry| entry.date_fallback),
        "no EXIF date: the day of the file"
    );
    // (The session made the output folder: it is still empty.)
    assert!(
        fs::read_dir(fixture.tmp.path().join("sorted"))
            .unwrap()
            .next()
            .is_none(),
        "a plan writes nothing"
    );

    let answer = send_in(
        &fixture,
        &ids,
        Operation::Copy,
        &SlowTrash::instant(),
        &FileCopier,
    )
    .unwrap();
    assert_eq!(answer.transferred.len(), 3);
    assert_eq!(
        sorted_files(&fixture),
        ["img000.jpg", "img001.jpg", "img002.jpg"]
    );
    // The wire shape of the answer.
    let json = serde_json::to_value(&answer).unwrap();
    assert_eq!(json["transferred"][0]["id"], ids[0]);
    assert_eq!(json["transferred"][0]["existing"], false);
    assert_eq!(
        json["transferred"][0]["sourceError"],
        serde_json::Value::Null
    );
    assert!(
        json["transferred"][0]["target"]
            .as_str()
            .unwrap()
            .ends_with("img000.jpg")
    );
    assert_eq!(json["skipped"], serde_json::json!([]));
    assert_eq!(json["failed"], serde_json::json!([]));
    // A second plan finds them there.
    let plan = transfer_plan_in(
        &fixture.job,
        &fixture.dirs(),
        &config,
        &ids,
        Operation::Move,
    )
    .unwrap();
    assert!(
        plan.iter()
            .all(|entry| entry.status == transfer::PlanStatus::AlreadyThere)
    );
    // A copy changes nothing in the library.
    assert_eq!(names_of(&fixture, Sort::Path, None).len(), 3);
}

#[test]
fn a_move_removes_the_images_from_every_read_and_the_similarity_cache_follows() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    assert_eq!(similar_names(&fixture, 0, 100, None), SIMILAR_ORDER);
    let generation = fixture.job.similarity().generation();
    let epoch = fixture.job.similarity().epoch();
    let gone = ids_named(&fixture, &["img000.jpg", "img001.jpg"]);
    let trash = SlowTrash::instant();

    let answer = send_in(&fixture, &gone, Operation::Move, &trash, &FileCopier).unwrap();

    assert_eq!(answer.transferred.len(), 2);
    assert!(answer.transferred.iter().all(|t| t.source_error.is_none()));
    assert_eq!(trash.moved().len(), 2);
    assert_eq!(sorted_files(&fixture), ["img000.jpg", "img001.jpg"]);
    assert!(fixture.job.similarity().generation() > generation);
    assert_eq!(fixture.job.similarity().epoch(), epoch);
    for sort in [Sort::Path, Sort::DateTaken, Sort::Cluster] {
        assert_eq!(names_of(&fixture, sort, None).len(), 4, "{sort:?}");
    }
    let after = similar_names(&fixture, 0, 100, None);
    assert!(!after.contains(&"img000.jpg".to_string()));
    assert!(!after.contains(&"img001.jpg".to_string()));
    assert_eq!(stats_in(&fixture.job, &dirs, None).unwrap().total, 4);
    for id in &gone {
        assert!(get_in(&fixture.job, &dirs, *id).unwrap().is_none());
    }
}

#[test]
fn an_undo_of_a_removal_does_not_bring_a_moved_image_back() {
    let fixture = similarity_fixture();
    let dirs = fixture.dirs();
    let removed_ids = ids_named(&fixture, &["img000.jpg", "img001.jpg"]);
    let sent = ids_named(&fixture, &["img001.jpg", "img002.jpg"]);
    let removed = remove_in(&fixture.job, &dirs, &removed_ids).unwrap();
    // A removed image is not sent (the user does not see it), a visible one is.
    let trash = SlowTrash::instant();
    let answer = send_in(&fixture, &sent, Operation::Move, &trash, &FileCopier).unwrap();
    assert_eq!(
        answer.transferred.iter().map(|t| t.id).collect::<Vec<_>>(),
        [sent[1]]
    );
    assert_eq!(answer.failed.len(), 1);
    assert_eq!(answer.failed[0].code, "image_not_found");
    assert_eq!(sorted_files(&fixture), ["img002.jpg"]);

    let restored = restore_in(&fixture.job, &dirs, removed.removal_id).unwrap();
    assert_eq!(restored.restored, 2);
    assert!(!names_of(&fixture, Sort::Path, None).contains(&"img002.jpg".to_string()));
}

#[test]
fn sending_checks_its_arguments_and_needs_a_session() {
    let fixture = Fixture::new(1);
    assert_eq!(error_code(transfer_config(&fixture.session)), "no_session");
    let (fixture, _) = scanned(1);
    let trash = SlowTrash::instant();
    assert_eq!(
        error_code(send_in(&fixture, &[], Operation::Copy, &trash, &FileCopier)),
        "invalid_argument"
    );
    let config = transfer_config(&fixture.session).unwrap();
    assert_eq!(
        error_code(transfer_plan_in(
            &fixture.job,
            &fixture.dirs(),
            &config,
            &[],
            Operation::Move
        )),
        "invalid_argument"
    );
    assert_eq!(
        CommandError::from(TransferError::Cancelled).code(),
        "transfer_cancelled"
    );
    // Unknown ids are a per-image answer, and a call that wrote nothing bumps nothing.
    let generation = fixture.job.similarity().generation();
    let answer = send_in(&fixture, &[9999], Operation::Move, &trash, &FileCopier).unwrap();
    assert_eq!(answer.failed[0].code, "image_not_found");
    assert_eq!(fixture.job.similarity().generation(), generation);
}

#[test]
fn a_reset_and_the_queries_do_not_wait_for_a_stuck_copy() {
    let (fixture, ids) = scanned(3);
    let (copier, reached, release) = SlowCopier::holding();
    let copier = Arc::new(copier);
    let (job, dirs) = (fixture.job.clone(), fixture.dirs());
    let config = transfer_config(&fixture.session).unwrap();
    let call = thread::spawn({
        let copier = copier.clone();
        let ids = ids.clone();
        move || {
            transfer_in(
                &job,
                &dirs,
                &config,
                Request {
                    ids: &ids,
                    operation: Operation::Copy,
                    conflict_choices: &HashMap::new(),
                },
                Effects {
                    trash: &SlowTrash::instant(),
                    copier: &*copier,
                },
            )
        }
    });
    reached.recv_timeout(Duration::from_secs(30)).unwrap();

    // The queries and the reset do not wait for the copy that is stuck.
    let queries = within_five_seconds({
        let (job, dirs) = (fixture.job.clone(), fixture.dirs());
        move || {
            (
                stats_in(&job, &dirs, None).map(|counts| counts.total),
                list_in(&job, &dirs, Sort::Path, 0, 10, None, None).map(|views| views.len()),
            )
        }
    });
    let reset = within_five_seconds({
        let (session, job) = (fixture.session.clone(), fixture.job.clone());
        move || reset_session(&session, &job, Duration::from_secs(10))
    });
    // Let it go in any case, so that a failure does not leave a thread stuck.
    release.send(()).unwrap();

    let queries = queries.expect("a query waited for the file that was being copied");
    assert_eq!(queries.0, Ok(3));
    assert_eq!(queries.1, Ok(3));
    assert_eq!(
        reset.expect("the reset waited for the file that was being copied"),
        Ok(())
    );
    // The file in progress is finished (a copy is never cut in the middle) and reported; no
    // further file is started, and the session folder is not recreated.
    let answer = call.join().unwrap().unwrap();
    assert_eq!(answer.transferred.len(), 1);
    assert_eq!(answer.skipped.len(), 2);
    assert!(
        answer
            .skipped
            .iter()
            .all(|skipped| skipped.reason == "cancelled")
    );
    assert_eq!(sorted_files(&fixture).len(), 1);
    assert!(!fixture.session_dir().exists(), "nothing was recreated");
}

#[test]
fn a_move_that_ends_after_a_reset_and_a_new_session_leaves_the_new_one_alone() {
    let (fixture, ids) = scanned(2);
    let (copier, reached, release) = SlowCopier::holding();
    let copier = Arc::new(copier);
    let trash = Arc::new(SlowTrash::instant());
    let (job, dirs) = (fixture.job.clone(), fixture.dirs());
    let config = transfer_config(&fixture.session).unwrap();
    let call = thread::spawn({
        let (copier, trash) = (copier.clone(), trash.clone());
        let first = ids[..1].to_vec();
        move || {
            transfer_in(
                &job,
                &dirs,
                &config,
                Request {
                    ids: &first,
                    operation: Operation::Move,
                    conflict_choices: &HashMap::new(),
                },
                Effects {
                    trash: &*trash,
                    copier: &*copier,
                },
            )
        }
    });
    reached.recv_timeout(Duration::from_secs(30)).unwrap();

    reset_session(&fixture.session, &fixture.job, Duration::from_secs(10)).unwrap();
    // A new session over the folder is already scanned when the old call ends.
    fixture.create();
    fixture.start().unwrap();
    assert!(matches!(fixture.wait(), ScanStatus::Finished { .. }));
    let dirs = fixture.dirs();
    let listed = |fixture: &Fixture, dirs: &Dirs| -> Vec<i64> {
        list_in(&fixture.job, dirs, Sort::Path, 0, 100, None, None)
            .unwrap()
            .iter()
            .map(|view| view.record.id)
            .collect()
    };
    let before = listed(&fixture, &dirs);
    let files_before = fs::read_dir(&dirs.thumbnails).unwrap().count();
    release.send(()).unwrap();

    // The file was copied and its source moved, which is what the answer says...
    let answer = call.join().unwrap().unwrap();
    assert_eq!(answer.transferred.len(), 1);
    assert_eq!(trash.moved().len(), 1);
    assert_eq!(sorted_files(&fixture).len(), 1);
    // ...and the new index and its files stand (its row for that file goes at the next scan).
    assert_eq!(listed(&fixture, &dirs), before);
    assert_eq!(
        fs::read_dir(&dirs.thumbnails).unwrap().count(),
        files_before
    );
    assert!(!dirs.previews.exists());
}
