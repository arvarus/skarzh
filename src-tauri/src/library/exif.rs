//! Reads the EXIF fields the application needs: date taken, camera make and model, orientation.
//!
//! Reading is tolerant: an image without EXIF, with a truncated or garbage EXIF block, or with a
//! field of the wrong type simply leaves the corresponding fields at `None`. GPS data is not read.

use std::io::{BufRead, Seek};

use exif::{In, Tag, Value};
use time::{Date, Month};

/// The EXIF fields kept in the index.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExifInfo {
    /// When the photo was taken, as written by the camera: `YYYY-MM-DDTHH:MM:SS`, followed by the
    /// UTC offset (`+02:00`) when the file has one. Without an offset it is the camera's local
    /// time, which is what a folder organised by date wants.
    pub date_taken: Option<String>,
    /// `Make` (for example `Canon`), trimmed.
    pub camera_make: Option<String>,
    /// `Model` (for example `Canon EOS R6`), trimmed.
    pub camera_model: Option<String>,
    /// EXIF orientation, 1 to 8 (1 is upright).
    pub orientation: Option<u8>,
}

impl ExifInfo {
    /// A display name for the camera: the model, prefixed by the make unless the model already
    /// starts with it (`Canon` + `Canon EOS R6` gives `Canon EOS R6`).
    pub fn camera_label(&self) -> Option<String> {
        match (self.camera_make.as_deref(), self.camera_model.as_deref()) {
            (Some(make), Some(model)) => {
                if model.to_lowercase().starts_with(&make.to_lowercase()) {
                    Some(model.to_string())
                } else {
                    Some(format!("{make} {model}"))
                }
            }
            (Some(only), None) | (None, Some(only)) => Some(only.to_string()),
            (None, None) => None,
        }
    }
}

/// Reads the EXIF block of an image file (JPEG, PNG, WebP or TIFF container) from the start of
/// the reader. Never fails: what cannot be read is `None`.
pub fn read<R: BufRead + Seek>(reader: &mut R) -> ExifInfo {
    match exif::Reader::new().read_from_container(reader) {
        Ok(exif) => ExifInfo {
            date_taken: date_taken(&exif),
            camera_make: text_field(&exif, Tag::Make),
            camera_model: text_field(&exif, Tag::Model),
            orientation: orientation(&exif),
        },
        Err(_) => ExifInfo::default(),
    }
}

fn text_field(exif: &exif::Exif, tag: Tag) -> Option<String> {
    let field = exif.get_field(tag, In::PRIMARY)?;
    let Value::Ascii(values) = &field.value else {
        return None;
    };
    let bytes = values.first()?;
    let text = String::from_utf8_lossy(bytes);
    let text = text
        .trim_matches(|c: char| c.is_whitespace() || c.is_control() || c == '\u{fffd}')
        .to_string();
    (!text.is_empty()).then_some(text)
}

fn orientation(exif: &exif::Exif) -> Option<u8> {
    let field = exif.get_field(Tag::Orientation, In::PRIMARY)?;
    let value = field.value.get_uint(0)?;
    u8::try_from(value).ok().filter(|v| (1..=8).contains(v))
}

fn ascii_bytes(exif: &exif::Exif, tag: Tag) -> Option<&[u8]> {
    match &exif.get_field(tag, In::PRIMARY)?.value {
        Value::Ascii(values) => values.first().map(Vec::as_slice),
        _ => None,
    }
}

fn date_taken(exif: &exif::Exif) -> Option<String> {
    let (date_tag, offset_tag) = [
        (Tag::DateTimeOriginal, Tag::OffsetTimeOriginal),
        (Tag::DateTimeDigitized, Tag::OffsetTimeDigitized),
        (Tag::DateTime, Tag::OffsetTime),
    ]
    .into_iter()
    .find(|(date_tag, _)| {
        ascii_bytes(exif, *date_tag).is_some_and(|bytes| parse_date(bytes).is_some())
    })?;
    let mut date = parse_date(ascii_bytes(exif, date_tag)?)?;
    if let Some(bytes) = ascii_bytes(exif, offset_tag) {
        let _ = date.parse_offset(bytes);
    }
    Some(format_date(&date))
}

/// Parses and validates an EXIF date (`2024:07:14 10:30:00`).
fn parse_date(bytes: &[u8]) -> Option<exif::DateTime> {
    let date = exif::DateTime::from_ascii(bytes).ok()?;
    let month = Month::try_from(date.month).ok()?;
    Date::from_calendar_date(i32::from(date.year), month, date.day).ok()?;
    (date.year >= 1 && date.hour < 24 && date.minute < 60 && date.second < 60).then_some(date)
}

fn format_date(date: &exif::DateTime) -> String {
    let mut text = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}",
        date.year, date.month, date.day, date.hour, date.minute, date.second
    );
    if let Some(offset) = date.offset {
        let sign = if offset < 0 { '-' } else { '+' };
        let minutes = offset.unsigned_abs();
        text.push_str(&format!("{sign}{:02}:{:02}", minutes / 60, minutes % 60));
    }
    text
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::library::testutil::{ExifSpec, jpeg_bytes_with_exif, plain_jpeg_bytes};

    fn read_bytes(bytes: Vec<u8>) -> ExifInfo {
        read(&mut Cursor::new(bytes))
    }

    #[test]
    fn reads_date_camera_and_orientation() {
        let info = read_bytes(jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                make: Some("Canon"),
                model: Some("Canon EOS R6"),
                date_original: Some("2024:07:14 10:30:05"),
                orientation: Some(6),
                ..ExifSpec::default()
            },
        ));
        assert_eq!(info.date_taken.as_deref(), Some("2024-07-14T10:30:05"));
        assert_eq!(info.camera_make.as_deref(), Some("Canon"));
        assert_eq!(info.camera_model.as_deref(), Some("Canon EOS R6"));
        assert_eq!(info.orientation, Some(6));
        assert_eq!(info.camera_label().as_deref(), Some("Canon EOS R6"));
    }

    #[test]
    fn appends_the_offset_when_the_file_has_one() {
        let info = read_bytes(jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                date_original: Some("2024:07:14 10:30:05"),
                offset_original: Some("-03:30"),
                ..ExifSpec::default()
            },
        ));
        assert_eq!(
            info.date_taken.as_deref(),
            Some("2024-07-14T10:30:05-03:30")
        );
    }

    #[test]
    fn falls_back_to_the_digitized_then_the_modification_date() {
        let digitized = read_bytes(jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                date_digitized: Some("2023:01:02 03:04:05"),
                date_modified: Some("2020:01:01 00:00:00"),
                ..ExifSpec::default()
            },
        ));
        assert_eq!(digitized.date_taken.as_deref(), Some("2023-01-02T03:04:05"));
        let modified = read_bytes(jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                date_modified: Some("2020:01:01 00:00:00"),
                ..ExifSpec::default()
            },
        ));
        assert_eq!(modified.date_taken.as_deref(), Some("2020-01-01T00:00:00"));
    }

    #[test]
    fn an_invalid_original_date_falls_back_to_a_valid_one() {
        let info = read_bytes(jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                date_original: Some("0000:00:00 00:00:00"),
                date_digitized: Some("2023:02:30 03:04:05"),
                date_modified: Some("2020:03:04 05:06:07"),
                ..ExifSpec::default()
            },
        ));
        assert_eq!(info.date_taken.as_deref(), Some("2020-03-04T05:06:07"));
    }

    #[test]
    fn make_is_not_repeated_in_the_label_and_is_kept_when_alone() {
        let info = ExifInfo {
            camera_make: Some("NIKON".into()),
            camera_model: Some("D750".into()),
            ..ExifInfo::default()
        };
        assert_eq!(info.camera_label().as_deref(), Some("NIKON D750"));
        let only_make = ExifInfo {
            camera_make: Some("Sony".into()),
            ..ExifInfo::default()
        };
        assert_eq!(only_make.camera_label().as_deref(), Some("Sony"));
        assert_eq!(ExifInfo::default().camera_label(), None);
    }

    #[test]
    fn ignores_padding_and_blank_values_and_bad_orientation() {
        let info = read_bytes(jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                make: Some("  "),
                model: Some("Pixel 8 \u{0}"),
                orientation: Some(9),
                ..ExifSpec::default()
            },
        ));
        assert_eq!(info.camera_make, None);
        assert_eq!(info.camera_model.as_deref(), Some("Pixel 8"));
        assert_eq!(info.orientation, None);
    }

    #[test]
    fn an_image_without_exif_gives_empty_info() {
        assert_eq!(read_bytes(plain_jpeg_bytes(8, 8)), ExifInfo::default());
    }

    #[test]
    fn garbage_is_not_an_error() {
        assert_eq!(read_bytes(Vec::new()), ExifInfo::default());
        assert_eq!(
            read_bytes(b"not an image at all".to_vec()),
            ExifInfo::default()
        );
        // A JPEG whose APP1 segment claims to be EXIF but holds noise.
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x10];
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&[0xAB; 8]);
        jpeg.extend_from_slice(&[0xFF, 0xD9]);
        assert_eq!(read_bytes(jpeg), ExifInfo::default());
    }

    #[test]
    fn truncated_exif_is_not_an_error() {
        let full = jpeg_bytes_with_exif(
            8,
            8,
            &ExifSpec {
                make: Some("Canon"),
                orientation: Some(3),
                ..ExifSpec::default()
            },
        );
        for cut in [4, 12, 20, 30, 45] {
            let _ = read_bytes(full[..cut.min(full.len())].to_vec());
        }
    }
}
