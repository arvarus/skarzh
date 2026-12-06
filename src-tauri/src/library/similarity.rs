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
//! the ordered ids, whose rows are then read ([`list_page`]), or only their ids and sizes
//! ([`list_ids`], for a selection range).
//!
//! # Filter
//!
//! A filter (see [`ImageFilter`](super::index::ImageFilter)) does **not** enter the cache: the order
//! is always the one of the whole library. A page, a range of ids or a position cuts the cached
//! order down to the images that pass the filter ([`IndexStore::matching_ids`], read under the same
//! gate as the rows), and `offset` counts the images of that **filtered** order, exactly as it does
//! for the other sorts, so `list_page`, `list_ids` and `position` agree under a filter. The images
//! the order does not know yet (added by a scan since it was computed) are not in it, whether they
//! pass or not, as without a filter. Cost of a filtered request: one `SELECT id` of the matching
//! images and one pass over the order, linear in the library, on top of the page itself.
//!
//! # Cache validity
//!
//! The cache holds the orders of the last [`MAX_CACHED`] distances, keyed by `(distance,
//! generation)`. The **generation** is a counter that says whether an order can still be reused:
//! it is bumped whenever the rows may have changed, that is
//!
//! - when a job ends (finished, cancelled or failed), when a session is reset or marked idle (see
//!   the epoch below), and
//! - while a job runs (the library grows batch after batch), from the progress reports that follow
//!   a batch commit, but lazily: a report bumps it at once when the last bump is at least
//!   [`BUMP_INTERVAL`] old, otherwise it only marks the cache dirty and the generation is bumped
//!   by the next [`SimilarityCache::generation`] (so by the next page request) that finds the
//!   interval elapsed. A report is never lost, and an order is at most one interval behind the
//!   index at the time of a request, exact once the job ended.
//!
//! An entry of an older generation is never used again and is dropped. An order that is merely
//! one progress generation old when a page is served **is served as it is** (the next request
//! recomputes it): a computation longer than the interval is never thrown away because a batch was
//! committed meanwhile. A page never fails because the order is stale: the ids whose row is gone
//! are skipped, and ids are never reused (`AUTOINCREMENT`).
//!
//! The generation is read **before** the index is, so the data of an entry is at least as recent
//! as its key.
//!
//! [`position`] (where an image is in the order) asks for the same entries as [`list_page`]. An
//! image that has a row but is missing from the cached order (added since) is reported with
//! [`SimilarityCache::note_progress`], like a batch of a job: at most one bump per
//! [`BUMP_INTERVAL`] however many requests ask, then the request looks once more and answers
//! `None` when the order did not catch up (the front end asks again at its next refresh).
//!
//! # Epoch and reset
//!
//! The **epoch** is a second counter, bumped (together with the generation) only by what can make
//! ids belong to another index or session: the start and the end of a reset
//! ([`LibraryJob::begin_reset`] and its guard), [`LibraryJob::mark_idle`] and the end of a job.
//! [`list_page`] reads it before asking for the order and checks it again once it holds the gate to
//! read the rows: when it moved, the order is thrown away and computed again, once. When it moved
//! again, the page is **empty** (not an error: the front end reloads on the events that bumped the
//! epoch), so a page never holds ids of a previous session.
//!
//! A query holds [`LibraryJob::read_access`] only while its index connection is open: once to read
//! the ids and hashes (a single sequential read, closed before the O(n²) work) and once to read
//! the rows of the page. The computation itself holds no lock of the job, so a reset never waits
//! for it. The reset bumps the epoch while it holds the write side of the gate, so the check made
//! under the read side cannot miss it.
//!
//! # Computations
//!
//! At most one order is computed at a time ([`SimilarityCache`] has one permit): the others, for
//! other distances, queue behind it without holding any lock of the job, so asking for several
//! distances cannot saturate the CPU. A request for a distance that is being computed (or waits for
//! its turn) joins that computation, and an entry that is being computed is never evicted (the
//! list may exceed [`MAX_CACHED`] meanwhile).

use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use super::error::LibraryError;
use super::hash;
use super::index::{CheckedFilter, IndexStore};
use super::job::LibraryJob;
use super::query::{self, ImageRef, ImageView, MAX_IDS_PAGE, MAX_PAGE_SIZE};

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

impl Entry {
    fn is_ready(&self) -> bool {
        matches!(*self.slot.lock(), SlotState::Ready(_))
    }
}

/// The lazy throttle of the progress bumps.
#[derive(Debug, Default)]
struct Throttle {
    last_bump: Option<Instant>,
    /// A report arrived since the last bump, whatever it was.
    dirty: bool,
}

impl Throttle {
    fn elapsed(&self, now: Instant) -> bool {
        self.last_bump
            .is_none_or(|last| now.saturating_duration_since(last) >= BUMP_INTERVAL)
    }
}

/// The orders already computed, and the generation that tells whether they are still valid.
///
/// Owned by [`LibraryJob`] (see [`LibraryJob::similarity`]). Its mutex only guards a short list
/// and is never held while computing; a poisoned lock is taken over.
pub struct SimilarityCache {
    generation: AtomicU64,
    epoch: AtomicU64,
    throttle: Mutex<Throttle>,
    entries: Mutex<Vec<Entry>>,
    /// The permit of the one computation at a time.
    compute_turn: Mutex<()>,
    /// Callers waiting for the permit, and callers waiting for a computation of somebody else
    /// (what the tests look at instead of sleeping).
    queued: AtomicUsize,
    waiting: AtomicUsize,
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
            epoch: AtomicU64::new(0),
            throttle: Mutex::new(Throttle::default()),
            entries: Mutex::new(Vec::new()),
            compute_turn: Mutex::new(()),
            queued: AtomicUsize::new(0),
            waiting: AtomicUsize::new(0),
        }
    }

    fn throttle(&self) -> MutexGuard<'_, Throttle> {
        self.throttle.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The current generation. Bumps it first when progress reports are pending and the last
    /// bump is at least [`BUMP_INTERVAL`] old.
    pub fn generation(&self) -> u64 {
        self.generation_at(Instant::now())
    }

    fn generation_at(&self, now: Instant) -> u64 {
        let mut throttle = self.throttle();
        if throttle.dirty && throttle.elapsed(now) {
            throttle.last_bump = Some(now);
            throttle.dirty = false;
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
        self.generation.load(Ordering::SeqCst)
    }

    /// The current epoch, see the module doc.
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    /// The rows may have changed: every order computed so far is out of date.
    pub fn bump(&self) {
        // What the pending reports announced is covered by this bump.
        let mut throttle = self.throttle();
        throttle.dirty = false;
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// What was read from the index so far may belong to another index or session (a reset, the
    /// end of a job, ...): bumps the epoch and the generation.
    pub fn bump_epoch(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        self.bump();
    }

    /// A progress report of a running job that follows a batch commit: the generation is bumped
    /// at once when the last bump is at least [`BUMP_INTERVAL`] before `now` (returns `true`),
    /// otherwise the cache is only marked dirty and [`generation`](Self::generation) bumps it as
    /// soon as the interval has elapsed.
    pub fn note_progress(&self, now: Instant) -> bool {
        let mut throttle = self.throttle();
        if throttle.elapsed(now) {
            throttle.last_bump = Some(now);
            throttle.dirty = false;
            self.generation.fetch_add(1, Ordering::SeqCst);
            true
        } else {
            throttle.dirty = true;
            false
        }
    }

    fn entries(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Drops the oldest entries that are ready while there are more than [`MAX_CACHED`]; an entry
    /// being computed is never dropped, so the list may stay longer for a while.
    fn trim(entries: &mut Vec<Entry>) {
        while entries.len() > MAX_CACHED {
            let Some(position) = entries.iter().position(Entry::is_ready) else {
                return;
            };
            entries.remove(position);
        }
    }

    /// Number of orders kept (valid or not yet dropped).
    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.entries().len()
    }

    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The order for `distance` at the current generation, with that generation: the cached one,
    /// the one another thread is computing (waited for), or the result of `compute`.
    ///
    /// `compute` runs on the calling thread, after its turn (one computation at a time), without
    /// any lock held. When it fails (or panics) the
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
                    Self::trim(&mut entries);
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
                let order: Arc<[i64]> = {
                    // One computation at a time. Nothing is held while waiting for the turn.
                    self.queued.fetch_add(1, Ordering::SeqCst);
                    let _turn = self
                        .compute_turn
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    self.queued.fetch_sub(1, Ordering::SeqCst);
                    compute()?.into()
                };
                *slot.lock() = SlotState::Ready(order.clone());
                slot.ready.notify_all();
                guard.done = true;
                Self::trim(&mut self.entries());
                return Ok((order, generation));
            }

            let mut state = slot.lock();
            while matches!(*state, SlotState::Computing) {
                // Counted while the slot is locked: once it is seen, the wait has begun.
                self.waiting.fetch_add(1, Ordering::SeqCst);
                state = slot
                    .ready
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner);
                self.waiting.fetch_sub(1, Ordering::SeqCst);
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
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
) -> Result<Vec<ImageView>, LibraryError> {
    list_page_using(
        job,
        cache_dir,
        thumbnails_dir,
        max_distance,
        filter,
        offset,
        limit,
        &order,
    )
}

#[allow(clippy::too_many_arguments)]
fn list_page_using(
    job: &LibraryJob,
    cache_dir: &Path,
    thumbnails_dir: &Path,
    max_distance: u32,
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
    order_of: OrderFn<'_>,
) -> Result<Vec<ImageView>, LibraryError> {
    page_of_order(
        job,
        cache_dir,
        max_distance,
        filter,
        offset,
        limit.min(MAX_PAGE_SIZE),
        order_of,
        |index, ids| {
            Ok(index
                .get_many(ids)?
                .into_iter()
                .map(|record| query::view(record, thumbnails_dir))
                .collect())
        },
    )
}

/// The ids (with the sizes) of the images of [`list_page`], without their records: `limit` (at
/// most [`MAX_IDS_PAGE`]) positions after the first `offset` of the order, so a range of the order
/// is read in a few calls whatever its size. An image that disappeared since the order was made
/// is skipped, so the answer can be shorter than the range (the offsets of the following calls
/// are still positions of the order).
///
/// Same cache, generation, epoch and gate rules as [`list_page`] (it shares the order with the
/// pages): the caller must not hold the gate, a reset never waits for the computation, and an
/// answer never holds ids of a previous session (it is empty when the library changed twice under
/// the request).
pub fn list_ids(
    job: &LibraryJob,
    cache_dir: &Path,
    max_distance: u32,
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
) -> Result<Vec<ImageRef>, LibraryError> {
    list_ids_using(job, cache_dir, max_distance, filter, offset, limit, &order)
}

fn list_ids_using(
    job: &LibraryJob,
    cache_dir: &Path,
    max_distance: u32,
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
    order_of: OrderFn<'_>,
) -> Result<Vec<ImageRef>, LibraryError> {
    page_of_order(
        job,
        cache_dir,
        max_distance,
        filter,
        offset,
        limit.min(MAX_IDS_PAGE),
        order_of,
        |index, ids| {
            Ok(index
                .sizes_of(ids)?
                .into_iter()
                .map(ImageRef::from)
                .collect())
        },
    )
}

/// What [`list_page`] and [`list_ids`] share: the positions `offset..offset + limit` of the cached
/// order for `max_distance` (of the images that pass `filter`, see the module doc), read from the
/// index by `read` under the gate (empty when there is no index, or when the epoch moved twice
/// during the request).
#[allow(clippy::too_many_arguments)]
fn page_of_order<T>(
    job: &LibraryJob,
    cache_dir: &Path,
    max_distance: u32,
    filter: &CheckedFilter,
    offset: u64,
    limit: u64,
    order_of: OrderFn<'_>,
    read: impl Fn(&IndexStore, &[i64]) -> Result<Vec<T>, LibraryError>,
) -> Result<Vec<T>, LibraryError> {
    let cache = job.similarity();
    for _ in 0..2 {
        let epoch = cache.epoch();
        let (ids, _) = cache.get_or_compute(max_distance, || {
            compute_order(job, cache_dir, max_distance, order_of)
        })?;
        let _access = job.read_access();
        // A reset, a job end... overtook the computation: the ids may belong to another index.
        // (A generation that moved because of progress reports does not matter here.)
        if cache.epoch() != epoch {
            continue;
        }
        let Some(index) = IndexStore::open_read_only(cache_dir)? else {
            return Ok(Vec::new());
        };
        // Under a filter the positions are those of the images that pass it, read in the same
        // snapshot as the rows of the page.
        let filtered;
        let ids: &[i64] = if filter.is_empty() {
            &ids
        } else {
            let matching = index.matching_ids(filter)?;
            filtered = ids
                .iter()
                .copied()
                .filter(|id| matching.contains(id))
                .collect::<Vec<_>>();
            &filtered
        };
        let start = usize::try_from(offset).map_or(ids.len(), |offset| offset.min(ids.len()));
        let count = usize::try_from(limit).unwrap_or(usize::MAX);
        let ids = &ids[start..start.saturating_add(count).min(ids.len())];
        return read(&index, ids);
    }
    // The epoch moved twice during one request: give nothing rather than ids of the past.
    Ok(Vec::new())
}

/// The position of an image in the similarity order for `max_distance`: the `offset` at which
/// [`list_page`] serves it (the offsets of a page are positions of the cached order, of the images
/// that pass `filter` when there is one). `None` when the image is not in the library or does not
/// pass the filter.
///
/// Uses the same cache, generation and epoch rules as [`list_page`] (it shares the order with the
/// pages of the same moment), takes the read side of the gate itself, once to check the image
/// still has a row and never while ordering: the caller must not hold it. An image that has a row
/// but is not in the cached order yet only marks the cache dirty through the throttle of the
/// progress reports (see the module doc): repeated requests cannot make the orders be computed
/// again more than once per [`BUMP_INTERVAL`].
///
/// Like an empty page, `None` is also the answer when the library changes under the request (the
/// epoch moved twice, see the module doc): a caller that acts on "gone" checks with
/// [`query::get`] first.
pub fn position(
    job: &LibraryJob,
    cache_dir: &Path,
    max_distance: u32,
    filter: &CheckedFilter,
    id: i64,
) -> Result<Option<u64>, LibraryError> {
    let cache = job.similarity();
    for attempt in 0..2 {
        let epoch = cache.epoch();
        let (ids, _) = cache.get_or_compute(max_distance, || {
            compute_order(job, cache_dir, max_distance, &order)
        })?;
        let _access = job.read_access();
        if cache.epoch() != epoch {
            continue;
        }
        let Some(index) = IndexStore::open_read_only(cache_dir)? else {
            return Ok(None);
        };
        // The order may be a progress generation old: an image deleted since is not there any
        // more, whatever the order says. Under a filter, an image that does not pass it is not
        // there either, and the others are counted among the images that pass.
        let matching = if filter.is_empty() {
            None
        } else {
            Some(index.matching_ids(filter)?)
        };
        let present = match &matching {
            Some(matching) => matching.contains(&id),
            None => index.get(id)?.is_some(),
        };
        if !present {
            return Ok(None);
        }
        let position = match &matching {
            Some(matching) => ids
                .iter()
                .filter(|candidate| matching.contains(candidate))
                .position(|candidate| *candidate == id),
            None => ids.iter().position(|candidate| *candidate == id),
        };
        if let Some(position) = position {
            return Ok(Some(position as u64));
        }
        // A row the order does not know yet (added after it was computed): it is reported like
        // a batch of the job, so the order is made again at most once per [`BUMP_INTERVAL`]
        // whatever the number of requests (it never forces a computation by itself), and this
        // request tries once more in case that bumped the generation.
        if attempt == 0 {
            cache.note_progress(Instant::now());
        }
    }
    // The epoch moved twice during the request, or the order did not catch up with the image
    // yet: no position, like a page that comes back empty in the same case. The front end asks
    // `library_get` before concluding the image is gone and asks again at its next refresh.
    Ok(None)
}

#[cfg(test)]
mod tests;
