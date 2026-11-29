//! Opens an image with limits and applies its EXIF orientation.
//!
//! The file is opened read only and read once: the EXIF block first, then the pixels. The image
//! is decoded in memory one at a time per worker and dropped by the caller as soon as its
//! thumbnail exists.
//!
//! **Rule: every bulk decode path goes through [`decode_with`] / [`open_with`]**, which ask the
//! caller for admission (a [`MemoryLimiter`](super::memory::MemoryLimiter) permit) once the
//! header is read and before any pixel is decoded, and hand the admission back with the image so
//! that the caller keeps it until the full-size buffers are dropped. [`decode`] does not limit
//! anything and is meant for one image at a time (tests).

use std::fs::File;
use std::io::{BufRead, BufReader, Seek};
use std::path::Path;

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};

use super::error::ImageError;
use super::exif::{self, ExifInfo};
use super::memory::estimate_decode_cost;

/// Images with more pixels than this (100 megapixels, which still covers large panoramas) are
/// refused (an error is recorded) instead of risking an out-of-memory abort (with
/// `panic = "abort"`). Together with the memory limiter (the concurrent decodes share a budget,
/// see [`memory`](super::memory)) it bounds the memory of a run.
pub const MAX_PIXELS: u64 = 100_000_000;

/// Upper bound of the memory a decoder may allocate.
const MAX_ALLOC_BYTES: u64 = 1 << 30;

/// The supported formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceFormat {
    Jpeg,
    Png,
    WebP,
    Tiff,
}

impl SourceFormat {
    fn from_image_format(format: ImageFormat) -> Option<Self> {
        match format {
            ImageFormat::Jpeg => Some(Self::Jpeg),
            ImageFormat::Png => Some(Self::Png),
            ImageFormat::WebP => Some(Self::WebP),
            ImageFormat::Tiff => Some(Self::Tiff),
            _ => None,
        }
    }

    /// The name stored in the index: `jpeg`, `png`, `webp` or `tiff`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Jpeg => "jpeg",
            Self::Png => "png",
            Self::WebP => "webp",
            Self::Tiff => "tiff",
        }
    }
}

/// An image read from a file.
#[derive(Debug)]
pub struct Decoded {
    /// The pixels, with the EXIF orientation applied (what the user sees).
    pub image: DynamicImage,
    pub format: SourceFormat,
    pub exif: ExifInfo,
}

/// Opens the file and decodes it like [`decode_with`] (limit: [`MAX_PIXELS`]).
pub fn open_with<G>(
    path: &Path,
    admit: impl FnOnce(u64) -> Option<G>,
) -> Result<Option<(Decoded, G)>, ImageError> {
    let file = File::open(path).map_err(|error| ImageError::Io(error.to_string()))?;
    decode_with(BufReader::new(file), MAX_PIXELS, admit)
}

/// Decodes without asking for any admission, see [`decode_with`]. Not for bulk work.
pub fn decode<R: BufRead + Seek>(reader: R, max_pixels: u64) -> Result<Decoded, ImageError> {
    let admitted = decode_with(reader, max_pixels, |_| Some(()))?;
    Ok(admitted.expect("the admission always succeeds").0)
}

/// Reads the EXIF block, then decodes the pixels and applies the orientation. The format comes
/// from the content, not from the file name. Images over `max_pixels` are refused before their
/// pixels are decoded.
///
/// Once the header is read (and before the pixels are), `admit` is called with the estimated peak
/// memory of the decode in bytes ([`estimate_decode_cost`]). It returns the admission to hold
/// until the image is dropped, which is returned with the image, or `None` to give up (the run
/// is cancelled): `Ok(None)` is returned and nothing is decoded.
pub fn decode_with<R: BufRead + Seek, G>(
    mut reader: R,
    max_pixels: u64,
    admit: impl FnOnce(u64) -> Option<G>,
) -> Result<Option<(Decoded, G)>, ImageError> {
    let exif = exif::read(&mut reader);
    reader
        .rewind()
        .map_err(|error| ImageError::Io(error.to_string()))?;

    let mut image_reader = ImageReader::new(reader)
        .with_guessed_format()
        .map_err(|error| ImageError::Io(error.to_string()))?;
    let format = match image_reader.format() {
        None => {
            return Err(ImageError::UnsupportedFormat(
                "unrecognised image format".to_string(),
            ));
        }
        Some(found) => SourceFormat::from_image_format(found).ok_or_else(|| {
            ImageError::UnsupportedFormat(format!("{found:?} images are not supported"))
        })?,
    };
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_ALLOC_BYTES);
    image_reader.limits(limits);

    let decoder = image_reader.into_decoder().map_err(map_image_error)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > max_pixels {
        return Err(ImageError::TooLarge { width, height });
    }
    let cost = estimate_decode_cost(width, height, decoder.color_type().bytes_per_pixel());
    let Some(admission) = admit(cost) else {
        return Ok(None);
    };
    let mut image = DynamicImage::from_decoder(decoder).map_err(map_image_error)?;
    if let Some(orientation) = exif.orientation.and_then(Orientation::from_exif) {
        image.apply_orientation(orientation);
    }
    Ok(Some((
        Decoded {
            image,
            format,
            exif,
        },
        admission,
    )))
}

fn map_image_error(error: image::ImageError) -> ImageError {
    match error {
        image::ImageError::IoError(error) => ImageError::Io(error.to_string()),
        image::ImageError::Unsupported(error) => ImageError::UnsupportedFormat(error.to_string()),
        other => ImageError::Decode(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::library::testutil::{
        ExifSpec, blob_image, jpeg_bytes, jpeg_bytes_with_exif, png_bytes,
    };

    fn decode_bytes(bytes: Vec<u8>) -> Result<Decoded, ImageError> {
        decode(Cursor::new(bytes), MAX_PIXELS)
    }

    #[test]
    fn decodes_the_supported_formats() {
        let image = blob_image(40, 30, 3);
        let jpeg = decode_bytes(jpeg_bytes(&image, 90)).unwrap();
        assert_eq!(jpeg.format, SourceFormat::Jpeg);
        assert_eq!((jpeg.image.width(), jpeg.image.height()), (40, 30));
        let png = decode_bytes(png_bytes(&image)).unwrap();
        assert_eq!(png.format, SourceFormat::Png);
        assert_eq!(png.format.name(), "png");
    }

    #[test]
    fn applies_the_exif_orientation() {
        let bytes = jpeg_bytes_with_exif(
            40,
            20,
            &ExifSpec {
                orientation: Some(6),
                ..ExifSpec::default()
            },
        );
        let decoded = decode_bytes(bytes).unwrap();
        assert_eq!(decoded.exif.orientation, Some(6));
        assert_eq!((decoded.image.width(), decoded.image.height()), (20, 40));
    }

    #[test]
    fn refuses_unknown_and_unsupported_content() {
        let error = decode_bytes(b"hello, this is not an image".to_vec()).unwrap_err();
        assert_eq!(error.code(), "unsupported_format");
        // A GIF header: recognised, but the format is not supported.
        let error = decode_bytes(b"GIF89a\x01\x00\x01\x00\x00\x00\x00;".to_vec()).unwrap_err();
        assert_eq!(error.code(), "unsupported_format");
    }

    #[test]
    fn a_truncated_image_is_a_decode_error() {
        let mut bytes = png_bytes(&blob_image(64, 64, 1));
        bytes.truncate(bytes.len() / 2);
        let error = decode_bytes(bytes).unwrap_err();
        assert!(matches!(error.code(), "decode" | "io"), "{error:?}");
    }

    #[test]
    fn refuses_images_over_the_pixel_limit_before_decoding() {
        let bytes = jpeg_bytes(&blob_image(40, 30, 1), 90);
        let error = decode(Cursor::new(bytes), 1000).unwrap_err();
        assert_eq!(
            error,
            ImageError::TooLarge {
                width: 40,
                height: 30
            }
        );
    }

    /// A PNG that is only a signature, an IHDR chunk announcing `width` x `height` pixels and an empty
    /// IDAT chunk: enough for the size check, which happens before any pixel is decoded.
    fn png_header_only(width: u32, height: u32) -> Vec<u8> {
        fn crc32(bytes: &[u8]) -> u32 {
            let mut crc = !0u32;
            for byte in bytes {
                crc ^= u32::from(*byte);
                for _ in 0..8 {
                    crc = if crc & 1 == 1 {
                        (crc >> 1) ^ 0xEDB8_8320
                    } else {
                        crc >> 1
                    };
                }
            }
            !crc
        }
        fn chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
            let mut body = name.to_vec();
            body.extend_from_slice(data);
            let mut out = (data.len() as u32).to_be_bytes().to_vec();
            out.extend_from_slice(&body);
            out.extend_from_slice(&crc32(&body).to_be_bytes());
            out
        }
        let mut header = Vec::new();
        header.extend_from_slice(&width.to_be_bytes());
        header.extend_from_slice(&height.to_be_bytes());
        header.extend_from_slice(&[8, 2, 0, 0, 0]); // 8 bits, RGB, no interlace
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        bytes.extend(chunk(b"IHDR", &header));
        bytes.extend(chunk(b"IDAT", &[]));
        bytes
    }

    #[test]
    fn the_pixel_limit_is_100_megapixels() {
        assert_eq!(MAX_PIXELS, 100_000_000);
        // 12000 x 9000 is 108 megapixels: refused before decoding.
        let error = decode_bytes(png_header_only(12_000, 9_000)).unwrap_err();
        assert_eq!(
            error,
            ImageError::TooLarge {
                width: 12_000,
                height: 9_000
            }
        );
        // 10000 x 10000 is exactly the limit: accepted by the size check (the missing pixel data
        // then makes the decoding itself fail, which is a different error).
        let error = decode_bytes(png_header_only(10_000, 10_000)).unwrap_err();
        assert!(!matches!(error, ImageError::TooLarge { .. }), "{error:?}");
    }

    #[test]
    fn asks_for_the_estimated_cost_once_the_header_is_read() {
        let bytes = jpeg_bytes(&blob_image(40, 30, 3), 90);
        let mut asked = Vec::new();
        let (decoded, admission) = decode_with(Cursor::new(bytes), MAX_PIXELS, |cost| {
            asked.push(cost);
            Some("held")
        })
        .unwrap()
        .expect("admitted");
        // 40 x 30 pixels, 3 bytes per pixel, 2 copies.
        assert_eq!(asked, [7200]);
        assert_eq!(admission, "held");
        assert_eq!((decoded.image.width(), decoded.image.height()), (40, 30));

        // The cost comes from the header, before any pixel is decoded: this PNG has no pixel
        // data, so decoding it fails, but the cost was asked first.
        let mut asked = Vec::new();
        let error = decode_with(
            Cursor::new(png_header_only(10_000, 10_000)),
            MAX_PIXELS,
            |cost| {
                asked.push(cost);
                Some(())
            },
        )
        .unwrap_err();
        assert!(!matches!(error, ImageError::TooLarge { .. }), "{error:?}");
        assert_eq!(asked, [10_000 * 10_000 * 3 * 2]);
    }

    #[test]
    fn nothing_is_decoded_when_the_admission_is_declined() {
        let bytes = png_header_only(10_000, 10_000);
        // Declining returns `Ok(None)`, without the decoding error the missing pixels would
        // cause.
        let declined = decode_with(Cursor::new(bytes), MAX_PIXELS, |_| None::<()>).unwrap();
        assert!(declined.is_none());
    }

    #[test]
    fn the_pixel_limit_is_checked_before_the_admission() {
        let mut asked = false;
        let error = decode_with(
            Cursor::new(png_header_only(12_000, 9_000)),
            MAX_PIXELS,
            |_| {
                asked = true;
                Some(())
            },
        )
        .unwrap_err();
        assert!(matches!(error, ImageError::TooLarge { .. }));
        assert!(!asked);
    }

    #[test]
    fn a_missing_file_is_an_io_error() {
        let tmp = tempfile::tempdir().unwrap();
        let error = open_with(&tmp.path().join("nope.jpg"), |_| Some(())).unwrap_err();
        assert_eq!(error.code(), "io");
    }
}
