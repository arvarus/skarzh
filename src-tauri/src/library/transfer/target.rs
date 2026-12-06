//! Where an image goes in the destination: the path template applied to the image, and the
//! checks of the destination folder.
//!
//! Nothing here writes, except [`Destination::ensure_dir`], which [`transfer`](super::transfer)
//! calls just before it writes a file (the plan never creates a folder, not even the output
//! folder).
//!
//! # The path of an image
//!
//! The session's template (see [`template`](crate::session::template)) is rendered with:
//!
//! - `{year}`, `{month}`, `{day}`: the day of the **date taken** (the first ten characters of the
//!   EXIF date the index holds, the camera's local day). An image without a usable date takes
//!   the day of the **modification time of the file**, in UTC (the plan flags it,
//!   `dateFallback`);
//! - `{camera}`: make and model on one line, without repeating the make when the model starts
//!   with it (what the details panel shows); empty gives `unknown-camera` (the template's rule);
//! - `{original_folder}`: the name of the folder that holds the file (resolved), empty for a
//!   file at the root of a drive (the segment then becomes `_`, the template's rule);
//! - `{filename}`: the file name.
//!
//! Every value is sanitised by the template (characters invalid on Windows become `_`, trailing
//! dots and spaces go, reserved names get a `_` prefix); on top of that every rendered segment
//! must be a plain name (never `.`/`..`, a separator, a drive or a root), whatever the metadata
//! holds, else the image is refused as `outside_output_folder`. A cluster has no token: each
//! image is placed on its own.
//!
//! # The destination folder
//!
//! [`Destination::resolve`] resolves the output folder like the session does
//! ([`paths::resolve`]: links followed on the part that exists), and refuses it when it overlaps an
//! input folder (the session refuses that too: this is the second line of defence, since nothing
//! may be written in an input folder) or when it exists and is not a folder. Below it,
//! [`Destination::inspect`] walks the folders of the target **without following anything**: a
//! symbolic link or a junction on the way is `outside_output_folder` (it could lead anywhere), a
//! file where a folder is needed is `output_not_a_directory`. [`Destination::ensure_dir`]
//! creates the missing folders one by one and checks the result is still under the output folder.
//! As for the Recycle Bin move, check and use are not atomic: a process that can write in the
//! output folder could swap a folder for a junction in between; it already has the rights of the
//! user, and the transfer never deletes or overwrites anything there, so the window is accepted.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::SystemTime;

use time::{Date, Month, OffsetDateTime};

use super::Config;
use crate::library::index::ImageRecord;
use crate::session::paths;
use crate::session::template::{PathTemplate, TemplateSample};

/// What the template makes of one image: the folders below the output folder and the file name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rendered {
    pub dirs: Vec<String>,
    pub name: String,
    /// The date came from the modification time of the file, not from the metadata of the image.
    pub date_fallback: bool,
}

/// Renders `template` for the image of `record`, whose file is `file_name` in the folder
/// `folder_name` and was last modified at `modified`. `Err` is a stable code.
pub(crate) fn render(
    template: &PathTemplate,
    record: &ImageRecord,
    file_name: &str,
    folder_name: &str,
    modified: SystemTime,
) -> Result<Rendered, &'static str> {
    let (date, date_fallback) = match record.data.date_taken.as_deref().and_then(day_of_text) {
        Some(date) => (date, false),
        None => (day_of_time(modified).ok_or("io")?, true),
    };
    let sample = TemplateSample {
        year: date.year() as u32,
        month: u8::from(date.month()) as u32,
        day: u32::from(date.day()),
        camera: camera_text(
            record.data.camera_make.as_deref(),
            record.data.camera_model.as_deref(),
        ),
        original_folder: folder_name.to_string(),
        filename: file_name.to_string(),
    };
    let relative = template.render(&sample);
    let mut segments: Vec<String> = relative.split('/').map(str::to_string).collect();
    let name = segments.pop().unwrap_or_default();
    if !segments
        .iter()
        .chain([&name])
        .all(|part| is_plain_name(part))
    {
        return Err("outside_output_folder");
    }
    Ok(Rendered {
        dirs: segments,
        name,
        date_fallback,
    })
}

/// A path segment that is one ordinary name: not empty, not `.` or `..`, no separator, drive or
/// root, no character Windows refuses in a name.
fn is_plain_name(part: &str) -> bool {
    if part.is_empty()
        || part
            .chars()
            .any(|c| c.is_control() || "<>:\"|?*/\\".contains(c))
    {
        return false;
    }
    let mut components = Path::new(part).components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// The calendar day written at the start of an EXIF date (`2024-07-14T10:30:05`), `None` when it
/// is not a real day of the years 1 to 9999.
fn day_of_text(text: &str) -> Option<Date> {
    let day = text.get(..10)?.as_bytes();
    let digits = |range: std::ops::Range<usize>| -> Option<u32> {
        let part = day.get(range)?;
        part.iter()
            .all(u8::is_ascii_digit)
            .then(|| part.iter().fold(0, |n, d| n * 10 + u32::from(d - b'0')))
    };
    if day[4] != b'-' || day[7] != b'-' {
        return None;
    }
    let (year, month, day) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    let month = Month::try_from(u8::try_from(month).ok()?).ok()?;
    if year == 0 {
        return None;
    }
    Date::from_calendar_date(i32::try_from(year).ok()?, month, u8::try_from(day).ok()?).ok()
}

/// The UTC day of a time, `None` outside the years 1 to 9999.
fn day_of_time(time: SystemTime) -> Option<Date> {
    let date = OffsetDateTime::from(time).date();
    (1..=9999).contains(&date.year()).then_some(date)
}

/// Make and model on one line, without repeating the make when the model starts with it.
fn camera_text(make: Option<&str>, model: Option<&str>) -> String {
    let parts: Vec<&str> = [make, model]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    match parts.as_slice() {
        [make, model] if model.to_lowercase().starts_with(&make.to_lowercase()) => {
            (*model).to_string()
        }
        parts => parts.join(" "),
    }
}

/// The names `name` can be kept under next to itself: `IMG_0042 (1).jpg`, `IMG_0042 (2).jpg`...
/// (the number goes before the last extension; a name with none, or only a leading dot, gets it
/// at the end). Never `name` itself.
pub(crate) fn alternatives(name: &str) -> impl Iterator<Item = String> {
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if dot > 0 => (name[..dot].to_string(), name[dot..].to_string()),
        _ => (name.to_string(), String::new()),
    };
    (1..=super::MAX_ALTERNATIVES).map(move |n| format!("{stem} ({n}){extension}"))
}

/// The output folder, resolved and checked (see the module doc).
#[derive(Debug, Clone)]
pub(crate) struct Destination {
    /// Where the operations happen: the resolved path.
    real: PathBuf,
    /// The path the user knows (as configured, `.` and `..` settled): what the answers show.
    shown: PathBuf,
}

/// What [`Destination::inspect`] finds of the folders of a target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Folder {
    /// The folder exists (the resolved path).
    Exists(PathBuf),
    /// The folder, or one of its parents, does not exist yet: nothing can be in it.
    Missing,
}

impl Destination {
    /// Resolves and checks the output folder of `config`; `Err` is the code that every image
    /// gets.
    pub(crate) fn resolve(config: &Config, inputs: &[PathBuf]) -> Result<Self, &'static str> {
        let real = paths::resolve(&config.output_folder);
        if inputs.iter().any(|input| paths::overlaps(&real, input)) {
            return Err("outside_output_folder");
        }
        match fs::metadata(&real) {
            Ok(metadata) if !metadata.is_dir() => return Err("output_not_a_directory"),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(super::io_code(&error)),
        }
        Ok(Self {
            real,
            shown: paths::lexical_normalize(&config.output_folder),
        })
    }

    /// The target as the user knows it: the output folder as configured, the folders, the name.
    pub(crate) fn shown(&self, dirs: &[String], name: &str) -> PathBuf {
        let mut path = self.shown.clone();
        path.extend(dirs);
        path.push(name);
        path
    }

    /// Looks at the folders of a target without creating anything or following a link.
    pub(crate) fn inspect(&self, dirs: &[String]) -> Result<Folder, &'static str> {
        let mut current = self.real.clone();
        // The output folder itself may not exist yet.
        match fs::symlink_metadata(&current) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Folder::Missing),
            Err(error) => return Err(super::io_code(&error)),
        }
        for dir in dirs {
            current.push(dir);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err("outside_output_folder");
                }
                Ok(metadata) if !metadata.is_dir() => return Err("output_not_a_directory"),
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Ok(Folder::Missing);
                }
                Err(error) => return Err(super::io_code(&error)),
            }
        }
        Ok(Folder::Exists(current))
    }

    /// Creates the missing folders of a target (the output folder too) and returns the resolved
    /// folder the file goes in. The result is checked to be under the output folder.
    pub(crate) fn ensure_dir(&self, dirs: &[String]) -> Result<PathBuf, &'static str> {
        if let Err(error) = fs::create_dir_all(&self.real) {
            return Err(create_code(&error));
        }
        let mut current = self.real.clone();
        for dir in dirs {
            current.push(dir);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err("outside_output_folder");
                }
                Ok(metadata) if !metadata.is_dir() => return Err("output_not_a_directory"),
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    match fs::create_dir(&current) {
                        Ok(()) => {}
                        // Created meanwhile by someone else: look at what it is.
                        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                            let metadata = fs::symlink_metadata(&current)
                                .map_err(|error| super::io_code(&error))?;
                            if metadata.file_type().is_symlink() {
                                return Err("outside_output_folder");
                            }
                            if !metadata.is_dir() {
                                return Err("output_not_a_directory");
                            }
                        }
                        Err(error) => return Err(create_code(&error)),
                    }
                }
                Err(error) => return Err(super::io_code(&error)),
            }
        }
        // Whatever the path looked like, the folder the file will go in is under the output
        // folder once the file system has resolved it, and not in an input folder.
        let resolved = fs::canonicalize(&current).map_err(|error| super::io_code(&error))?;
        let output = fs::canonicalize(&self.real).map_err(|error| super::io_code(&error))?;
        if !paths::is_within(&resolved, &output) {
            return Err("outside_output_folder");
        }
        Ok(resolved)
    }
}

/// The code of a failure to create a folder of the destination: a full disk is its own code, the
/// rest is the output folder that could not be created.
fn create_code(error: &io::Error) -> &'static str {
    match super::io_code(error) {
        "disk_full" => "disk_full",
        "copy_permission_denied" => "copy_permission_denied",
        _ => "output_create_failed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::index::ImageData;
    use crate::session::template;

    fn record(date_taken: Option<&str>, make: Option<&str>, model: Option<&str>) -> ImageRecord {
        ImageRecord {
            id: 1,
            data: ImageData {
                path: r"C:\photos\IMG_0042.jpg".into(),
                date_taken: date_taken.map(str::to_string),
                camera_make: make.map(str::to_string),
                camera_model: model.map(str::to_string),
                ..ImageData::default()
            },
            scanned_at: String::new(),
            cluster_id: None,
            cluster_name: None,
        }
    }

    fn render_with(template_text: &str, record: &ImageRecord) -> Result<Rendered, &'static str> {
        let template = template::validate(template_text).unwrap();
        // 2021-03-04T05:06:07Z
        let modified = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_614_834_367);
        render(&template, record, "IMG_0042.jpg", "Holidays", modified)
    }

    #[test]
    fn every_token_is_filled_from_the_image() {
        let record = record(
            Some("2024-07-14T10:30:05"),
            Some("Canon"),
            Some("Canon EOS R6"),
        );
        let rendered = render_with(
            "{year}/{month}/{day}/{camera}/{original_folder}/{filename}",
            &record,
        )
        .unwrap();
        assert_eq!(
            rendered.dirs,
            ["2024", "07", "14", "Canon EOS R6", "Holidays"]
        );
        assert_eq!(rendered.name, "IMG_0042.jpg");
        assert!(!rendered.date_fallback);
    }

    #[test]
    fn an_image_without_a_usable_date_takes_the_day_the_file_was_modified() {
        for date in [
            None,
            Some(""),
            Some("garbage!!!"),
            Some("2024-13-01T00:00:00"),
            Some("2024-02-30T00:00:00"),
            Some("0000-01-01T00:00:00"),
            Some("2024/07/14"),
            Some("20é4-07-14"),
        ] {
            let rendered =
                render_with("{year}-{month}-{day}/{filename}", &record(date, None, None)).unwrap();
            assert_eq!(rendered.dirs, ["2021-03-04"], "{date:?}");
            assert!(rendered.date_fallback, "{date:?}");
        }
    }

    #[test]
    fn the_camera_joins_make_and_model_and_falls_back_to_the_templates_name() {
        for (make, model, expected) in [
            (Some("Canon"), Some("EOS R6"), "Canon EOS R6"),
            (Some("Canon"), Some("canon EOS R6"), "canon EOS R6"),
            (None, Some("Pixel 8"), "Pixel 8"),
            (Some(" Nikon "), None, "Nikon"),
            (None, None, "unknown-camera"),
            (Some("  "), Some(""), "unknown-camera"),
            (Some("A/B"), Some("C:D"), "A_B C_D"),
        ] {
            let rendered = render_with(
                "{camera}/{filename}",
                &record(Some("2024-07-14T10:30:05"), make, model),
            )
            .unwrap();
            assert_eq!(rendered.dirs, [expected], "{make:?} {model:?}");
        }
    }

    #[test]
    fn a_missing_folder_name_and_hostile_values_still_give_plain_names() {
        let template =
            template::validate("{original_folder}/x{original_folder}/{filename}").unwrap();
        let modified = SystemTime::UNIX_EPOCH;
        let record = record(Some("2024-07-14T10:30:05"), None, None);
        let rendered = render(&template, &record, "..", "", modified).unwrap();
        assert_eq!(rendered.dirs, ["_", "x"]);
        // A file name made only of dots, spaces or a reserved name stays a plain name.
        assert_eq!(rendered.name, "_");
        let rendered = render(&template, &record, "con.jpg", "..", modified).unwrap();
        assert_eq!(rendered.dirs, ["_", "x"]);
        assert_eq!(rendered.name, "_con.jpg");
        let rendered = render(&template, &record, "a<b>.jpg", "C:", modified).unwrap();
        assert_eq!(rendered.name, "a_b_.jpg");
        assert_eq!(rendered.dirs, ["C_", "xC_"]);
    }

    #[test]
    fn plain_names_are_checked_whatever_the_template_produced() {
        for bad in ["", ".", "..", "a/b", "a\\b", "C:", "a:b", "x\0", "a*"] {
            assert!(!is_plain_name(bad), "{bad:?}");
        }
        for good in ["a", "a b", "IMG_1.jpg", "..a", "a..b", "é"] {
            assert!(is_plain_name(good), "{good:?}");
        }
    }

    #[test]
    fn alternatives_number_the_name_before_its_extension() {
        let first: Vec<String> = alternatives("IMG_0042.jpg").take(3).collect();
        assert_eq!(
            first,
            ["IMG_0042 (1).jpg", "IMG_0042 (2).jpg", "IMG_0042 (3).jpg"]
        );
        assert_eq!(
            alternatives("a.tar.gz").next().as_deref(),
            Some("a.tar (1).gz")
        );
        assert_eq!(alternatives("README").next().as_deref(), Some("README (1)"));
        assert_eq!(
            alternatives(".hidden").next().as_deref(),
            Some(".hidden (1)")
        );
        assert_eq!(
            alternatives("x.jpg").count(),
            super::super::MAX_ALTERNATIVES as usize
        );
    }

    #[test]
    fn the_calendar_is_checked() {
        assert!(day_of_text("2024-02-29T00:00:00").is_some());
        assert!(day_of_text("2023-02-29").is_none());
        assert!(day_of_text("2024-07-14").is_some());
        assert!(day_of_text("2024-07-1").is_none());
        assert!(day_of_text("2024-00-10").is_none());
    }
}
