use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use super::*;
use crate::library::index::ImageData;
use crate::library::testutil::{
    ExifSpec, blob_image, make_file_symlink, write_jpeg, write_jpeg_with_exif,
};

/// A temp folder with the source images and the previews folder.
struct Fixture {
    tmp: tempfile::TempDir,
    limiter: MemoryLimiter,
    cancel: CancelToken,
    job: LibraryJob,
}

impl Fixture {
    fn new() -> Self {
        Self::with_budget(1 << 30)
    }

    fn with_budget(budget: u64) -> Self {
        Self {
            tmp: tempfile::tempdir().unwrap(),
            limiter: MemoryLimiter::new(budget),
            cancel: CancelToken::new(),
            job: LibraryJob::new(),
        }
    }

    fn previews(&self) -> PathBuf {
        self.tmp.path().join("session").join("previews")
    }

    fn cache(&self) -> PathBuf {
        self.tmp.path().join("session").join("cache")
    }

    /// A JPEG source of the given size, with an EXIF orientation when `orientation` is given.
    fn source(&self, name: &str, width: u32, height: u32, orientation: Option<u16>) -> String {
        let path = self.tmp.path().join("photos").join(name);
        let image = blob_image(width, height, 5);
        match orientation {
            Some(orientation) => write_jpeg_with_exif(
                &path,
                &image,
                &ExifSpec {
                    orientation: Some(orientation),
                    ..ExifSpec::default()
                },
            ),
            None => write_jpeg(&path, &image),
        }
        path.to_str().unwrap().to_owned()
    }

    fn generate_at(&self, path: &str, size: u64, mtime_ns: i64) -> Result<String, PreviewError> {
        generate(
            &self.previews(),
            &Source {
                path,
                size,
                mtime_ns,
            },
            &self.limiter,
            &self.cancel,
        )
    }

    fn generate(&self, path: &str) -> Result<String, PreviewError> {
        self.generate_at(path, 10, 20)
    }

    fn dimensions(&self, name: &str) -> (u32, u32) {
        let image = image::open(self.previews().join(name)).unwrap();
        (image.width(), image.height())
    }

    fn previews_count(&self) -> usize {
        std::fs::read_dir(self.previews()).unwrap().count()
    }
}

#[test]
fn a_large_image_is_scaled_to_1600_and_stored_as_a_jpeg() {
    let fixture = Fixture::new();
    let path = fixture.source("big.jpg", 2400, 1200, None);

    let name = fixture.generate(&path).unwrap();

    assert!(is_preview_file_name(&name));
    assert_eq!(fixture.dimensions(&name), (1600, 800));
    assert_eq!(
        image::ImageFormat::from_path(fixture.previews().join(&name)).unwrap(),
        image::ImageFormat::Jpeg
    );
    // No temporary file is left behind.
    assert_eq!(fixture.previews_count(), 1);
}

#[test]
fn a_small_image_is_not_upscaled() {
    let fixture = Fixture::new();
    let path = fixture.source("small.jpg", 300, 200, None);
    let name = fixture.generate(&path).unwrap();
    assert_eq!(fixture.dimensions(&name), (300, 200));
}

#[test]
fn the_exif_orientation_is_applied() {
    let fixture = Fixture::new();
    // Stored as a 2:1 landscape, orientation 6 (rotate 90 degrees clockwise): shown as a portrait.
    let path = fixture.source("rotated.jpg", 2400, 1200, Some(6));
    let name = fixture.generate(&path).unwrap();
    assert_eq!(fixture.dimensions(&name), (800, 1600));
}

#[test]
fn an_existing_preview_is_reused_without_reading_the_original() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 1800, 900, None);
    let name = fixture.generate(&path).unwrap();
    let modified = std::fs::metadata(fixture.previews().join(&name))
        .unwrap()
        .modified()
        .unwrap();

    // The original is gone: only the cache can answer.
    std::fs::remove_file(&path).unwrap();
    assert_eq!(fixture.generate(&path).unwrap(), name);
    assert_eq!(
        std::fs::metadata(fixture.previews().join(&name))
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
    assert_eq!(fixture.previews_count(), 1);
}

#[test]
fn a_changed_file_gets_a_new_preview() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 1800, 900, None);
    let first = fixture.generate_at(&path, 10, 20).unwrap();
    let other_time = fixture.generate_at(&path, 10, 21).unwrap();
    let other_size = fixture.generate_at(&path, 11, 20).unwrap();
    assert_ne!(first, other_time);
    assert_ne!(first, other_size);
    assert_ne!(other_time, other_size);
    assert_eq!(fixture.previews_count(), 3);
}

#[test]
fn an_image_over_the_pixel_limit_is_refused_before_decoding() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 400, 300, None);
    let error = generate_limited(
        &fixture.previews(),
        &Source {
            path: &path,
            size: 1,
            mtime_ns: 1,
        },
        1000,
        &fixture.limiter,
        &fixture.cancel,
    )
    .unwrap_err();
    assert_eq!(
        error,
        PreviewError::Image(ImageError::TooLarge {
            width: 400,
            height: 300
        })
    );
    assert_eq!(error.code(), "too_large");
    assert!(!fixture.previews().exists(), "nothing is created on error");
    assert_eq!(fixture.limiter.in_use(), 0, "no permit was kept");
}

#[test]
fn unreadable_and_unsupported_files_have_the_image_codes() {
    let fixture = Fixture::new();
    let missing = fixture.tmp.path().join("nothing.jpg");
    let error = fixture.generate(missing.to_str().unwrap()).unwrap_err();
    assert_eq!(error.code(), "io");

    let text = fixture.tmp.path().join("notes.jpg");
    std::fs::write(&text, b"this is not an image").unwrap();
    let error = fixture.generate(text.to_str().unwrap()).unwrap_err();
    assert_eq!(error.code(), "unsupported_format");
}

#[test]
fn a_cancelled_token_stops_before_any_work() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 400, 300, None);
    fixture.cancel.cancel();
    let error = fixture.generate(&path).unwrap_err();
    assert_eq!(error, PreviewError::Cancelled);
    assert_eq!(error.code(), "preview_cancelled");
    assert!(!fixture.previews().exists());
}

#[test]
fn the_wait_for_memory_is_cancellable() {
    let fixture = Arc::new(Fixture::with_budget(1000));
    let path = fixture.source("a.jpg", 400, 300, None);
    // Another decode uses the whole budget: the preview has to wait for it.
    let hold = fixture.limiter.acquire(1000, &|| false).unwrap();

    let worker = {
        let fixture = fixture.clone();
        thread::spawn(move || fixture.generate(&path))
    };
    while fixture.limiter.waiting() == 0 {
        thread::sleep(Duration::from_millis(5));
    }
    fixture.cancel.cancel();
    let result = worker.join().unwrap();
    assert_eq!(result, Err(PreviewError::Cancelled));
    drop(hold);
    assert_eq!(fixture.limiter.in_use(), 0);
    assert!(!fixture.previews().exists());
}

#[test]
fn a_write_failure_is_an_io_error_without_leftovers() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 400, 300, None);
    // The previews "folder" is a file: it cannot be created.
    std::fs::create_dir_all(fixture.previews().parent().unwrap()).unwrap();
    std::fs::write(fixture.previews(), b"x").unwrap();
    let error = fixture.generate(&path).unwrap_err();
    assert!(matches!(error, PreviewError::Write(_)), "{error:?}");
    assert_eq!(error.code(), "io");
}

#[test]
fn the_same_preview_can_be_made_by_several_calls_at_once() {
    let fixture = Arc::new(Fixture::new());
    let path = fixture.source("a.jpg", 1800, 900, None);
    let handles: Vec<_> = (0..4)
        .map(|_| {
            let fixture = fixture.clone();
            let path = path.clone();
            thread::spawn(move || fixture.generate(&path))
        })
        .collect();
    let names: Vec<String> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap().unwrap())
        .collect();
    assert!(names.windows(2).all(|pair| pair[0] == pair[1]));
    assert_eq!(fixture.previews_count(), 1, "no temporary file is left");
    assert_eq!(fixture.dimensions(&names[0]), (1600, 800));
}

#[test]
fn keys_depend_on_path_time_and_size_and_differ_from_thumbnail_keys() {
    let key_a = key(r"C:\Photos\a.jpg", 1_000, 42);
    assert_eq!(key_a.len(), 32);
    assert_eq!(key_a, key(r"c:/photos/A.JPG", 1_000, 42));
    assert_ne!(key_a, key(r"C:\Photos\b.jpg", 1_000, 42));
    assert_ne!(key_a, key(r"C:\Photos\a.jpg", 1_001, 42));
    assert_ne!(key_a, key(r"C:\Photos\a.jpg", 1_000, 43));
    assert_ne!(key_a, thumbnail::key(r"C:\Photos\a.jpg", 1_000, 42));
}

#[test]
fn only_exact_preview_names_make_a_path() {
    let name = file_name(&key("x", 1, 2));
    assert!(is_preview_file_name(&name));
    let dir = Path::new(r"C:\data\session\previews");
    assert_eq!(
        preview_path(dir, &name),
        Some(dir.join(&name).to_str().unwrap().to_owned())
    );
    for bad in [
        String::new(),
        "photo.jpg".to_string(),
        format!("{name}.tmp"),
        format!("..\\{name}"),
        format!("sub/{name}"),
        format!("{}.png", &name[..32]),
        name.to_uppercase(),
        format!("{}.jpg", &name[..31]),
        format!("{}0.jpg", &name[..32]),
    ] {
        assert!(!is_preview_file_name(&bad), "{bad}");
        assert_eq!(preview_path(dir, &bad), None, "{bad}");
    }
}

// --- for_image ------------------------------------------------------------------------------

fn index_image(fixture: &Fixture, path: &str) -> i64 {
    let store = IndexStore::open_in(&fixture.cache()).unwrap();
    store
        .upsert(&ImageData {
            path: path.to_string(),
            size: 10,
            mtime_ns: 20,
            ..ImageData::default()
        })
        .unwrap()
}

#[test]
fn an_indexed_image_gets_an_absolute_preview_path() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 2000, 1000, None);
    let id = index_image(&fixture, &path);

    let preview = for_image(&fixture.job, &fixture.cache(), &fixture.previews(), id).unwrap();

    let preview = PathBuf::from(preview);
    assert!(preview.is_absolute());
    assert_eq!(preview.parent().unwrap(), fixture.previews());
    assert_eq!(
        image::open(&preview).unwrap().width(),
        1600,
        "the preview is on disk"
    );
}

#[test]
fn an_unknown_id_or_a_missing_index_is_not_found() {
    let fixture = Fixture::new();
    let call = |id| for_image(&fixture.job, &fixture.cache(), &fixture.previews(), id);
    // No index at all: nothing is created either.
    assert_eq!(call(1), Err(PreviewError::NotFound));
    assert!(!fixture.cache().exists());

    let path = fixture.source("a.jpg", 100, 100, None);
    let id = index_image(&fixture, &path);
    assert_eq!(call(id + 100).unwrap_err().code(), "image_not_found");
    assert!(!fixture.previews().exists());
}

#[test]
fn an_image_the_scan_recorded_as_failed_gets_no_preview() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 400, 300, None);
    let store = IndexStore::open_in(&fixture.cache()).unwrap();
    for (record, code) in [
        ("decode: broken", "decode"),
        (
            "too_large: 20000x20000 pixels is over the limit",
            "too_large",
        ),
        ("unsupported_format: gif", "unsupported_format"),
        ("io: denied", "io"),
        ("thumbnail: cannot write", "io"),
        ("something else", "decode"),
    ] {
        let id = store
            .upsert(&ImageData {
                path: format!("{path}.{code}.{}", record.len()),
                size: 10,
                mtime_ns: 20,
                error: Some(record.to_string()),
                ..ImageData::default()
            })
            .unwrap();
        let error = for_image(&fixture.job, &fixture.cache(), &fixture.previews(), id).unwrap_err();
        assert!(matches!(error, PreviewError::Unprocessed(_)), "{error:?}");
        assert_eq!(error.code(), code, "{record}");
    }
    assert!(
        !fixture.previews().exists(),
        "nothing is decoded or written"
    );
    assert_eq!(fixture.limiter.in_use(), 0);
}

#[test]
fn a_directory_or_a_link_is_not_a_source() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 400, 300, None);

    let folder = fixture.tmp.path().join("photos");
    let error = fixture.generate(folder.to_str().unwrap()).unwrap_err();
    assert_eq!(error.code(), "io");

    let link = fixture.tmp.path().join("photos").join("link.jpg");
    if make_file_symlink(&link, Path::new(&path)) {
        let error = fixture.generate(link.to_str().unwrap()).unwrap_err();
        assert_eq!(error.code(), "io");
        assert!(error.to_string().contains("not a regular file"), "{error}");
    }
    assert!(!fixture.previews().exists());
}

// --- Gate and reset ---------------------------------------------------------------------------

#[test]
fn a_preview_is_not_stored_once_a_reset_began() {
    let fixture = Fixture::new();
    let cache = fixture.cache();
    std::fs::create_dir_all(&cache).unwrap();
    std::fs::write(cache.join(INDEX_FILE_NAME), b"x").unwrap();
    let name = file_name(&key("x", 1, 2));
    let token = CancelToken::new();

    // The reset cancelled the token this preview was taken with.
    token.cancel();
    let error = finish(
        &fixture.job,
        &token,
        &cache,
        &fixture.previews(),
        &name,
        b"jpeg",
    )
    .unwrap_err();
    assert_eq!(error, PreviewError::Cancelled);
    assert_eq!(error.code(), "preview_cancelled");
    assert!(!fixture.previews().exists(), "not even the folder");

    // No reset: the bytes are stored.
    finish(
        &fixture.job,
        &CancelToken::new(),
        &cache,
        &fixture.previews(),
        &name,
        b"jpeg",
    )
    .unwrap();
    assert_eq!(
        std::fs::read(fixture.previews().join(&name)).unwrap(),
        b"jpeg"
    );
}

#[test]
fn a_preview_is_not_stored_when_the_index_is_gone() {
    let fixture = Fixture::new();
    let name = file_name(&key("x", 1, 2));
    let error = finish(
        &fixture.job,
        &CancelToken::new(),
        &fixture.cache(),
        &fixture.previews(),
        &name,
        b"jpeg",
    )
    .unwrap_err();
    assert_eq!(error, PreviewError::Cancelled);
    assert!(!fixture.tmp.path().join("session").exists());
}

#[test]
fn the_original_is_read_without_the_gate_and_a_reset_inside_the_read_stores_nothing() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 2000, 1000, None);
    let id = index_image(&fixture, &path);

    // The hook runs where the original is read: a reset (write side of the gate) completing
    // there, on this very thread, proves that the preview holds no read side meanwhile (it would
    // deadlock otherwise).
    let result = for_image_using(
        &fixture.job,
        &fixture.cache(),
        &fixture.previews(),
        id,
        &|| drop(fixture.job.begin_reset(Duration::from_secs(5)).unwrap()),
    );

    assert_eq!(result, Err(PreviewError::Cancelled));
    assert!(!fixture.previews().exists());
    assert_eq!(fixture.limiter.in_use(), 0);
    // The cancellation was for that reset only.
    assert!(!fixture.job.preview_cancel_token().is_cancelled());
    assert!(for_image(&fixture.job, &fixture.cache(), &fixture.previews(), id).is_ok());
}

#[test]
fn a_session_deleted_during_the_read_is_not_recreated() {
    let fixture = Fixture::new();
    let path = fixture.source("a.jpg", 2000, 1000, None);
    let id = index_image(&fixture, &path);

    // Deleted from outside any reset (nothing cancels the token): the index check catches it.
    let result = for_image_using(
        &fixture.job,
        &fixture.cache(),
        &fixture.previews(),
        id,
        &|| std::fs::remove_dir_all(fixture.tmp.path().join("session")).unwrap(),
    );

    assert_eq!(result, Err(PreviewError::Cancelled));
    assert!(!fixture.tmp.path().join("session").exists());
}
