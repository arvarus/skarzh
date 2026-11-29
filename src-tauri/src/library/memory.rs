//! A memory budget for the full-size image buffers of concurrent decodes.
//!
//! The pipeline decodes with one worker per core (minus one). Every worker holds a whole decoded
//! image while it renders the thumbnail, so the worst case used to be `workers * cost of the
//! largest image` (about 400 MB per worker for a 100 megapixel RGBA image), and a failed
//! allocation aborts the whole application (`panic = "abort"`). Rather than using fewer workers,
//! which would slow down the common case (small photos), each decode asks a [`MemoryLimiter`]
//! for its *estimated* cost in bytes ([`estimate_decode_cost`], computed from the image header
//! before any pixel is decoded) and waits when the sum of the permits already granted would go
//! over the budget.
//!
//! # Rules of the limiter
//!
//! - A [`Permit`] is an RAII guard: the bytes come back when it is dropped, whatever the way out
//!   (return, `?`, cancellation, panic unwinding). It must outlive the full-size buffers.
//! - **Progress is guaranteed**: a request bigger than the whole budget is admitted when nothing
//!   else is running, and then runs *alone* (nobody else is admitted until it is released).
//! - **No starvation**: requests are admitted in strict arrival order (FIFO). A small request
//!   never overtakes a bigger one that is waiting, so a big image cannot wait forever because
//!   small ones keep arriving. The price is that a waiting big request holds back the ones
//!   behind it until enough memory is free; with photos of similar sizes this never happens.
//! - **Cancellation**: a waiting request polls its `cancelled` callback every [`POLL_INTERVAL`]
//!   and leaves the queue (without a permit) as soon as it says so.
//! - Arithmetic saturates: a cost that does not fit in a `u64` is just a very large request.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// How often a waiting request looks at its cancel callback.
pub const POLL_INTERVAL: Duration = Duration::from_millis(25);

/// Smallest default budget: 1 GiB.
pub const MIN_BUDGET: u64 = 1 << 30;
/// Largest default budget: 4 GiB.
pub const MAX_BUDGET: u64 = 4 << 30;
/// Default budget when the physical memory cannot be determined: 2 GiB.
pub const FALLBACK_BUDGET: u64 = 2 << 30;

/// The default budget of a machine with `physical_bytes` of memory: a quarter of it, between
/// [`MIN_BUDGET`] and [`MAX_BUDGET`] (so the 4 GiB cap is reached with 16 GiB of RAM), or
/// [`FALLBACK_BUDGET`] when it is unknown.
///
/// A quarter leaves the rest to the application, the web view, the operating system and the
/// other programs of the user; the floor keeps a few large photos decoding in parallel on a
/// small machine; the cap holds 19 workers (a 20-thread machine) decoding 24 megapixel photos
/// (144 MB each) at once, so with enough memory it is never the limit for ordinary photos.
pub fn budget_for(physical_bytes: Option<u64>) -> u64 {
    physical_bytes.map_or(FALLBACK_BUDGET, |bytes| {
        (bytes / 4).clamp(MIN_BUDGET, MAX_BUDGET)
    })
}

/// The budget used when [`Options::memory_budget_bytes`](super::pipeline::Options) is not set:
/// [`budget_for`] the physical memory of this machine.
pub fn default_budget() -> u64 {
    budget_for(super::ram::total_physical_bytes())
}

/// Number of full-size copies of the decoded pixels counted by [`estimate_decode_cost`]: the
/// decoded buffer itself, plus one more copy that exists at the same time at the worst moment
/// (the rotated buffer while the EXIF orientation is applied, or the decoder's own working
/// buffers). The thumbnail is rendered by sampling the full image into a 256 pixel buffer
/// without any other full-size copy.
pub const PEAK_COPIES: u64 = 2;

/// Estimated peak memory, in bytes, of decoding and processing one image of
/// `width` x `height` pixels whose decoded buffer takes `bytes_per_pixel` bytes per pixel (3 for
/// an 8-bit RGB JPEG, 4 for RGBA, 8 for 16-bit RGBA): `width * height * bytes_per_pixel *`
/// [`PEAK_COPIES`], saturating.
pub fn estimate_decode_cost(width: u32, height: u32, bytes_per_pixel: u8) -> u64 {
    u64::from(width)
        .saturating_mul(u64::from(height))
        .saturating_mul(u64::from(bytes_per_pixel))
        .saturating_mul(PEAK_COPIES)
}

#[derive(Debug, Default)]
struct State {
    /// Sum of the permits currently granted.
    in_use: u64,
    /// The highest `in_use` seen.
    peak: u64,
    /// Tickets of the waiting requests, oldest first.
    queue: VecDeque<u64>,
    next_ticket: u64,
}

/// Bounds the sum of the costs of the permits held at the same time. See the module docs.
#[derive(Debug)]
pub struct MemoryLimiter {
    budget: u64,
    state: Mutex<State>,
    changed: Condvar,
}

/// Bytes granted by [`MemoryLimiter::acquire`], given back on drop.
#[derive(Debug)]
#[must_use = "the permit gives its bytes back when it is dropped"]
pub struct Permit<'a> {
    limiter: &'a MemoryLimiter,
    cost: u64,
}

impl MemoryLimiter {
    pub fn new(budget: u64) -> Self {
        Self {
            budget,
            state: Mutex::new(State::default()),
            changed: Condvar::new(),
        }
    }

    pub fn budget(&self) -> u64 {
        self.budget
    }

    /// Bytes currently granted. Can be over [`budget`](Self::budget) while one oversized request
    /// runs alone.
    pub fn in_use(&self) -> u64 {
        self.lock().in_use
    }

    /// The highest [`in_use`](Self::in_use) since the limiter was created.
    pub fn peak_in_use(&self) -> u64 {
        self.lock().peak
    }

    /// Number of requests currently waiting.
    pub fn waiting(&self) -> usize {
        self.lock().queue.len()
    }

    /// Waits until `cost` bytes can be granted, in arrival order, and returns the permit; or
    /// returns `None` as soon as `cancelled()` is true (checked before each wait). A `cost` of 0
    /// is granted at once. A `cost` over the budget is granted when nothing else is running and
    /// excludes everything else until the permit is dropped.
    pub fn acquire(&self, cost: u64, cancelled: &dyn Fn() -> bool) -> Option<Permit<'_>> {
        if cost == 0 {
            return Some(Permit {
                limiter: self,
                cost: 0,
            });
        }
        let mut state = self.lock();
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        state.queue.push_back(ticket);
        loop {
            if cancelled() {
                state.queue.retain(|&queued| queued != ticket);
                drop(state);
                // The head of the queue may have changed.
                self.changed.notify_all();
                return None;
            }
            let is_head = state.queue.front() == Some(&ticket);
            let fits = state.in_use == 0 || state.in_use.saturating_add(cost) <= self.budget;
            if is_head && fits {
                state.queue.pop_front();
                state.in_use = state.in_use.saturating_add(cost);
                state.peak = state.peak.max(state.in_use);
                drop(state);
                // The next request may fit as well.
                self.changed.notify_all();
                return Some(Permit {
                    limiter: self,
                    cost,
                });
            }
            state = self
                .changed
                .wait_timeout(state, POLL_INTERVAL)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// A poisoned lock is taken over: the state is only counters, always consistent.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Permit<'_> {
    /// The bytes this permit holds.
    pub fn cost(&self) -> u64 {
        self.cost
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        if self.cost == 0 {
            return;
        }
        let mut state = self.limiter.lock();
        state.in_use = state.in_use.saturating_sub(self.cost);
        drop(state);
        self.limiter.changed.notify_all();
    }
}

#[cfg(test)]
mod tests;
