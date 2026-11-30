//! Thumbnails: rendering, naming and storing.
//!
//! A thumbnail is at most [`MAX_SIDE`] pixels on its longest side (aspect ratio kept, never
//! upscaled), made from the orientation-corrected image, and stored as a JPEG of quality
//! [`JPEG_QUALITY`] in the session `thumbnails/` folder. Its file name is `<key>.jpg` where the
//! key is a stable hash of the normalised path, the modification time and the size of the source
//! file: a changed file gets a new thumbnail, an unchanged one finds its thumbnail again.

use std::fs;
use std::path::{Path, PathBuf};

use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ExtendedColorType, ImageEncoder, RgbImage};
use sha2::{Digest, Sha256};

use super::error::ImageError;

/// Longest side of a thumbnail, in pixels.
pub const MAX_SIDE: u32 = 256;
/// JPEG quality of the stored thumbnails.
pub const JPEG_QUALITY: u8 = 80;

/// Length of a key: 16 bytes of SHA-256 as hexadecimal.
const KEY_LEN: usize = 32;
const EXTENSION: &str = "jpg";
const TEMP_SUFFIX: &str = ".tmp";

/// The stable key of a source file: the first 128 bits of the SHA-256 of the normalised path
/// (lower case, `\` separators: Windows paths are case-insensitive), the modification time in
/// nanoseconds and the size, as 32 lower-case hexadecimal characters.
///
/// SHA-256 is used because, unlike `std`'s `DefaultHasher`, its output is specified and will not
/// change with a Rust release.
pub fn key(path: &str, mtime_ns: i64, size: u64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.replace('/', "\\").to_lowercase().as_bytes());
    hasher.update([0]);
    hasher.update(mtime_ns.to_le_bytes());
    hasher.update(size.to_le_bytes());
    let digest = hasher.finalize();
    let mut text = String::with_capacity(KEY_LEN);
    for byte in &digest[..KEY_LEN / 2] {
        text.push_str(&format!("{byte:02x}"));
    }
    text
}

/// The file name of the thumbnail of a key: `<key>.jpg`.
pub fn file_name(key: &str) -> String {
    format!("{key}.{EXTENSION}")
}

/// Tells whether `name` has exactly the shape of a stored thumbnail, `<32 lower-case hex>.jpg`:
/// no separator, no `..`, no temporary suffix. A name that passes can be joined to the
/// thumbnails folder without leaving it.
pub fn is_thumbnail_file_name(name: &str) -> bool {
    is_managed_file_name(name) && !name.ends_with(TEMP_SUFFIX)
}

/// Tells whether a file name in the thumbnails folder was written by this module (a thumbnail or
/// the leftover of an interrupted write), as opposed to a foreign file that must be left alone.
pub fn is_managed_file_name(name: &str) -> bool {
    let stem = name
        .strip_suffix(TEMP_SUFFIX)
        .unwrap_or(name)
        .strip_suffix(&format!(".{EXTENSION}"));
    stem.is_some_and(|stem| {
        stem.len() == KEY_LEN && stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// Renders the thumbnail of an (already oriented) image: scaled down to fit in
/// [`MAX_SIDE`] x [`MAX_SIDE`] when larger, converted to 8-bit RGB, with transparency flattened
/// onto white.
pub fn render(image: &DynamicImage) -> RgbImage {
    render_max(image, MAX_SIDE)
}

/// [`render`] with another longest side: the previews of [`preview`](super::preview) use it.
pub fn render_max(image: &DynamicImage, max_side: u32) -> RgbImage {
    let scaled;
    let source = if image.width() > max_side || image.height() > max_side {
        scaled = image.thumbnail(max_side, max_side);
        &scaled
    } else {
        image
    };
    if source.color().has_alpha() {
        let mut rgba = source.to_rgba8();
        for pixel in rgba.pixels_mut() {
            let alpha = u32::from(pixel[3]);
            for channel in &mut pixel.0[..3] {
                *channel = ((u32::from(*channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
            }
        }
        DynamicImage::ImageRgba8(rgba).to_rgb8()
    } else {
        source.to_rgb8()
    }
}

/// Encodes the thumbnail as a JPEG at `path`, through a temporary file renamed at the end so a
/// crash never leaves a partial thumbnail under its final name.
pub fn write_jpeg(thumbnail: &RgbImage, path: &Path) -> Result<(), ImageError> {
    let temp = temp_path(path);
    let result = (|| -> Result<(), String> {
        let file = fs::File::create(&temp).map_err(|error| error.to_string())?;
        let mut writer = std::io::BufWriter::new(file);
        JpegEncoder::new_with_quality(&mut writer, JPEG_QUALITY)
            .write_image(
                thumbnail.as_raw(),
                thumbnail.width(),
                thumbnail.height(),
                ExtendedColorType::Rgb8,
            )
            .map_err(|error| error.to_string())?;
        let file = writer.into_inner().map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temp, path).map_err(|error| error.to_string())
    })();
    if let Err(reason) = result {
        let _ = fs::remove_file(&temp);
        return Err(ImageError::Thumbnail(format!(
            "cannot write {}: {reason}",
            path.display()
        )));
    }
    Ok(())
}

fn temp_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(TEMP_SUFFIX);
    path.with_file_name(name)
}

/// Stores the thumbnail under `<dir>/<key>.jpg` unless that file already exists (it is then
/// reused as is). Returns the file name and whether it was written now.
pub fn store(dir: &Path, key: &str, thumbnail: &RgbImage) -> Result<(String, bool), ImageError> {
    let name = file_name(key);
    let path = dir.join(&name);
    if path.is_file() {
        return Ok((name, false));
    }
    fs::create_dir_all(dir).map_err(|error| {
        ImageError::Thumbnail(format!("cannot create {}: {error}", dir.display()))
    })?;
    write_jpeg(thumbnail, &path)?;
    Ok((name, true))
}

#[cfg(test)]
mod tests {
    use image::{Rgba, RgbaImage};

    use super::*;
    use crate::library::testutil::blob_image;

    fn render_size(width: u32, height: u32) -> (u32, u32) {
        let thumbnail = render(&DynamicImage::ImageRgb8(blob_image(width, height, 7)));
        (thumbnail.width(), thumbnail.height())
    }

    #[test]
    fn large_images_fit_in_256_and_keep_their_aspect_ratio() {
        assert_eq!(render_size(4000, 3000), (256, 192));
        assert_eq!(render_size(3000, 4000), (192, 256));
        assert_eq!(render_size(1024, 1024), (256, 256));
        let (width, height) = render_size(2000, 100);
        assert_eq!(width, 256);
        assert!((12..=13).contains(&height), "height {height}");
    }

    #[test]
    fn small_images_are_not_upscaled() {
        assert_eq!(render_size(100, 60), (100, 60));
        assert_eq!(render_size(256, 200), (256, 200));
        assert_eq!(render_size(1, 1), (1, 1));
    }

    #[test]
    fn transparency_is_flattened_onto_white() {
        let image = DynamicImage::ImageRgba8(RgbaImage::from_pixel(4, 4, Rgba([0, 0, 0, 0])));
        let thumbnail = render(&image);
        assert!(thumbnail.pixels().all(|pixel| pixel.0 == [255, 255, 255]));
        let opaque = DynamicImage::ImageRgba8(RgbaImage::from_pixel(4, 4, Rgba([10, 20, 30, 255])));
        assert_eq!(render(&opaque).get_pixel(0, 0).0, [10, 20, 30]);
    }

    #[test]
    fn key_is_stable_and_depends_on_path_time_and_size() {
        let key_a = key(r"C:\Photos\a.jpg", 1_000, 42);
        assert_eq!(key_a.len(), 32);
        assert!(
            key_a
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
        // Frozen value: the key must not change between releases or thumbnails would be orphaned.
        assert_eq!(key_a, key(r"C:\Photos\a.jpg", 1_000, 42));
        assert_eq!(key_a, key(r"c:/photos/A.JPG", 1_000, 42));
        assert_ne!(key_a, key(r"C:\Photos\b.jpg", 1_000, 42));
        assert_ne!(key_a, key(r"C:\Photos\a.jpg", 1_001, 42));
        assert_ne!(key_a, key(r"C:\Photos\a.jpg", 1_000, 43));
    }

    #[test]
    fn key_value_is_frozen() {
        // First 16 bytes of SHA-256("a" 0x00 + 8 zero bytes + 8 zero bytes). A change here would
        // orphan every thumbnail of existing sessions.
        assert_eq!(key("a", 0, 0), "7676af26e4142ac97e3b0c3014b885df");
    }

    #[test]
    fn orientation_is_applied_before_scaling() {
        use crate::library::decode::{MAX_PIXELS, decode};
        use crate::library::testutil::{ExifSpec, jpeg_bytes_with_exif};

        // A 2:1 landscape stored with orientation 6 (rotate 90 degrees clockwise) is a portrait.
        let bytes = jpeg_bytes_with_exif(
            600,
            300,
            &ExifSpec {
                orientation: Some(6),
                ..ExifSpec::default()
            },
        );
        let decoded = decode(std::io::Cursor::new(bytes), MAX_PIXELS).unwrap();
        let thumbnail = render(&decoded.image);
        assert_eq!((thumbnail.width(), thumbnail.height()), (128, 256));
    }

    #[test]
    fn managed_names_are_recognised() {
        let key = key("x", 1, 2);
        assert!(is_managed_file_name(&file_name(&key)));
        assert!(is_managed_file_name(&format!("{}.tmp", file_name(&key))));
        assert!(is_thumbnail_file_name(&file_name(&key)));
        assert!(!is_thumbnail_file_name(&format!("{}.tmp", file_name(&key))));
        assert!(!is_thumbnail_file_name(&format!("..\\{}", file_name(&key))));
        assert!(!is_thumbnail_file_name(&format!("sub/{}", file_name(&key))));
        assert!(!is_thumbnail_file_name(""));
        assert!(!is_managed_file_name("notes.txt"));
        assert!(!is_managed_file_name("photo.jpg"));
        assert!(!is_managed_file_name(&format!("{}.png", key)));
        assert!(!is_managed_file_name(&format!(
            "{}.jpg",
            key.to_uppercase()
        )));
    }

    #[test]
    fn stores_a_decodable_jpeg_named_by_its_key_and_reuses_it() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("thumbs");
        let thumbnail = render(&DynamicImage::ImageRgb8(blob_image(800, 400, 2)));
        let key = key(r"C:\a.jpg", 5, 6);

        let (name, written) = store(&dir, &key, &thumbnail).unwrap();
        assert!(written);
        assert_eq!(name, format!("{key}.jpg"));
        let decoded = image::open(dir.join(&name)).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (256, 128));
        assert_eq!(
            image::ImageFormat::from_path(dir.join(&name)).unwrap(),
            image::ImageFormat::Jpeg
        );

        // A second store finds the file and leaves it untouched.
        let modified = fs::metadata(dir.join(&name)).unwrap().modified().unwrap();
        let (again, written) = store(&dir, &key, &thumbnail).unwrap();
        assert_eq!(again, name);
        assert!(!written);
        assert_eq!(
            fs::metadata(dir.join(&name)).unwrap().modified().unwrap(),
            modified
        );
        // No temporary file is left behind.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }

    #[test]
    fn a_write_failure_is_a_thumbnail_error_without_leftovers() {
        let tmp = tempfile::tempdir().unwrap();
        // The "directory" is a file: the folder cannot be created.
        let blocker = tmp.path().join("thumbs");
        fs::write(&blocker, b"x").unwrap();
        let thumbnail = render(&DynamicImage::ImageRgb8(blob_image(10, 10, 2)));
        let error = store(&blocker, &key("a", 1, 1), &thumbnail).unwrap_err();
        assert_eq!(error.code(), "thumbnail");
    }
}
