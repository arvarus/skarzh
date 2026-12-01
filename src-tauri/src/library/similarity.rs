//! The "similarity" order of the library: near-duplicate images next to each other.
//!
//! The order is, for a Hamming distance `d` of the perceptual hashes:
//!
//! 1. the groups of near-duplicates ([`hash::group_duplicates`]: connected components, two images
//!    are linked when their hashes are at most `d` bits apart), the largest group first; groups of
//!    the same size are ordered by the path of their first image, and inside a group the images
//!    are ordered by path;
//! 2. then the hashed images that have no similar one, by path;
//! 3. then the images without a hash (scan error, no hash), by path.
//!
//! "By path" is the order of [`SortKey::Path`](super::index::SortKey::Path): case-insensitive,
//! then by id. The dHash finds near-duplicates (the same picture resized, recompressed, slightly
//! edited), not pictures that look alike for a human.
//!
//! The order of the whole library cannot be made by the database, so it is computed from all the
//! hashes ([`order`], O(n²) like [`hash::group_duplicates`]: a fraction of a second up to about
//! 20 000 images) and kept in a [`SimilarityCache`] shared by the queries; a page is a slice of
//! the ordered ids, whose rows are then read ([`list_page`]).
//!
//! # Cache validity
//!
//! The cache holds the orders of the last [`MAX_CACHED`] distances, keyed by `(distance,
//! generation)`. The generation is a counter bumped whenever the rows may have changed: when a job
//! ends (finished, cancelled or failed), when a session is reset or marked idle, and, while a job
//! runs (the library grows batch after batch), at most once per [`BUMP_INTERVAL`] from the
//! progress reports, which are made after a batch is committed. So an order is at most about one
//! interval behind the index while a scan runs, and exact once it ended; an entry of an older
//! generation is never used again and is dropped. A page never fails because the order is
//! stale: the ids whose row is gone are skipped.
//!
//! The generation is read **before** the index is, so the data of an entry is at least as recent
//! as its key.
//!
//! # Reset
//!
//! A query holds [`LibraryJob::read_access`] only while its index connection is open: once to read
//! the ids and hashes (a single sequential read, closed before the O(n²) work) and once to read
//! the rows of the page. The computation itself holds no lock of the job, so a reset never waits
//! for it; the result of a computation that a reset overtook has an old generation and is thrown
//! away: [`list_page`] sees it when it takes the gate again and recomputes once.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use super::error::LibraryError;
use super::hash;
use super::index::IndexStore;
use super::job::LibraryJob;
use super::query::{self, ImageView, MAX_PAGE_SIZE};

/// How many distances the cache keeps an order for (an order is 8 bytes per image).
pub const MAX_CACHED: usize = 3;

/// While a job runs, the generation is bumped by the progress reports at most this often.
pub const BUMP_INTERVAL: Duration = Duration::from_secs(1);

/// The ids of the images in the similarity order for `max_distance`.
///
/// `rows` are the `(id, hash)` of **all** the images, **already in path order** (see
/// [`IndexStore::similarity_rows`]): the position of a row is its rank by path, used for every
/// "by path" of the module doc, so the result does not depend on anything else.
pub fn order(rows: &[(i64, Option<u64>)], max_distance: u32) -> Vec<i64> {
    let hashed: Vec<(usize, u64)> = rows
        .iter()
        .enumerate()
        .filter_map(|(rank, (_, hash))| hash.map(|hash| (rank, hash)))
        .collect();
    // Ranks are sorted in a group, groups are by size then first rank: path order everywhere.
    let groups = hash::group_duplicates(&hashed, max_distance);

    let mut placed = vec![false; rows.len()];
    let mut ordered = Vec::with_capacity(rows.len());
    for rank in groups.iter().flatten() {
        placed[*rank] = true;
        ordered.push(rows[*rank].0);
    }
    for (rank, (id, hash)) in rows.iter().enumerate() {
        if hash.is_some() && !placed[rank] {
            ordered.push(*id);
        }
    }
    ordered.extend(
        rows.iter()
            .filter(|(_, hash)| hash.is_none())
            .map(|(id, _)| *id),
    );
    ordered
}

/// What a waiter finds in a slot.
enum SlotState {
    Computing,
    Ready(Arc<[i64]>),
    /// The computation failed or panicked: whoever waits starts over.
    Abandoned,
}

struct Slot {
    state: Mutex<SlotState>,
    ready: Condvar,
}

impl Slot {
    fn lock(&self) -> MutexGuard<'_, SlotState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct Entry {
    distance: u32,
    generation: u64,
    slot: Arc<Slot>,
}

/// The orders already computed, and the generation that tells whether they are still valid.
///
/// Owned by [`LibraryJob`] (see [`LibraryJob::similarity`]). Its mutex only guards a short list
/// and is never held while computing; a poisoned lock is taken over.
pub struct SimilarityCache {
    generation: AtomicU64,
    last_bump: Mutex<Option<Instant>>,
    entries: Mutex<Vec<Entry>>,
}

impl Default for SimilarityCache {
    fn default() -> Self {
        Self::new()
    }
}

impl SimilarityCache {
    pub fn new() -> Self {
        Self {
            generation: AtomicU64::new(0),
            last_bump: Mutex::new(None),
            entries: Mutex::new(Vec::new()),
        }
    }

    /// The current generation.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// The rows may have changed: every order computed so far is out of date.
    pub fn bump(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// A progress report of a running job (made after a batch was committed): bumps the
    /// generation unless it was bumped less than [`BUMP_INTERVAL`] before `now`. Returns whether
    /// it did.
    pub fn note_progress(&self, now: Instant) -> bool {
        let mut last = self
            .last_bump
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if last.is_some_and(|last| now.saturating_duration_since(last) < BUMP_INTERVAL) {
            return false;
        }
        *last = Some(now);
        self.bump();
        true
    }

    fn entries(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Number of orders kept (valid or not yet dropped).
    pub fn len(&self) -> usize {
        self.entries().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The order for `distance` at the current generation, with that generation: the cached one,
    /// the one another thread is computing (waited for), or the result of `compute`.
    ///
    /// `compute` runs on the calling thread without any lock held. When it fails (or panics) the
    /// entry is withdrawn and the error is returned to this caller only; threads that waited for
    /// it start over.
    pub fn get_or_compute<E>(
        &self,
        distance: u32,
        compute: impl FnOnce() -> Result<Vec<i64>, E>,
    ) -> Result<(Arc<[i64]>, u64), E> {
        let mut compute = Some(compute);
        loop {
            let generation = self.generation();
            let (slot, owner) = {
                let mut entries = self.entries();
                // An older generation can never be asked for again.
                entries.retain(|entry| entry.generation >= generation);
                if let Some(position) = entries
                    .iter()
                    .position(|entry| entry.distance == distance && entry.generation == generation)
                {
                    // Most recently used last.
                    let entry = entries.remove(position);
                    let slot = entry.slot.clone();
                    entries.push(entry);
                    (slot, false)
                } else {
                    let slot = Arc::new(Slot {
                        state: Mutex::new(SlotState::Computing),
                        ready: Condvar::new(),
                    });
                    entries.push(Entry {
                        distance,
                        generation,
                        slot: slot.clone(),
                    });
                    if entries.len() > MAX_CACHED {
                        entries.remove(0);
                    }
                    (slot, true)
                }
            };

            if owner {
                let mut guard = Computation {
                    cache: self,
                    slot: &slot,
                    done: false,
                };
                let compute = compute.take().expect("a caller computes at most once");
                let order: Arc<[i64]> = compute()?.into();
                *slot.lock() = SlotState::Ready(order.clone());
                slot.ready.notify_all();
                guard.done = true;
                return Ok((order, generation));
            }

            let mut state = slot.lock();
            while matches!(*state, SlotState::Computing) {
                state = slot
                    .ready
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            if let SlotState::Ready(order) = &*state {
                return Ok((order.clone(), generation));
            }
            // Abandoned: take the entry over (or find the one somebody else made).
        }
    }
}

/// Withdraws the entry of a computation that did not complete, and wakes its waiters.
struct Computation<'a> {
    cache: &'a SimilarityCache,
    slot: &'a Arc<Slot>,
    done: bool,
}

impl Drop for Computation<'_> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        self.cache
            .entries()
            .retain(|entry| !Arc::ptr_eq(&entry.slot, self.slot));
        *self.slot.lock() = SlotState::Abandoned;
        self.slot.ready.notify_all();
    }
}

/// The function that orders the rows, [`order`] (a parameter so that the tests can look at what
/// happens while it runs).
type OrderFn<'a> = &'a dyn Fn(&[(i64, Option<u64>)], u32) -> Vec<i64>;

/// Reads every id and hash of the index under the gate and closes the connection, then computes
/// the order without holding anything.
fn compute_order(
    job: &LibraryJob,
    cache_dir: &Path,
    max_distance: u32,
    order_of: OrderFn<'_>,
) -> Result<Vec<i64>, LibraryError> {
    let rows = {
        let _access = job.read_access();
        match IndexStore::open_read_only(cache_dir)? {
            Some(index) => index.similarity_rows()?,
            None => Vec::new(),
        }
    };
    Ok(order_of(&rows, max_distance))
}

/// A page of the images in the similarity order for `max_distance`: `limit` (at most
/// [`MAX_PAGE_SIZE`]) positions after the first `offset` of the order, empty past its end. A
/// position whose image disappeared since the order was made is skipped, so a page can be shorter
/// than `limit` (only while a scan runs or right after one, and the front end reloads then).
///
/// Takes the read side of the gate itself (twice, see the module doc): the caller must not hold
/// it.
pub fn list_page(
    job: &LibraryJob,
    cache_dir: &Path,
    thumbnails_dir: &Path,
    max_distance: u32,
    offset: u64,
    limit: u64,
) -> Result<Vec<ImageView>, LibraryError> {
    list_page_using(
        job,
        cache_dir,
        thumbnails_dir,
        max_distance,
        offset,
        limit,
        &order,
    )
}

fn list_page_using(
    job: &LibraryJob,
    cache_dir: &Path,
    thumbnails_dir: &Path,
    max_distance: u32,
    offset: u64,
    limit: u64,
    order_of: OrderFn<'_>,
) -> Result<Vec<ImageView>, LibraryError> {
    let cache = job.similarity();
    let mut attempts = 0;
    loop {
        attempts += 1;
        let (ids, generation) = cache.get_or_compute(max_distance, || {
            compute_order(job, cache_dir, max_distance, order_of)
        })?;
        let _access = job.read_access();
        // A reset or a job end overtook the computation: once more, with fresh data.
        if cache.generation() != generation && attempts < 2 {
            continue;
        }
        let start = usize::try_from(offset).map_or(ids.len(), |offset| offset.min(ids.len()));
        let count = usize::try_from(limit.min(MAX_PAGE_SIZE)).unwrap_or(usize::MAX);
        let ids = &ids[start..start.saturating_add(count).min(ids.len())];
        let Some(index) = IndexStore::open_read_only(cache_dir)? else {
            return Ok(Vec::new());
        };
        return Ok(index
            .get_many(ids)?
            .into_iter()
            .map(|record| query::view(record, thumbnails_dir))
            .collect());
    }
}

#[cfg(test)]
mod tests;
