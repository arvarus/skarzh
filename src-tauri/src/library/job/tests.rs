use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;

use super::*;
use crate::library::index::IndexStore;
use crate::library::testutil::{blob_image, write_jpeg};

/// Inputs, cache and thumbnails folders under one temporary directory.
struct Fixture {
    tmp: tempfile::TempDir,
}

impl Fixture {
    fn new(images: u64) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        for n in 0..images {
            write_jpeg(
                &tmp.path().join("inputs").join(format!("img{n:03}.jpg")),
                &blob_image(64, 48, n + 1),
            );
        }
        fs::create_dir_all(tmp.path().join("inputs")).unwrap();
        Self { tmp }
    }

    fn request(&self) -> ScanRequest {
        ScanRequest {
            inputs: vec![self.tmp.path().join("inputs")],
            cache_dir: self.tmp.path().join("session").join("cache"),
            thumbnails_dir: self.tmp.path().join("session").join("thumbnails"),
            options: Options {
                threads: Some(2),
                ..Options::default()
            },
        }
    }
}

/// Collects the events a job sends.
#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<ScanEvent>>>);

impl Recorder {
    fn sink(&self) -> EventSink {
        let events = self.0.clone();
        Arc::new(move |event| events.lock().unwrap().push(event))
    }

    fn events(&self) -> Vec<ScanEvent> {
        self.0.lock().unwrap().clone()
    }
}

/// A sink that holds the job thread on the first progress report of the indexing phase until
/// [`Hold::release`] is called, after having told the test that the job got there.
struct Hold {
    reached: mpsc::Receiver<()>,
    release: mpsc::Sender<()>,
}

impl Hold {
    fn release(&self) {
        let _ = self.release.send(());
    }
}

fn holding_sink(recorder: &Recorder) -> (EventSink, Hold) {
    let (reached_tx, reached) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let release_rx = Mutex::new(release_rx);
    let reached_tx = Mutex::new(reached_tx);
    let events = recorder.0.clone();
    let held = AtomicBool::new(false);
    let sink: EventSink = Arc::new(move |event| {
        let hold = matches!(
            &event,
            ScanEvent::Progress(progress) if progress.phase == Phase::Indexing
        ) && !held.swap(true, Ordering::SeqCst);
        events.lock().unwrap().push(event);
        if hold {
            let _ = reached_tx.lock().unwrap().send(());
            // Returns when released, or when the test is over (sender dropped).
            let _ = release_rx.lock().unwrap().recv();
        }
    });
    (sink, Hold { reached, release })
}

fn wait_for(job: &LibraryJob, done: impl Fn(&ScanStatus) -> bool) -> ScanStatus {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let status = job.status();
        if done(&status) {
            return status;
        }
        assert!(Instant::now() < deadline, "timeout, status: {status:?}");
        thread::sleep(Duration::from_millis(5));
    }
}

fn is_over(status: &ScanStatus) -> bool {
    !matches!(status, ScanStatus::Running { .. })
}

fn progress(phase: Phase, done: u64, total: Option<u64>) -> Progress {
    Progress { phase, done, total }
}

// --- Throttle -------------------------------------------------------------------------------

mod throttle {
    use super::*;

    fn at(start: Instant, millis: u64) -> Instant {
        start + Duration::from_millis(millis)
    }

    #[test]
    fn emits_the_first_report_then_at_most_one_per_interval() {
        let start = Instant::now();
        let mut throttle = Throttle::new(Duration::from_millis(100));
        let scanning = |done| progress(Phase::Scanning, done, None);

        assert_eq!(throttle.push(scanning(1), at(start, 0)), [scanning(1)]);
        assert!(throttle.push(scanning(2), at(start, 10)).is_empty());
        assert!(throttle.push(scanning(3), at(start, 99)).is_empty());
        assert_eq!(throttle.push(scanning(4), at(start, 100)), [scanning(4)]);
        assert!(throttle.push(scanning(5), at(start, 150)).is_empty());
    }

    #[test]
    fn a_flood_of_reports_becomes_about_ten_per_second() {
        let start = Instant::now();
        let mut throttle = Throttle::new(PROGRESS_INTERVAL);
        // 1000 reports, one per millisecond, during one second.
        let emitted: usize = (0..1000)
            .map(|n| {
                throttle
                    .push(progress(Phase::Indexing, n, Some(5000)), at(start, n))
                    .len()
            })
            .sum();
        assert!((10..=11).contains(&emitted), "{emitted} events");
    }

    #[test]
    fn the_last_report_of_the_indexing_phase_is_always_emitted() {
        let start = Instant::now();
        let mut throttle = Throttle::new(Duration::from_millis(100));
        let indexing = |done| progress(Phase::Indexing, done, Some(10));
        assert_eq!(throttle.push(indexing(0), at(start, 0)), [indexing(0)]);
        assert!(throttle.push(indexing(9), at(start, 1)).is_empty());
        // 1 ms later: far inside the interval, but it is the last one.
        assert_eq!(throttle.push(indexing(10), at(start, 2)), [indexing(10)]);
        // Nothing is left to release.
        assert_eq!(throttle.finish(), None);
    }

    #[test]
    fn a_phase_change_releases_the_last_report_of_the_previous_phase() {
        let start = Instant::now();
        let mut throttle = Throttle::new(Duration::from_millis(100));
        let scanning = |done| progress(Phase::Scanning, done, None);
        let first_indexing = progress(Phase::Indexing, 0, Some(500));

        assert_eq!(throttle.push(scanning(100), at(start, 0)), [scanning(100)]);
        assert!(throttle.push(scanning(500), at(start, 5)).is_empty());
        // The scanning phase ends here: its last report comes first, then the first of the
        // new phase, even though both are inside the interval.
        assert_eq!(
            throttle.push(first_indexing, at(start, 6)),
            [scanning(500), first_indexing]
        );
        assert_eq!(throttle.finish(), None);
    }

    #[test]
    fn finish_releases_the_report_that_was_held_back() {
        let start = Instant::now();
        let mut throttle = Throttle::new(Duration::from_millis(100));
        let indexing = |done| progress(Phase::Indexing, done, Some(10));
        throttle.push(indexing(1), at(start, 0));
        assert!(throttle.push(indexing(4), at(start, 10)).is_empty());
        assert_eq!(throttle.finish(), Some(indexing(4)));
        assert_eq!(throttle.finish(), None);
    }

    #[test]
    fn done_is_never_decreasing_in_what_is_emitted() {
        let start = Instant::now();
        let mut throttle = Throttle::new(Duration::from_millis(100));
        let mut out = Vec::new();
        for n in 0..50u64 {
            out.extend(throttle.push(progress(Phase::Scanning, n * 10, None), at(start, n * 7)));
        }
        out.extend(throttle.push(progress(Phase::Indexing, 20, Some(500)), at(start, 400)));
        out.extend(throttle.finish());
        let scanning: Vec<u64> = out
            .iter()
            .filter(|p| p.phase == Phase::Scanning)
            .map(|p| p.done)
            .collect();
        assert!(scanning.windows(2).all(|w| w[0] < w[1]), "{scanning:?}");
        // The last scanning report that was produced is the last one emitted.
        assert_eq!(scanning.last(), Some(&490));
    }
}

// --- Job ------------------------------------------------------------------------------------

#[test]
fn a_new_manager_is_idle() {
    let job = LibraryJob::new();
    assert_eq!(job.status(), ScanStatus::Idle);
    assert!(!job.is_running());
    assert!(!job.cancel());
}

#[test]
fn runs_to_the_end_and_tells_it() {
    let fixture = Fixture::new(5);
    let job = LibraryJob::new();
    let recorder = Recorder::default();
    job.start(fixture.request(), recorder.sink()).unwrap();

    let status = wait_for(&job, is_over);
    let ScanStatus::Finished { summary } = status else {
        panic!("{status:?}");
    };
    assert_eq!((summary.found, summary.new, summary.failed), (5, 5, 0));
    assert!(!summary.cancelled);
    assert!(!job.is_running());

    let events = recorder.events();
    assert_eq!(events.last(), Some(&ScanEvent::Finished(summary)));
    // The last progress report is the one with done == total, and none follows the end.
    let reports: Vec<Progress> = events
        .iter()
        .filter_map(|event| match event {
            ScanEvent::Progress(progress) => Some(*progress),
            _ => None,
        })
        .collect();
    assert_eq!(reports.last(), Some(&progress(Phase::Indexing, 5, Some(5))));
    assert!(
        events[..events.len() - 1]
            .iter()
            .all(|event| matches!(event, ScanEvent::Progress(_)))
    );

    // The index and the thumbnails are in the session folders.
    let index = IndexStore::open_read_only(&fixture.request().cache_dir)
        .unwrap()
        .unwrap();
    assert_eq!(index.count().unwrap(), 5);
    assert_eq!(
        fs::read_dir(fixture.request().thumbnails_dir)
            .unwrap()
            .count(),
        5
    );
}

#[test]
fn a_scan_shares_the_memory_limiter_with_the_previews() {
    let fixture = Fixture::new(3);
    let job = LibraryJob::new();
    assert_eq!(job.memory_limiter().peak_in_use(), 0);
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
    let limiter = job.memory_limiter();
    assert!(limiter.peak_in_use() > 0, "the scan decoded through it");
    assert_eq!(limiter.in_use(), 0);
}

#[test]
fn a_scan_with_its_own_budget_does_not_use_the_shared_limiter() {
    let fixture = Fixture::new(2);
    let job = LibraryJob::new();
    let mut request = fixture.request();
    request.options.memory_budget_bytes = Some(1);
    job.start(request, Recorder::default().sink()).unwrap();
    wait_for(&job, is_over);
    assert_eq!(job.memory_limiter().peak_in_use(), 0);
}

#[test]
fn the_similarity_generation_moves_when_a_job_ends_and_when_a_session_is_reset() {
    let fixture = Fixture::new(3);
    let job = LibraryJob::new();
    let initial = job.similarity().generation();

    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
    let after_scan = job.similarity().generation();
    assert!(after_scan > initial);

    // A cancelled job and a failed one end the same way.
    let (sink, hold) = holding_sink(&Recorder::default());
    job.start(fixture.request(), sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();
    job.cancel();
    hold.release();
    wait_for(&job, is_over);
    let after_cancel = job.similarity().generation();
    assert!(after_cancel > after_scan);

    let request = fixture.request();
    fs::remove_dir_all(&request.cache_dir).unwrap();
    fs::write(&request.cache_dir, b"in the way").unwrap();
    job.start(request, Recorder::default().sink()).unwrap();
    assert!(matches!(wait_for(&job, is_over), ScanStatus::Failed { .. }));
    let after_failure = job.similarity().generation();
    assert!(after_failure > after_cancel);

    drop(job.begin_reset(Duration::from_secs(5)).unwrap());
    assert!(job.similarity().generation() > after_failure);
}

/// A sink that notes, for every progress report, the similarity generation seen when it arrives
/// (the cache is told before the sink).
fn generation_sink(job: &LibraryJob, seen: &Arc<Mutex<Vec<(Progress, u64)>>>) -> EventSink {
    let (job, seen) = (job.clone(), seen.clone());
    Arc::new(move |event| {
        if let ScanEvent::Progress(progress) = event {
            let generation = job.similarity().generation();
            seen.lock().unwrap().push((progress, generation));
        }
    })
}

#[test]
fn the_similarity_generation_moves_after_a_batch_commit_and_not_before() {
    let fixture = Fixture::new(5);
    let job = LibraryJob::new();
    let before = job.similarity().generation();
    let seen = Arc::new(Mutex::new(Vec::new()));
    job.start(fixture.request(), generation_sink(&job, &seen))
        .unwrap();
    wait_for(&job, is_over);

    let seen = seen.lock().unwrap().clone();
    let scanning: Vec<_> = seen
        .iter()
        .filter(|(progress, _)| progress.phase == Phase::Scanning)
        .collect();
    assert!(!scanning.is_empty());
    // Looking for files, and the first indexing report (nothing done yet), change no row.
    assert!(scanning.iter().all(|(_, generation)| *generation == before));
    let indexing: Vec<_> = seen
        .iter()
        .filter(|(progress, _)| progress.phase == Phase::Indexing)
        .collect();
    assert_eq!(indexing[0].0.done, 0);
    assert_eq!(indexing[0].1, before);
    // The report of the committed images moved it, while the job was still running.
    let last = indexing.last().unwrap();
    assert_eq!(last.0.done, 5);
    assert!(last.1 > before);
}

#[test]
fn a_rescan_of_an_unchanged_library_keeps_the_similarity_generation_while_it_runs() {
    let fixture = Fixture::new(5);
    let job = LibraryJob::new();
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
    let before = job.similarity().generation();
    let epoch = job.similarity().epoch();

    let seen = Arc::new(Mutex::new(Vec::new()));
    job.start(fixture.request(), generation_sink(&job, &seen))
        .unwrap();
    wait_for(&job, is_over);
    let seen = seen.lock().unwrap().clone();
    assert!(
        seen.iter()
            .any(|(progress, _)| progress.phase == Phase::Indexing)
    );
    assert!(seen.iter().all(|(_, generation)| *generation == before));
    // Only the end of the job moves it (and the epoch with it).
    assert!(job.similarity().generation() > before);
    assert!(job.similarity().epoch() > epoch);
}

#[test]
fn only_the_reports_that_follow_a_commit_count() {
    let report = |phase, done| Progress {
        phase,
        done,
        total: Some(10),
    };
    let mut detector = CommitDetector::default();
    assert!(!detector.is_commit(&report(Phase::Scanning, 3)));
    assert!(!detector.is_commit(&report(Phase::Scanning, 10)));
    // The first indexing report only counts the unchanged files (here 4).
    assert!(!detector.is_commit(&report(Phase::Indexing, 4)));
    assert!(detector.is_commit(&report(Phase::Indexing, 6)));
    assert!(detector.is_commit(&report(Phase::Indexing, 10)));
    // A new run starts from scratch.
    let mut detector = CommitDetector::default();
    assert!(!detector.is_commit(&report(Phase::Indexing, 0)));
    assert!(detector.is_commit(&report(Phase::Indexing, 1)));
}

#[test]
fn marking_the_job_idle_moves_the_similarity_generation() {
    let job = LibraryJob::new();
    let before = job.similarity().generation();
    job.mark_idle();
    assert!(job.similarity().generation() > before);
}

#[test]
fn a_second_run_does_nothing_new() {
    let fixture = Fixture::new(4);
    let job = LibraryJob::new();
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    let ScanStatus::Finished { summary } = wait_for(&job, is_over) else {
        panic!("not finished");
    };
    assert_eq!((summary.new, summary.updated, summary.unchanged), (0, 0, 4));
}

#[test]
fn refuses_a_second_job_while_one_runs_and_reports_the_progress() {
    let fixture = Fixture::new(3);
    let job = LibraryJob::new();
    let recorder = Recorder::default();
    let (sink, hold) = holding_sink(&recorder);
    job.start(fixture.request(), sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();

    assert!(job.is_running());
    assert_eq!(
        job.start(fixture.request(), Recorder::default().sink()),
        Err(JobError::AlreadyRunning)
    );
    assert_eq!(JobError::AlreadyRunning.code(), "scan_already_running");
    // The status shows the latest report, even though the job is held.
    let status = job.status();
    let ScanStatus::Running {
        progress: latest,
        cancelling,
    } = status
    else {
        panic!("{status:?}");
    };
    assert_eq!(latest.map(|p| p.phase), Some(Phase::Indexing));
    assert!(!cancelling);

    hold.release();
    assert!(matches!(
        wait_for(&job, is_over),
        ScanStatus::Finished { .. }
    ));
    // A job can start again once the previous one is over.
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
}

#[test]
fn cancelling_ends_with_a_cancelled_summary_and_a_consistent_index() {
    let fixture = Fixture::new(40);
    let job = LibraryJob::new();
    let recorder = Recorder::default();
    let (sink, hold) = holding_sink(&recorder);
    job.start(fixture.request(), sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();

    assert!(job.cancel());
    assert!(matches!(
        job.status(),
        ScanStatus::Running {
            cancelling: true,
            ..
        }
    ));
    hold.release();

    let status = wait_for(&job, is_over);
    let ScanStatus::Cancelled { summary } = status else {
        panic!("{status:?}");
    };
    assert!(summary.cancelled);
    assert!(summary.new < 40);
    // The event carries the same summary, flagged as cancelled.
    assert_eq!(
        recorder.events().last(),
        Some(&ScanEvent::Finished(summary.clone()))
    );
    // The index is readable and holds what was done.
    let index = IndexStore::open_read_only(&fixture.request().cache_dir)
        .unwrap()
        .unwrap();
    assert_eq!(index.count().unwrap(), summary.new);

    // Cancelling again, with nothing running, does nothing.
    assert!(!job.cancel());
    // And the next run finishes the work.
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    let ScanStatus::Finished { summary: next } = wait_for(&job, is_over) else {
        panic!("not finished");
    };
    assert_eq!(next.found, 40);
    assert_eq!(next.new + next.unchanged, 40);
}

#[test]
fn a_failure_of_the_whole_run_is_reported_with_its_code() {
    let fixture = Fixture::new(2);
    let request = fixture.request();
    // A file where the cache folder should be: the index cannot be opened.
    fs::create_dir_all(request.cache_dir.parent().unwrap()).unwrap();
    fs::write(&request.cache_dir, b"in the way").unwrap();

    let job = LibraryJob::new();
    let recorder = Recorder::default();
    job.start(request, recorder.sink()).unwrap();
    let status = wait_for(&job, is_over);
    let ScanStatus::Failed { error } = status else {
        panic!("{status:?}");
    };
    assert_eq!(error.code, "io");
    assert_eq!(recorder.events().last(), Some(&ScanEvent::Failed(error)));
    // The job can be started again.
    assert!(!job.is_running());
}

#[test]
fn a_panic_in_the_job_becomes_a_failure_and_does_not_poison_the_state() {
    let fixture = Fixture::new(2);
    let job = LibraryJob::new();
    let sink: EventSink = Arc::new(|event| {
        if matches!(event, ScanEvent::Progress(_)) {
            panic!("boom (expected by the test)");
        }
    });
    job.start(fixture.request(), sink).unwrap();
    let status = wait_for(&job, is_over);
    let ScanStatus::Failed { error } = status else {
        panic!("{status:?}");
    };
    assert_eq!(error.code, "internal_error");

    // The manager still works, and the index handle of the panicked run is gone.
    assert_eq!(job.status(), ScanStatus::Failed { error });
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    assert!(matches!(
        wait_for(&job, is_over),
        ScanStatus::Finished { .. }
    ));
    let guard = job.begin_reset(Duration::from_secs(5)).unwrap();
    fs::remove_dir_all(fixture.request().cache_dir).unwrap();
    drop(guard);
}

#[test]
fn a_poisoned_lock_is_taken_over() {
    let job = LibraryJob::new();
    let shared = job.shared.clone();
    let _ = thread::spawn(move || {
        let _guard = shared.lock();
        panic!("poison the lock (expected by the test)");
    })
    .join();
    assert_eq!(job.status(), ScanStatus::Idle);
    let fixture = Fixture::new(1);
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
}

#[test]
fn mark_idle_clears_a_result_but_not_a_running_job() {
    let fixture = Fixture::new(2);
    let job = LibraryJob::new();
    let recorder = Recorder::default();
    let (sink, hold) = holding_sink(&recorder);
    job.start(fixture.request(), sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();
    job.mark_idle();
    assert!(job.is_running());
    hold.release();
    wait_for(&job, is_over);
    assert!(matches!(job.status(), ScanStatus::Finished { .. }));
    job.mark_idle();
    assert_eq!(job.status(), ScanStatus::Idle);
}

// --- Reset ----------------------------------------------------------------------------------

#[test]
fn a_reset_cancels_and_joins_the_running_job_then_leaves_it_idle() {
    let fixture = Fixture::new(30);
    let job = LibraryJob::new();
    let recorder = Recorder::default();
    let (sink, hold) = holding_sink(&recorder);
    job.start(fixture.request(), sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();

    // The job is held in its sink: release it shortly after the reset started waiting.
    let releaser = thread::spawn(move || {
        thread::sleep(Duration::from_millis(100));
        hold.release();
        hold
    });
    let guard = job.begin_reset(Duration::from_secs(30)).unwrap();
    // The job is over and its thread joined: no handle on the index is left, the whole session
    // folder can be deleted.
    assert!(!job.is_running());
    fs::remove_dir_all(fixture.tmp.path().join("session")).unwrap();
    assert!(!fixture.tmp.path().join("session").exists());
    // While the guard lives nothing may start.
    assert_eq!(
        job.start(fixture.request(), Recorder::default().sink()),
        Err(JobError::Resetting)
    );
    assert_eq!(JobError::Resetting.code(), "no_session");
    drop(guard);
    let _hold = releaser.join().unwrap();

    assert_eq!(job.status(), ScanStatus::Idle);
    assert!(!fixture.tmp.path().join("session").exists());
    // The cancelled job did not recreate anything, and a new job can start.
    job.start(fixture.request(), Recorder::default().sink())
        .unwrap();
    wait_for(&job, is_over);
}

#[test]
fn a_reset_that_times_out_blocks_nothing_and_deletes_nothing() {
    let fixture = Fixture::new(3);
    let job = LibraryJob::new();
    let recorder = Recorder::default();
    let (sink, hold) = holding_sink(&recorder);
    job.start(fixture.request(), sink).unwrap();
    hold.reached.recv_timeout(Duration::from_secs(30)).unwrap();

    // The job is held and cannot see the cancellation: the reset gives up.
    let error = job.begin_reset(Duration::from_millis(150)).err().unwrap();
    assert_eq!(error, JobError::CancelTimeout);
    assert_eq!(error.code(), "scan_cancel_timeout");
    assert!(fixture.request().cache_dir.exists());
    // Nothing stays blocked: the job is still the running one, not a reset.
    assert_eq!(
        job.start(fixture.request(), Recorder::default().sink()),
        Err(JobError::AlreadyRunning)
    );
    drop(job.read_access());

    // Once the job can see the cancellation, a second reset succeeds.
    hold.release();
    let guard = job.begin_reset(Duration::from_secs(30)).unwrap();
    drop(guard);
    assert_eq!(job.status(), ScanStatus::Idle);
}

#[test]
fn a_reset_waits_for_the_queries_in_flight_and_blocks_new_ones() {
    let job = LibraryJob::new();
    let (entered_tx, entered) = mpsc::channel();
    let (leave_tx, leave) = mpsc::channel::<()>();
    let reader_job = job.clone();
    let reader = thread::spawn(move || {
        let _access = reader_job.read_access();
        entered_tx.send(()).unwrap();
        leave.recv().unwrap();
    });
    entered.recv_timeout(Duration::from_secs(30)).unwrap();

    let (done_tx, done) = mpsc::channel();
    let reset_job = job.clone();
    let reset = thread::spawn(move || {
        let guard = reset_job.begin_reset(Duration::from_secs(30)).unwrap();
        done_tx.send(()).unwrap();
        // Hold the reset for a moment.
        thread::sleep(Duration::from_millis(100));
        drop(guard);
    });
    // The query holds the reset back.
    assert!(done.recv_timeout(Duration::from_millis(200)).is_err());
    leave_tx.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(30)).unwrap();
    // A query that arrives during the reset waits for its end.
    let started = Instant::now();
    drop(job.read_access());
    assert!(started.elapsed() >= Duration::from_millis(30));

    reader.join().unwrap();
    reset.join().unwrap();
}

#[test]
fn a_reset_without_a_job_is_immediate() {
    let job = LibraryJob::new();
    let guard = job.begin_reset(Duration::from_secs(1)).unwrap();
    drop(guard);
    assert_eq!(job.status(), ScanStatus::Idle);
}

// --- Serialisation --------------------------------------------------------------------------

#[test]
fn statuses_and_events_serialise_for_the_front_end() {
    let json = |status: &ScanStatus| serde_json::to_value(status).unwrap();
    assert_eq!(
        json(&ScanStatus::Idle),
        serde_json::json!({ "state": "idle" })
    );
    assert_eq!(
        json(&ScanStatus::Running {
            progress: Some(progress(Phase::Scanning, 3, None)),
            cancelling: false
        }),
        serde_json::json!({
            "state": "running",
            "progress": { "phase": "scanning", "done": 3, "total": null },
            "cancelling": false
        })
    );
    assert_eq!(
        json(&ScanStatus::Running {
            progress: None,
            cancelling: true
        }),
        serde_json::json!({ "state": "running", "progress": null, "cancelling": true })
    );
    let summary = Summary {
        found: 2,
        cancelled: true,
        ..Summary::default()
    };
    let cancelled = json(&ScanStatus::Cancelled { summary });
    assert_eq!(cancelled["state"], "cancelled");
    assert_eq!(cancelled["summary"]["found"], 2);
    assert_eq!(cancelled["summary"]["cancelled"], true);
    assert_eq!(cancelled["summary"]["thumbnailsWritten"], 0);
    let failed = json(&ScanStatus::Failed {
        error: JobFailure {
            code: "io".into(),
            message: "disk".into(),
        },
    });
    assert_eq!(failed["state"], "failed");
    assert_eq!(failed["error"]["code"], "io");
}

/// Observes what the platform lock under the gate does with a reader that arrives while a writer
/// (a reset) waits for the readers in flight: it is queued behind the writer (writer preference)
/// or let in. Only what must hold on every platform is asserted (nothing deadlocks, the order of
/// the writer and the late reader is whatever the lock decides); the observation is printed, run
/// with `cargo test --manifest-path src-tauri/Cargo.toml pending_writer -- --nocapture`.
#[test]
fn pending_writer_and_a_late_reader_both_get_through_once_the_reader_in_flight_leaves() {
    let job = LibraryJob::new();
    let (writer_done, writer_rx) = mpsc::channel();
    let (reader_done, reader_rx) = mpsc::channel();

    let in_flight = job.read_access();
    let writer = {
        let job = job.clone();
        thread::spawn(move || {
            drop(job.begin_reset(Duration::from_secs(5)).unwrap());
            writer_done.send(()).unwrap();
        })
    };
    // `begin_reset` cancels the preview token before it waits for the gate.
    while !job.preview_cancel_token().is_cancelled() {
        thread::sleep(Duration::from_millis(5));
    }
    thread::sleep(Duration::from_millis(300));
    assert!(
        writer_rx.try_recv().is_err(),
        "the writer waits for the reader in flight"
    );

    let reader = {
        let job = job.clone();
        thread::spawn(move || {
            drop(job.read_access());
            reader_done.send(()).unwrap();
        })
    };
    let let_in = reader_rx.recv_timeout(Duration::from_millis(500)).is_ok();
    eprintln!(
        "pending writer on {}: a reader that arrives while a reset waits is {}",
        std::env::consts::OS,
        if let_in {
            "let in at once (readers are not queued behind the writer)"
        } else {
            "queued behind the writer until the reader in flight leaves"
        }
    );

    drop(in_flight);
    writer_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    if !let_in {
        reader_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    }
    writer.join().unwrap();
    reader.join().unwrap();
}
