//! Ignored performance tests on a mixed folder of large, medium and small photos, to check the
//! memory used by the parallel decodes.
//!
//! Generating the fixtures needs a lot of memory and would pollute the peak of the measured
//! process, so it is a test of its own. Both read the folder from `SKARZH_PERF_DIR` (the files
//! are written in its `mixed` sub folder: 12 JPEGs of 60 to 90 megapixels spread among 30 of 24
//! megapixels and 1000 of 800x600, half of the large ones needing a rotation):
//!
//! ```text
//! set SKARZH_PERF_DIR=C:\some\temp\folder
//! cargo test --release --lib perf_generate_mixed -- --ignored --nocapture
//! cargo test --release --lib perf_mixed_folder -- --ignored --nocapture
//! ```
//!
//! The second one prints the run time, the peak working set and peak commit of the process and
//! what the memory limiter saw. `SKARZH_PERF_BUDGET_MIB` replaces the default memory budget.
//! Delete the folder afterwards.

use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use image::{Rgb, RgbImage};

use super::*;
use crate::library::testutil::{
    ExifSpec, blob_image, insert_exif, jpeg_bytes, write_jpeg, write_jpeg_with_exif,
};
use crate::session::SessionPaths;

/// Large photos (below the 100 megapixel limit): width x height.
const LARGE: [(u32, u32); 12] = [
    (10_000, 9_000),
    (9_500, 9_000),
    (9_000, 8_500),
    (9_000, 8_000),
    (8_500, 8_000),
    (8_000, 8_000),
    (10_000, 8_000),
    (9_800, 9_000),
    (8_800, 8_000),
    (8_200, 7_500),
    (9_200, 8_800),
    (8_600, 7_800),
];
const MEDIUM: u64 = 30;
const SMALL: u64 = 1000;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(
        std::env::var_os("SKARZH_PERF_DIR").expect("set SKARZH_PERF_DIR to a temporary folder"),
    )
}

/// A smooth gradient: compresses to a small file whatever its size.
fn gradient(width: u32, height: u32, seed: u32) -> RgbImage {
    RgbImage::from_fn(width, height, |x, y| {
        Rgb([
            ((u64::from(x) * 255 / u64::from(width)) as u32 + seed) as u8,
            (u64::from(y) * 255 / u64::from(height)) as u8,
            ((u64::from(x + y) * 255 / u64::from(width + height)) as u32 * 2) as u8,
        ])
    })
}

/// Where the `n`th file of the folder is: large photos are spread evenly (about one every 85
/// files) so that the workers meet them at the same time, whatever way the work is split.
fn kind_of(n: u64) -> Kind {
    let total = LARGE.len() as u64 + MEDIUM + SMALL;
    let large_stride = total / LARGE.len() as u64;
    let medium_stride = total / MEDIUM;
    if n % large_stride == 40 && n / large_stride < LARGE.len() as u64 {
        Kind::Large((n / large_stride) as usize)
    } else if n % medium_stride == 20 && n / medium_stride < MEDIUM {
        Kind::Medium(n / medium_stride)
    } else {
        Kind::Small(n)
    }
}

enum Kind {
    Large(usize),
    Medium(u64),
    Small(u64),
}

#[test]
#[ignore = "slow, needs SKARZH_PERF_DIR: generates 12 large, 30 medium and about 1000 small JPEGs"]
fn perf_generate_mixed_fixtures() {
    let dir = fixtures_dir().join("mixed");
    fs::create_dir_all(&dir).unwrap();
    let started = Instant::now();
    let total = LARGE.len() as u64 + MEDIUM + SMALL;
    let mut counts = [0u64; 3];
    for n in 0..total {
        let path = dir.join(format!("{n:04}.jpg"));
        match kind_of(n) {
            Kind::Large(index) => {
                counts[0] += 1;
                let (width, height) = LARGE[index];
                let bytes = jpeg_bytes(&gradient(width, height, index as u32), 80);
                // Every other one needs a rotation.
                let spec = ExifSpec {
                    orientation: (index % 2 == 0).then_some(6),
                    ..ExifSpec::default()
                };
                fs::write(&path, insert_exif(&bytes, &spec)).unwrap();
            }
            Kind::Medium(index) => {
                counts[1] += 1;
                let spec = ExifSpec {
                    orientation: (index % 3 == 0).then_some(6),
                    ..ExifSpec::default()
                };
                write_jpeg_with_exif(&path, &gradient(6000, 4000, index as u32), &spec);
            }
            Kind::Small(seed) => {
                counts[2] += 1;
                write_jpeg(&path, &blob_image(800, 600, seed));
            }
        }
    }
    assert_eq!(counts[..2], [LARGE.len() as u64, MEDIUM]);
    println!(
        "generated {} large, {} medium and {} small files in {:?}",
        counts[0],
        counts[1],
        counts[2],
        started.elapsed()
    );
}

#[test]
#[ignore = "slow, needs the folder of perf_generate_mixed_fixtures (SKARZH_PERF_DIR)"]
fn perf_mixed_folder_memory() {
    let inputs = fixtures_dir().join("mixed");
    let tmp = tempfile::tempdir().unwrap();
    let paths = SessionPaths::new(tmp.path().join("appdata"));
    let options = Options::default();

    // SKARZH_PERF_BUDGET_MIB overrides the default budget.
    let budget = std::env::var("SKARZH_PERF_BUDGET_MIB")
        .ok()
        .and_then(|text| text.parse::<u64>().ok())
        .map_or_else(memory::default_budget, |mib| mib << 20);
    let limiter = MemoryLimiter::new(budget);
    let mut index = IndexStore::open_in(&paths.cache_dir()).unwrap();
    let started = Instant::now();
    let summary = run_with_limiter(
        std::slice::from_ref(&inputs),
        &paths.thumbnails_dir(),
        &mut index,
        &options,
        &limiter,
        &CancelToken::new(),
        &mut |_| {},
    )
    .unwrap();
    let elapsed = started.elapsed();
    let (working_set, commit) = peak_process_memory();
    println!(
        "{} workers, {} files in {elapsed:?}; peak working set {} MiB, peak commit {} MiB",
        default_threads(),
        summary.found,
        working_set >> 20,
        commit >> 20,
    );
    println!(
        "memory budget {} MiB, peak in use by the limiter {} MiB; {summary:?}",
        limiter.budget() >> 20,
        limiter.peak_in_use() >> 20,
    );
    assert_eq!(summary.found, LARGE.len() as u64 + MEDIUM + SMALL);
    assert_eq!(summary.failed, 0);
}

/// Peak working set and peak commit charge (pagefile usage) of this process, in bytes.
fn peak_process_memory() -> (u64, u64) {
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    // SAFETY: the counters struct is plain data, valid when zeroed, with `cb` set to its size;
    // the pseudo handle of the current process is always valid and needs no closing.
    unsafe {
        let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        assert_ne!(
            K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb),
            0
        );
        (
            counters.PeakWorkingSetSize as u64,
            counters.PeakPagefileUsage as u64,
        )
    }
}
