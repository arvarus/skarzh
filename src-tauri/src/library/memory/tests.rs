use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::*;
use crate::library::testutil::Lcg;

fn never() -> bool {
    false
}

/// Waits (at most 5 s) until `condition` holds.
fn wait_until(condition: impl Fn() -> bool) {
    let started = Instant::now();
    while !condition() {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "condition not reached"
        );
        thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn cost_is_pixels_times_bytes_times_copies() {
    assert_eq!(estimate_decode_cost(0, 100, 3), 0);
    assert_eq!(
        estimate_decode_cost(800, 600, 3),
        800 * 600 * 3 * PEAK_COPIES
    );
    assert_eq!(estimate_decode_cost(6000, 4000, 3), 144_000_000);
    // The documented worst cases: 100 MP at 4 and at 8 bytes per pixel.
    assert_eq!(estimate_decode_cost(10_000, 10_000, 4), 800_000_000);
    assert_eq!(estimate_decode_cost(10_000, 10_000, 8), 1_600_000_000);
}

#[test]
fn cost_grows_with_pixels_and_bytes_per_pixel() {
    let mut previous = 0;
    for side in [1u32, 10, 100, 1000, 5000, 10_000] {
        let cost = estimate_decode_cost(side, side, 3);
        assert!(cost >= previous);
        previous = cost;
    }
    assert!(estimate_decode_cost(100, 100, 4) > estimate_decode_cost(100, 100, 3));
    assert!(estimate_decode_cost(101, 100, 3) > estimate_decode_cost(100, 100, 3));
}

#[test]
fn cost_saturates() {
    assert_eq!(estimate_decode_cost(u32::MAX, u32::MAX, u8::MAX), u64::MAX);
}

#[test]
fn the_budget_is_a_quarter_of_the_memory_within_bounds() {
    const GIB: u64 = 1 << 30;
    assert_eq!(budget_for(None), 2 * GIB);
    assert_eq!(budget_for(Some(2 * GIB)), GIB);
    assert_eq!(budget_for(Some(4 * GIB)), GIB);
    assert_eq!(budget_for(Some(6 * GIB)), 3 * GIB / 2);
    assert_eq!(budget_for(Some(8 * GIB)), 2 * GIB);
    assert_eq!(budget_for(Some(16 * GIB)), 4 * GIB);
    assert_eq!(budget_for(Some(32 * GIB)), 4 * GIB);
    assert_eq!(budget_for(Some(0)), GIB);
    assert_eq!(budget_for(Some(u64::MAX)), 4 * GIB);
}

#[test]
fn the_default_budget_is_within_bounds() {
    let budget = default_budget();
    assert!((MIN_BUDGET..=MAX_BUDGET).contains(&budget), "{budget}");
}

#[test]
fn ordinary_photos_never_hit_the_largest_budget() {
    // 19 workers (a 20-thread machine) decoding 24 megapixel RGB photos at the same time...
    let photo = estimate_decode_cost(6000, 4000, 3);
    assert_eq!(photo, 144_000_000);
    assert!(19 * photo <= MAX_BUDGET);
    // ... and the smallest budget still holds hundreds of 800x600 photos.
    let small = estimate_decode_cost(800, 600, 3);
    assert!(small * 300 <= MIN_BUDGET);
}

#[test]
fn a_permit_is_given_back_when_dropped() {
    let limiter = MemoryLimiter::new(100);
    let first = limiter.acquire(60, &never).unwrap();
    assert_eq!((limiter.in_use(), first.cost()), (60, 60));
    let second = limiter.acquire(40, &never).unwrap();
    assert_eq!(limiter.in_use(), 100);
    drop(first);
    assert_eq!(limiter.in_use(), 40);
    drop(second);
    assert_eq!(limiter.in_use(), 0);
    assert_eq!(limiter.peak_in_use(), 100);
    assert_eq!(limiter.waiting(), 0);
}

#[test]
fn a_permit_is_given_back_on_early_return() {
    fn work(limiter: &MemoryLimiter, fail: bool) -> Result<(), &'static str> {
        let _permit = limiter.acquire(70, &never).unwrap();
        if fail {
            return Err("decode error");
        }
        Ok(())
    }
    let limiter = MemoryLimiter::new(100);
    assert!(work(&limiter, true).is_err());
    assert_eq!(limiter.in_use(), 0);
    assert!(work(&limiter, false).is_ok());
    assert_eq!(limiter.in_use(), 0);
}

#[test]
fn a_permit_is_given_back_when_the_holder_panics() {
    let limiter = Arc::new(MemoryLimiter::new(100));
    let worker = {
        let limiter = Arc::clone(&limiter);
        thread::spawn(move || {
            let _permit = limiter.acquire(80, &never).unwrap();
            panic!("worker failed while holding a permit");
        })
    };
    assert!(worker.join().is_err());
    assert_eq!(limiter.in_use(), 0);
    // And the limiter still works.
    assert!(limiter.acquire(100, &never).is_some());
}

#[test]
fn concurrent_requests_never_exceed_the_budget() {
    const BUDGET: u64 = 1000;
    let limiter = Arc::new(MemoryLimiter::new(BUDGET));
    let held = Arc::new(AtomicU64::new(0));
    let max_held = Arc::new(AtomicU64::new(0));
    let workers: Vec<_> = (0..16u64)
        .map(|n| {
            let (limiter, held, max_held) = (
                Arc::clone(&limiter),
                Arc::clone(&held),
                Arc::clone(&max_held),
            );
            thread::spawn(move || {
                let mut random = Lcg::new(n + 1);
                for _ in 0..200 {
                    let cost = u64::from(random.next_u32() % 400) + 1;
                    let permit = limiter.acquire(cost, &never).unwrap();
                    let now = held.fetch_add(cost, Ordering::SeqCst) + cost;
                    max_held.fetch_max(now, Ordering::SeqCst);
                    assert!(now <= BUDGET, "{now} bytes held at once");
                    if random.next_u32().is_multiple_of(4) {
                        thread::yield_now();
                    }
                    held.fetch_sub(cost, Ordering::SeqCst);
                    drop(permit);
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    assert_eq!(limiter.in_use(), 0);
    assert_eq!(limiter.waiting(), 0);
    assert!(limiter.peak_in_use() <= BUDGET);
    // The test is only meaningful if the budget was actually the limit.
    assert!(
        max_held.load(Ordering::SeqCst) > BUDGET / 2,
        "max held: {}",
        max_held.load(Ordering::SeqCst)
    );
}

#[test]
fn an_oversized_request_runs_alone() {
    let limiter = Arc::new(MemoryLimiter::new(100));
    let small = limiter.acquire(50, &never).unwrap();

    let admitted = Arc::new(AtomicBool::new(false));
    let big = {
        let (limiter, admitted) = (Arc::clone(&limiter), Arc::clone(&admitted));
        thread::spawn(move || {
            let permit = limiter.acquire(500, &never).unwrap();
            admitted.store(true, Ordering::SeqCst);
            // Alone: nothing else is admitted while it runs.
            let in_use = limiter.in_use();
            drop(permit);
            in_use
        })
    };
    wait_until(|| limiter.waiting() == 1);
    thread::sleep(Duration::from_millis(100));
    assert!(
        !admitted.load(Ordering::SeqCst),
        "admitted next to another permit"
    );
    drop(small);
    assert_eq!(big.join().unwrap(), 500);
    assert_eq!(limiter.in_use(), 0);
    assert_eq!(limiter.peak_in_use(), 500);

    // Nothing else is admitted while the oversized permit is held, not even a tiny request.
    let huge = limiter.acquire(500, &never).unwrap();
    let tiny = {
        let limiter = Arc::clone(&limiter);
        thread::spawn(move || limiter.acquire(1, &never).map(|permit| permit.cost()))
    };
    wait_until(|| limiter.waiting() == 1);
    thread::sleep(Duration::from_millis(100));
    assert_eq!(limiter.waiting(), 1);
    drop(huge);
    assert_eq!(tiny.join().unwrap(), Some(1));
}

#[test]
fn requests_are_admitted_in_arrival_order() {
    let limiter = Arc::new(MemoryLimiter::new(100));
    let holder = limiter.acquire(30, &never).unwrap();
    let order = Arc::new(Mutex::new(Vec::new()));

    // `big` does not fit next to the holder; `small` would, but must not overtake it. `big` and
    // `last` take the whole budget, so the admissions are one after the other and the order
    // they are recorded in is the order they were granted in.
    let mut workers = Vec::new();
    for (name, cost) in [("big", 100u64), ("small", 10), ("last", 100)] {
        let queued = limiter.waiting();
        let (worker_limiter, order) = (Arc::clone(&limiter), Arc::clone(&order));
        workers.push(thread::spawn(move || {
            let permit = worker_limiter.acquire(cost, &never).unwrap();
            order.lock().unwrap().push(name);
            thread::sleep(Duration::from_millis(20));
            drop(permit);
        }));
        wait_until(|| limiter.waiting() == queued + 1);
    }
    thread::sleep(Duration::from_millis(100));
    assert!(order.lock().unwrap().is_empty(), "a request overtook");
    assert_eq!(limiter.in_use(), 30);

    drop(holder);
    for worker in workers {
        worker.join().unwrap();
    }
    assert_eq!(*order.lock().unwrap(), ["big", "small", "last"]);
    assert_eq!(limiter.in_use(), 0);
}

#[test]
fn a_big_request_is_not_starved_by_a_stream_of_small_ones() {
    let limiter = Arc::new(MemoryLimiter::new(100));
    let stop = Arc::new(AtomicBool::new(false));
    // Streams of small requests that keep the budget busy.
    let streams: Vec<_> = (0..4)
        .map(|_| {
            let (limiter, stop) = (Arc::clone(&limiter), Arc::clone(&stop));
            thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let permit = limiter.acquire(30, &never).unwrap();
                    thread::sleep(Duration::from_millis(2));
                    drop(permit);
                }
            })
        })
        .collect();
    thread::sleep(Duration::from_millis(20));
    let started = Instant::now();
    let big = limiter.acquire(100, &never).expect("a permit");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(limiter.in_use(), 100, "the big request ran alone");
    drop(big);
    stop.store(true, Ordering::Relaxed);
    for stream in streams {
        stream.join().unwrap();
    }
    assert_eq!(limiter.in_use(), 0);
}

#[test]
fn a_cancelled_waiter_leaves_promptly_without_a_permit() {
    let limiter = Arc::new(MemoryLimiter::new(10));
    let holder = limiter.acquire(10, &never).unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let waiter = {
        let (limiter, cancel) = (Arc::clone(&limiter), Arc::clone(&cancel));
        thread::spawn(move || {
            limiter
                .acquire(5, &|| cancel.load(Ordering::Relaxed))
                .map(|permit| permit.cost())
        })
    };
    wait_until(|| limiter.waiting() == 1);
    let started = Instant::now();
    cancel.store(true, Ordering::Relaxed);
    assert_eq!(waiter.join().unwrap(), None);
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "took {:?}",
        started.elapsed()
    );
    assert_eq!(limiter.waiting(), 0);
    assert_eq!(limiter.in_use(), 10);
    drop(holder);
    assert_eq!(limiter.in_use(), 0);
}

#[test]
fn a_cancelled_waiter_does_not_block_the_ones_behind_it() {
    let limiter = Arc::new(MemoryLimiter::new(100));
    let holder = limiter.acquire(100, &never).unwrap();
    let cancel_first = Arc::new(AtomicBool::new(false));
    let first = {
        let (limiter, cancel) = (Arc::clone(&limiter), Arc::clone(&cancel_first));
        thread::spawn(move || {
            limiter
                .acquire(60, &|| cancel.load(Ordering::Relaxed))
                .is_some()
        })
    };
    wait_until(|| limiter.waiting() == 1);
    let second = {
        let limiter = Arc::clone(&limiter);
        thread::spawn(move || limiter.acquire(60, &never).map(|permit| permit.cost()))
    };
    wait_until(|| limiter.waiting() == 2);

    cancel_first.store(true, Ordering::Relaxed);
    assert!(!first.join().unwrap());
    drop(holder);
    assert_eq!(second.join().unwrap(), Some(60));
    assert_eq!(limiter.in_use(), 0);
}

#[test]
fn a_request_cancelled_before_it_starts_gets_nothing() {
    let limiter = MemoryLimiter::new(100);
    assert!(limiter.acquire(10, &|| true).is_none());
    assert_eq!((limiter.in_use(), limiter.waiting()), (0, 0));
}

#[test]
fn zero_and_huge_costs_are_handled() {
    let limiter = MemoryLimiter::new(100);
    let full = limiter.acquire(100, &never).unwrap();
    // A zero cost never waits, even when the budget is full.
    let free = limiter.acquire(0, &never).unwrap();
    assert_eq!(limiter.in_use(), 100);
    drop(free);
    assert_eq!(limiter.in_use(), 100);
    drop(full);

    // The largest cost does not overflow: it runs alone, and the counters come back to zero.
    let huge = limiter.acquire(u64::MAX, &never).unwrap();
    assert_eq!(limiter.in_use(), u64::MAX);
    drop(huge);
    assert_eq!(limiter.in_use(), 0);
    let zero_budget = MemoryLimiter::new(0);
    assert!(zero_budget.acquire(1, &never).is_some());
}
