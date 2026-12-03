//! The scan job: runs [`pipeline::run_in_dirs`](super::pipeline::run_in_dirs) on a dedicated
//! thread, one at a time, and tells what it is doing.
//!
//! Plain Rust, independent of Tauri: the caller gives an [`EventSink`] that receives the events
//! (progress, finished, failed) and the Tauri layer forwards them to the front end.
//!
//! # Life cycle
//!
//! [`LibraryJob::status`] is one of `idle`, `running`, `finished`, `failed` and `cancelled`.
//! [`LibraryJob::start`] refuses to start while a job is running ([`JobError::AlreadyRunning`]);
//! it replaces a previous result. [`LibraryJob::cancel`] only sets the cancel token: the job
//! notices it between two files, ends with the status `cancelled` and a [`Summary`] that has
//! `cancelled: true`.
//!
//! # Threads and panics
//!
//! The job runs on its own OS thread (`std::thread`), neither on the main thread nor on the
//! async runtime workers, and uses a bounded `rayon` pool for the images. All the shared state
//! sits behind one mutex that is only held for a few instructions and never while calling the
//! pipeline or the event sink, and a poisoned lock is taken over, so a panic in the job cannot
//! block or poison the state used by the UI. In debug and test builds (unwinding) the panic is
//! caught with `catch_unwind` and becomes a `failed` status with the `internal_error` code. With
//! the release profile (`panic = "abort"`) a panic ends the process whatever is done here, which
//! is why the decoding is guarded by limits and returns errors instead of panicking.
//!
//! # Reset
//!
//! Before the session directory is deleted, [`LibraryJob::begin_reset`] cancels the job, waits for
//! it (the pipeline closes its index connection before returning) and joins its thread, with a
//! timeout. The returned [`ResetGuard`] keeps new jobs and new queries out until it is dropped,
//! which also sets the status back to `idle`.

use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::error::LibraryError;
use super::memory::{self, MemoryLimiter};
use super::pipeline::{self, Options, Summary};
use super::similarity::SimilarityCache;
use super::{CancelToken, Phase, Progress};

/// At most one progress event per this interval (about ten per second).
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// How long a reset waits for the running job to stop.
pub const RESET_TIMEOUT: Duration = Duration::from_secs(10);

/// Where a job reads and writes. The front end never gives these: they come from the session.
#[derive(Debug, Clone)]
pub struct ScanRequest {
    pub inputs: Vec<PathBuf>,
    pub cache_dir: PathBuf,
    pub thumbnails_dir: PathBuf,
    pub options: Options,
}

/// An error that ended a job, as shown to the front end.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JobFailure {
    pub code: String,
    pub message: String,
}

impl From<&LibraryError> for JobFailure {
    fn from(error: &LibraryError) -> Self {
        Self {
            code: error.code().to_string(),
            message: error.to_string(),
        }
    }
}

/// What [`LibraryJob::status`] reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ScanStatus {
    /// Nothing ran since the start of the application or the last reset.
    Idle,
    /// A job is running. `progress` is the latest report (not throttled), `None` until the first.
    /// `cancelling` is set once a cancel was requested and the job has not stopped yet.
    Running {
        progress: Option<Progress>,
        cancelling: bool,
    },
    /// The last job ran to the end.
    Finished { summary: Summary },
    /// The last job failed as a whole (index database, i/o...).
    Failed { error: JobFailure },
    /// The last job was stopped; the summary says what was done until then.
    Cancelled { summary: Summary },
}

/// What a job tells while it runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScanEvent {
    /// Throttled progress, see [`Throttle`].
    Progress(Progress),
    /// The job ended: finished, or cancelled (`summary.cancelled`).
    Finished(Summary),
    Failed(JobFailure),
}

/// Receives the events of a job, from the job thread. It must not block for long.
pub type EventSink = Arc<dyn Fn(ScanEvent) + Send + Sync>;

/// Why a job (or a reset) was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum JobError {
    #[error("a scan is already running")]
    AlreadyRunning,
    /// The session is being reset: there is nothing to scan any more.
    #[error("the session is being reset")]
    Resetting,
    #[error("the running scan did not stop in time")]
    CancelTimeout,
    #[error("cannot start the scan thread: {0}")]
    Spawn(String),
}

impl JobError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::AlreadyRunning => "scan_already_running",
            Self::Resetting => "no_session",
            Self::CancelTimeout => "scan_cancel_timeout",
            Self::Spawn(_) => "internal_error",
        }
    }
}

/// Limits the progress events to about one per [`PROGRESS_INTERVAL`] without ever losing the ones
/// that matter: the first report of a phase, the last one of a phase (the report with
/// `done == total` of the indexing phase, or the latest one held back when the next phase starts)
/// and, through [`finish`](Self::finish), the latest one held back when the job ends.
///
/// The time is a parameter, so the logic is testable without sleeping.
#[derive(Debug)]
pub struct Throttle {
    interval: Duration,
    phase: Option<Phase>,
    last_emit: Option<Instant>,
    held_back: Option<Progress>,
}

impl Throttle {
    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            phase: None,
            last_emit: None,
            held_back: None,
        }
    }

    /// Takes a report; returns the reports to emit now, in order (none, one, or two when a phase
    /// change releases the last report of the previous phase).
    pub fn push(&mut self, progress: Progress, now: Instant) -> Vec<Progress> {
        let mut out = Vec::new();
        if self.phase.is_some_and(|phase| phase != progress.phase) {
            out.extend(self.held_back.take());
            self.last_emit = None;
        }
        self.phase = Some(progress.phase);

        let last_of_phase = progress.total == Some(progress.done);
        let due = self
            .last_emit
            .is_none_or(|last| now.saturating_duration_since(last) >= self.interval);
        if due || last_of_phase {
            self.held_back = None;
            self.last_emit = Some(now);
            out.push(progress);
        } else {
            self.held_back = Some(progress);
        }
        out
    }

    /// The latest report that was held back, if any: call it when the job ends.
    pub fn finish(&mut self) -> Option<Progress> {
        self.held_back.take()
    }
}

/// Tells which progress reports follow a batch commit (the only ones after which the rows
/// differ): the indexing reports whose `done` is above the one of the first indexing report, which
/// only counts the unchanged files. The scanning reports and that first report change nothing, so
/// a rescan of an unchanged library does not invalidate anything.
#[derive(Debug, Default)]
struct CommitDetector {
    first_indexing_done: Option<u64>,
}

impl CommitDetector {
    fn is_commit(&mut self, progress: &Progress) -> bool {
        if progress.phase != Phase::Indexing {
            return false;
        }
        match self.first_indexing_done {
            None => {
                self.first_indexing_done = Some(progress.done);
                false
            }
            Some(first) => progress.done > first,
        }
    }
}

#[derive(Debug)]
struct State {
    status: ScanStatus,
    cancel: Option<CancelToken>,
    handle: Option<JoinHandle<()>>,
    /// Set while a reset is in progress: nothing may start.
    blocked: bool,
}

struct Shared {
    state: Mutex<State>,
    /// Notified whenever the status leaves `running`.
    changed: Condvar,
    /// Read side held by the queries while they have the index open, write side by a reset.
    gate: RwLock<()>,
    /// The memory budget of the full-size decodes, shared by the scan and the previews.
    limiter: Arc<MemoryLimiter>,
    /// Cancelled by a reset (before it waits for the queries) so that a preview being generated
    /// gives up at once instead of making the reset wait; replaced once the reset is over.
    preview_cancel: Mutex<CancelToken>,
    /// The orders of the similarity sort and their generation, bumped when the rows may have
    /// changed (see the module doc of [`similarity`](super::similarity)).
    similarity: SimilarityCache,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn preview_token(&self) -> MutexGuard<'_, CancelToken> {
        self.preview_cancel
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Gives previews a live token again once a reset is over (or was given up).
    fn renew_preview_token(&self) {
        *self.preview_token() = CancelToken::new();
    }
}

/// The scan job manager: one job at a time. Cheap to clone (all clones share the same state).
#[derive(Clone)]
pub struct LibraryJob {
    shared: Arc<Shared>,
}

impl Default for LibraryJob {
    fn default() -> Self {
        Self::new()
    }
}

impl LibraryJob {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Shared {
                state: Mutex::new(State {
                    status: ScanStatus::Idle,
                    cancel: None,
                    handle: None,
                    blocked: false,
                }),
                changed: Condvar::new(),
                gate: RwLock::new(()),
                limiter: Arc::new(MemoryLimiter::new(memory::default_budget())),
                preview_cancel: Mutex::new(CancelToken::new()),
                similarity: SimilarityCache::new(),
            }),
        }
    }

    /// The current status (a snapshot).
    pub fn status(&self) -> ScanStatus {
        self.shared.lock().status.clone()
    }

    /// Tells whether a job is running.
    pub fn is_running(&self) -> bool {
        matches!(self.shared.lock().status, ScanStatus::Running { .. })
    }

    /// Starts a job on a new thread and returns at once. `sink` receives its events from that
    /// thread.
    pub fn start(&self, mut request: ScanRequest, sink: EventSink) -> Result<(), JobError> {
        if request.options.limiter.is_none() && request.options.memory_budget_bytes.is_none() {
            request.options.limiter = Some(self.shared.limiter.clone());
        }
        let mut state = self.shared.lock();
        if state.blocked {
            return Err(JobError::Resetting);
        }
        if matches!(state.status, ScanStatus::Running { .. }) {
            return Err(JobError::AlreadyRunning);
        }
        let cancel = CancelToken::new();
        let shared = self.shared.clone();
        let job_cancel = cancel.clone();
        let handle = std::thread::Builder::new()
            .name("skarzh-scan-job".to_string())
            .spawn(move || run_job(&shared, &request, &job_cancel, &sink))
            .map_err(|error| JobError::Spawn(error.to_string()))?;
        state.status = ScanStatus::Running {
            progress: None,
            cancelling: false,
        };
        state.cancel = Some(cancel);
        // The previous handle (if any) belongs to a thread that already ended.
        state.handle = Some(handle);
        Ok(())
    }

    /// Asks the running job to stop; returns whether there was one. It does not wait.
    pub fn cancel(&self) -> bool {
        let mut state = self.shared.lock();
        let Some(cancel) = state.cancel.clone() else {
            return false;
        };
        cancel.cancel();
        if let ScanStatus::Running { cancelling, .. } = &mut state.status {
            *cancelling = true;
            true
        } else {
            false
        }
    }

    /// Sets a leftover result (`finished`, `failed`, `cancelled`) back to `idle`: used when a
    /// new session is created. A running job is left alone.
    pub fn mark_idle(&self) {
        let mut state = self.shared.lock();
        if !state.blocked && !matches!(state.status, ScanStatus::Running { .. }) {
            state.status = ScanStatus::Idle;
            self.shared.similarity.bump_epoch();
        }
    }

    /// Takes the read side of the gate: held by a query while it has the index open, so that a
    /// reset never deletes the directory under it. Cheap, and shared between queries.
    ///
    /// Never hold it across something that can hang (the read of an original file, a network
    /// share): [`begin_reset`](Self::begin_reset) waits for it without a timeout, and a reader
    /// that arrives while it waits is queued behind it on Windows (see the test
    /// `pending_writer_and_a_late_reader...`), so every query would wait too.
    pub fn read_access(&self) -> RwLockReadGuard<'_, ()> {
        self.shared
            .gate
            .read()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The cache of the similarity orders. Its epoch and generation are bumped when a job ends,
    /// when a session is reset or marked idle, and its generation (lazily throttled) from the
    /// progress reports that follow a batch commit while a job runs.
    pub fn similarity(&self) -> &SimilarityCache {
        &self.shared.similarity
    }

    /// The memory limiter of the full-size decodes: the scans started by [`start`](Self::start)
    /// (unless their options bring their own limiter or budget) and the previews share it, so
    /// that together they stay within one budget.
    pub fn memory_limiter(&self) -> Arc<MemoryLimiter> {
        self.shared.limiter.clone()
    }

    /// The token a preview (or a [`deletion`](super::deletion), which works the same way) must check
    /// while it works: a reset cancels it before waiting for the
    /// queries. Take it after [`read_access`](Self::read_access), so that a token cancelled by a
    /// reset in progress is never one from before it, and check it again under the read side
    /// before writing anything (a reset that began meanwhile has cancelled it, and a token of
    /// before a reset stays cancelled for good): see [`preview`](super::preview).
    pub fn preview_cancel_token(&self) -> CancelToken {
        self.shared.preview_token().clone()
    }

    /// Prepares the deletion of the session directory: waits for the queries in flight, blocks
    /// new jobs and new queries, cancels the running job and waits (up to `timeout`) until it has
    /// ended and its thread is joined, so that no index connection is left open.
    ///
    /// On [`JobError::CancelTimeout`] nothing is blocked any more and the job is still being
    /// cancelled: the caller must not delete anything. Dropping the guard sets the status back to
    /// `idle` and lets jobs and queries in again.
    pub fn begin_reset(&self, timeout: Duration) -> Result<ResetGuard<'_>, JobError> {
        self.begin_reset_using(timeout, &|| {})
    }

    /// [`begin_reset`](Self::begin_reset) with a hook called between the first cancellation of
    /// the previews and the wait for the gate (tests hold a reset there to order it with another).
    pub(crate) fn begin_reset_using(
        &self,
        timeout: Duration,
        before_gate: &dyn Fn(),
    ) -> Result<ResetGuard<'_>, JobError> {
        let deadline = Instant::now() + timeout;
        // Cancelled before the wait for the gate, so that the previews in flight stop early, and
        // again once the write side is held (below): a preview checks the token under the read
        // side before it writes (see `preview`), so it never writes into a deleted session.
        self.shared.preview_token().cancel();
        before_gate();
        let gate = self
            .shared
            .gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        // A reset that ran before ours may have stored a fresh token (its guard drop, under the
        // gate) that a preview took before we got the write side: cancel it too, under the gate.
        self.shared.preview_token().cancel();
        // No query reads the index any more: what was computed from it is out of date.
        self.shared.similarity.bump_epoch();
        let mut state = self.shared.lock();
        state.blocked = true;
        if let Some(cancel) = &state.cancel {
            cancel.cancel();
        }
        while matches!(state.status, ScanStatus::Running { .. }) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                state.blocked = false;
                self.shared.renew_preview_token();
                return Err(JobError::CancelTimeout);
            };
            state = self
                .shared
                .changed
                .wait_timeout(state, remaining)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        let handle = state.handle.take();
        drop(state);
        if let Some(handle) = handle {
            // The thread has already published its final status: this only waits for it to
            // return. A panic payload is of no use here.
            let _ = handle.join();
        }
        Ok(ResetGuard {
            shared: &self.shared,
            _gate: gate,
        })
    }
}

/// Proof that no job runs and no query has the index open; see [`LibraryJob::begin_reset`].
#[must_use = "dropping the guard ends the reset"]
pub struct ResetGuard<'a> {
    shared: &'a Shared,
    _gate: std::sync::RwLockWriteGuard<'a, ()>,
}

impl Drop for ResetGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.shared.lock();
        state.blocked = false;
        state.cancel = None;
        state.status = ScanStatus::Idle;
        // The session directory is gone (or kept, after a failed deletion): start over.
        self.shared.similarity.bump_epoch();
        self.shared.renew_preview_token();
        self.shared.changed.notify_all();
    }
}

/// The body of the job thread.
fn run_job(shared: &Shared, request: &ScanRequest, cancel: &CancelToken, sink: &EventSink) {
    let mut throttle = Throttle::new(PROGRESS_INTERVAL);
    let mut commits = CommitDetector::default();
    let outcome = panic::catch_unwind(AssertUnwindSafe(|| {
        pipeline::run_in_dirs(
            &request.inputs,
            &request.cache_dir,
            &request.thumbnails_dir,
            &request.options,
            cancel,
            &mut |progress| {
                if let ScanStatus::Running {
                    progress: latest, ..
                } = &mut shared.lock().status
                {
                    *latest = Some(progress);
                }
                if commits.is_commit(&progress) {
                    shared.similarity.note_progress(Instant::now());
                }
                for report in throttle.push(progress, Instant::now()) {
                    sink(ScanEvent::Progress(report));
                }
            },
        )
    }));
    if let Some(report) = throttle.finish() {
        sink(ScanEvent::Progress(report));
    }

    let (status, event) = match outcome {
        Ok(Ok(summary)) if summary.cancelled => (
            ScanStatus::Cancelled {
                summary: summary.clone(),
            },
            ScanEvent::Finished(summary),
        ),
        Ok(Ok(summary)) => (
            ScanStatus::Finished {
                summary: summary.clone(),
            },
            ScanEvent::Finished(summary),
        ),
        Ok(Err(error)) => {
            let failure = JobFailure::from(&error);
            (
                ScanStatus::Failed {
                    error: failure.clone(),
                },
                ScanEvent::Failed(failure),
            )
        }
        Err(_) => {
            let failure = JobFailure {
                code: "internal_error".to_string(),
                message: "the scan stopped unexpectedly".to_string(),
            };
            (
                ScanStatus::Failed {
                    error: failure.clone(),
                },
                ScanEvent::Failed(failure),
            )
        }
    };

    // The rows changed (also when the job stopped early, and the pruning has no report): the
    // orders computed so far are out of date. Before the status, so whoever reacts to it sees it.
    shared.similarity.bump_epoch();

    // Publish the final status first, so that a listener that reacts to the event sees it, then
    // emit. A reset waits for this thread to return, so the event is never sent after it.
    {
        let mut state = shared.lock();
        state.status = status;
        state.cancel = None;
        shared.changed.notify_all();
    }
    sink(event);
}

#[cfg(test)]
mod tests;
