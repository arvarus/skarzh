//! Walks the input folders and lists the supported image files.
//!
//! The walk is read only. Symbolic links and junctions (name-surrogate reparse points) are
//! skipped, files and folders alike, so that a loop or a link pointing outside the inputs is
//! never followed. Other reparse points (OneDrive placeholders for example) are regular files for
//! this module. A folder or a file that cannot be read is reported as a [`ScanWarning`], never as
//! an error: the walk goes on.
//!
//! The system folders of a drive ([`SYSTEM_FOLDER_NAMES`]: `$RECYCLE.BIN`, `RECYCLER`,
//! `System Volume Information`, case-insensitive) are never entered below the root, so that an
//! input folder that is a drive root does not index the files already in the Recycle Bin, and
//! does not report the folder the user cannot read as a warning.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::Metadata;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use walkdir::WalkDir;

use super::CancelToken;

/// Extensions (lower case, without the dot) of the supported formats.
pub const SUPPORTED_EXTENSIONS: [&str; 6] = ["jpg", "jpeg", "png", "webp", "tif", "tiff"];

/// Names (compared case-insensitively) of the folders at the root of a drive that belong to the
/// system: the Recycle Bin (current and old name) and the volume metadata. The scan does not enter
/// them and `library::deletion` refuses any file below one.
pub const SYSTEM_FOLDER_NAMES: [&str; 3] =
    ["$RECYCLE.BIN", "RECYCLER", "System Volume Information"];

/// Tells whether a file or folder name is one of the [`SYSTEM_FOLDER_NAMES`] (case-insensitive).
pub fn is_system_folder_name(name: &OsStr) -> bool {
    name.to_str().is_some_and(|name| {
        SYSTEM_FOLDER_NAMES
            .iter()
            .any(|system| system.eq_ignore_ascii_case(name))
    })
}

/// How often (in files found) the walk reports its progress.
const PROGRESS_EVERY: u64 = 256;

/// An image file found by the walk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedFile {
    /// The path as stored in the index: the input folder joined with the relative path.
    pub path: String,
    /// Size in bytes.
    pub size: u64,
    /// Modification time in nanoseconds since the Unix epoch.
    pub mtime_ns: i64,
}

/// Something the walk could not do, with the path it is about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum ScanWarning {
    /// An input folder does not exist.
    InputMissing { path: String },
    /// An input path exists but is not a folder.
    InputNotADirectory { path: String },
    /// A folder or a file could not be read.
    Unreadable { path: String, reason: String },
    /// A file name that is not valid Unicode cannot be stored in the index: the file is skipped.
    NonUnicodePath { path: String },
}

impl ScanWarning {
    /// The path the warning is about.
    pub fn path(&self) -> &str {
        match self {
            Self::InputMissing { path }
            | Self::InputNotADirectory { path }
            | Self::Unreadable { path, .. }
            | Self::NonUnicodePath { path } => path,
        }
    }
}

/// The result of a walk.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanReport {
    /// The image files found, in a stable order (input order, then by file name).
    pub files: Vec<ScannedFile>,
    pub warnings: Vec<ScanWarning>,
    /// The walk was stopped by the cancel token: `files` is incomplete.
    pub cancelled: bool,
}

impl ScanReport {
    /// Folders and files the walk could not look at: index rows below them must be kept even
    /// though their files were not found.
    pub fn unreachable_prefixes(&self) -> Vec<String> {
        self.warnings
            .iter()
            .filter(|warning| !matches!(warning, ScanWarning::NonUnicodePath { .. }))
            .map(|warning| warning.path().to_string())
            .collect()
    }
}

/// Tells whether the path has one of the [`SUPPORTED_EXTENSIONS`] (case-insensitive).
pub fn is_supported_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            SUPPORTED_EXTENSIONS
                .iter()
                .any(|supported| supported.eq_ignore_ascii_case(extension))
        })
}

/// Nanoseconds since the Unix epoch (negative before 1970), saturating at the `i64` bounds.
pub fn system_time_ns(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => i64::try_from(after.as_nanos()).unwrap_or(i64::MAX),
        Err(error) => i64::try_from(error.duration().as_nanos()).map_or(i64::MIN, |ns| -ns),
    }
}

/// Modification time of a file as stored in the index (0 when the file system has none).
pub fn mtime_ns(metadata: &Metadata) -> i64 {
    metadata.modified().map_or(0, system_time_ns)
}

/// Tells whether `path` is `prefix` or lies below it. Windows rules: case-insensitive, `/` and
/// `\` are the same separator.
pub fn is_under(path: &str, prefix: &str) -> bool {
    fn normal(text: &str) -> String {
        text.replace('/', "\\").to_lowercase()
    }
    let path = normal(path);
    let prefix = normal(prefix);
    let prefix = prefix.trim_end_matches('\\');
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('\\'))
}

/// Lists the supported images below the input folders.
///
/// `on_progress` receives the number of files found so far, every few hundred files and once at
/// the end. The `cancel` token is checked for every entry.
pub fn scan_inputs(
    inputs: &[PathBuf],
    cancel: &CancelToken,
    on_progress: &mut dyn FnMut(u64),
) -> ScanReport {
    let mut report = ScanReport::default();
    let mut seen = HashSet::new();

    'inputs: for input in inputs {
        let input_text = input.to_string_lossy().into_owned();
        match std::fs::metadata(input) {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                report
                    .warnings
                    .push(ScanWarning::InputMissing { path: input_text });
                continue;
            }
            Err(error) => {
                report.warnings.push(ScanWarning::Unreadable {
                    path: input_text,
                    reason: error.to_string(),
                });
                continue;
            }
            Ok(metadata) if !metadata.is_dir() => {
                report
                    .warnings
                    .push(ScanWarning::InputNotADirectory { path: input_text });
                continue;
            }
            Ok(_) => {}
        }

        let walker = WalkDir::new(input)
            .follow_links(false)
            .sort_by_file_name()
            .into_iter()
            // The root is the user's choice, even when it is a link (or named like a system
            // folder); below it, links and the system folders of a drive are skipped.
            .filter_entry(|entry| {
                entry.depth() == 0
                    || !(entry.file_type().is_symlink()
                        || entry.file_type().is_dir() && is_system_folder_name(entry.file_name()))
            });
        for entry in walker {
            if cancel.is_cancelled() {
                report.cancelled = true;
                break 'inputs;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    let path = error.path().unwrap_or(input.as_path());
                    report.warnings.push(ScanWarning::Unreadable {
                        path: path.to_string_lossy().into_owned(),
                        reason: error.to_string(),
                    });
                    continue;
                }
            };
            if !entry.file_type().is_file() || !is_supported_extension(entry.path()) {
                continue;
            }
            let Some(path) = entry.path().to_str() else {
                report.warnings.push(ScanWarning::NonUnicodePath {
                    path: entry.path().to_string_lossy().into_owned(),
                });
                continue;
            };
            let metadata = match entry.metadata() {
                Ok(metadata) => metadata,
                Err(error) => {
                    report.warnings.push(ScanWarning::Unreadable {
                        path: path.to_string(),
                        reason: error.to_string(),
                    });
                    continue;
                }
            };
            if !seen.insert(path.to_lowercase()) {
                continue;
            }
            report.files.push(ScannedFile {
                path: path.to_string(),
                size: metadata.len(),
                mtime_ns: mtime_ns(&metadata),
            });
            if (report.files.len() as u64).is_multiple_of(PROGRESS_EVERY) {
                on_progress(report.files.len() as u64);
            }
        }
    }
    on_progress(report.files.len() as u64);
    report
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::library::testutil::{
        blob_image, make_file_symlink, make_junction, snapshot, write_jpeg,
    };

    fn scan(inputs: &[PathBuf]) -> ScanReport {
        scan_inputs(inputs, &CancelToken::new(), &mut |_| {})
    }

    fn names(report: &ScanReport, root: &Path) -> Vec<String> {
        let mut names: Vec<String> = report
            .files
            .iter()
            .map(|file| {
                Path::new(&file.path)
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/")
            })
            .collect();
        names.sort();
        names
    }

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"x").unwrap();
    }

    #[test]
    fn finds_nested_images_and_filters_extensions_case_insensitively() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for name in [
            "a.jpg",
            "b.JPEG",
            "sub/c.Png",
            "sub/deeper/d.webp",
            "sub/deeper/e.TIF",
            "f.tiff",
            // Not images, or formats out of scope.
            "notes.txt",
            "photo.heic",
            "raw.cr2",
            "movie.mp4",
            "noextension",
            "jpg",
            "archive.jpg.zip",
            "sub/.hidden",
            "anim.gif",
        ] {
            touch(&root.join(name));
        }
        fs::create_dir_all(root.join("empty")).unwrap();
        fs::create_dir_all(root.join("folder.jpg")).unwrap();

        let report = scan(&[root.to_path_buf()]);
        assert_eq!(
            names(&report, root),
            [
                "a.jpg",
                "b.JPEG",
                "f.tiff",
                "sub/c.Png",
                "sub/deeper/d.webp",
                "sub/deeper/e.TIF"
            ]
        );
        assert!(report.warnings.is_empty());
        assert!(!report.cancelled);
        assert!(report.files.iter().all(|file| file.size == 1));
    }

    #[test]
    fn records_size_and_modification_time() {
        let tmp = tempfile::tempdir().unwrap();
        write_jpeg(&tmp.path().join("a.jpg"), &blob_image(20, 20, 1));
        let report = scan(&[tmp.path().to_path_buf()]);
        let metadata = fs::metadata(tmp.path().join("a.jpg")).unwrap();
        assert_eq!(report.files[0].size, metadata.len());
        assert_eq!(report.files[0].mtime_ns, mtime_ns(&metadata));
        assert!(report.files[0].mtime_ns > 1_500_000_000_000_000_000);
    }

    #[test]
    fn scans_several_inputs_in_order_and_ignores_a_repeated_file() {
        let tmp = tempfile::tempdir().unwrap();
        let (one, two) = (tmp.path().join("one"), tmp.path().join("two"));
        touch(&one.join("b.jpg"));
        touch(&two.join("a.jpg"));
        let report = scan(&[one.clone(), two.clone(), one.clone()]);
        let paths: Vec<_> = report.files.iter().map(|f| f.path.clone()).collect();
        assert_eq!(
            paths,
            [
                one.join("b.jpg").to_string_lossy(),
                two.join("a.jpg").to_string_lossy()
            ]
        );
    }

    #[test]
    fn a_missing_or_wrong_input_is_a_warning_and_the_others_are_scanned() {
        let tmp = tempfile::tempdir().unwrap();
        let good = tmp.path().join("good");
        touch(&good.join("a.jpg"));
        let file = tmp.path().join("file.jpg");
        touch(&file);
        let missing = tmp.path().join("missing");
        let report = scan(&[missing.clone(), file.clone(), good.clone()]);
        assert_eq!(report.files.len(), 1);
        assert_eq!(
            report.warnings,
            [
                ScanWarning::InputMissing {
                    path: missing.to_string_lossy().into_owned()
                },
                ScanWarning::InputNotADirectory {
                    path: file.to_string_lossy().into_owned()
                },
            ]
        );
        assert_eq!(
            report.unreachable_prefixes(),
            [
                missing.to_string_lossy().into_owned(),
                file.to_string_lossy().into_owned()
            ]
        );
        let json = serde_json::to_value(&report.warnings[0]).unwrap();
        assert_eq!(json["code"], "input_missing");
    }

    #[test]
    fn the_system_folders_of_a_drive_are_not_entered_but_ordinary_folders_are() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for name in [
            "a.jpg",
            "Recycle/b.jpg",
            "$RECYCLE.BIN/S-1-5-21/$R1234.jpg",
            "$recycle.bin/c.jpg",
            "RECYCLER/d.jpg",
            "System Volume Information/e.jpg",
            "SYSTEM VOLUME INFORMATION/f.jpg",
            // Below an ordinary folder too.
            "sub/$RECYCLE.BIN/g.jpg",
            "sub/h.jpg",
            // Similar names are ordinary folders.
            "$RECYCLE.BIN.old/i.jpg",
            "System Volume/j.jpg",
        ] {
            touch(&root.join(name));
        }
        // A file that merely has such a name is not a folder: it is not an image anyway, but the
        // rule is about directories only.
        touch(&root.join("RECYCLER.jpg"));

        let report = scan(&[root.to_path_buf()]);
        assert_eq!(
            names(&report, root),
            [
                "$RECYCLE.BIN.old/i.jpg",
                "RECYCLER.jpg",
                "Recycle/b.jpg",
                "System Volume/j.jpg",
                "a.jpg",
                "sub/h.jpg"
            ]
        );
        assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    }

    #[test]
    fn an_input_folder_named_like_a_system_folder_is_the_users_choice() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("$RECYCLE.BIN");
        touch(&root.join("a.jpg"));
        touch(&root.join("sub/b.jpg"));
        let report = scan(std::slice::from_ref(&root));
        assert_eq!(names(&report, &root), ["a.jpg", "sub/b.jpg"]);
    }

    #[test]
    fn is_system_folder_name_ignores_case() {
        assert!(is_system_folder_name(OsStr::new("$Recycle.Bin")));
        assert!(is_system_folder_name(OsStr::new("recycler")));
        assert!(is_system_folder_name(OsStr::new(
            "system volume information"
        )));
        assert!(!is_system_folder_name(OsStr::new("recycle")));
    }

    #[test]
    fn junctions_are_not_followed() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        touch(&outside.join("secret.jpg"));
        let inputs = tmp.path().join("inputs");
        touch(&inputs.join("real.jpg"));
        // A junction to a folder outside the inputs, and one pointing back up (a loop).
        assert!(make_junction(&inputs.join("escape"), &outside));
        assert!(make_junction(&inputs.join("loop"), &inputs));

        let report = scan(std::slice::from_ref(&inputs));
        assert_eq!(names(&report, &inputs), ["real.jpg"]);
        assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    }

    #[test]
    fn file_symlinks_are_skipped() {
        let tmp = tempfile::tempdir().unwrap();
        let inputs = tmp.path().join("inputs");
        touch(&inputs.join("real.jpg"));
        touch(&tmp.path().join("target.jpg"));
        if !make_file_symlink(&inputs.join("link.jpg"), &tmp.path().join("target.jpg")) {
            eprintln!("skipped: this account may not create symbolic links");
            return;
        }
        let report = scan(std::slice::from_ref(&inputs));
        assert_eq!(names(&report, &inputs), ["real.jpg"]);
    }

    #[test]
    fn the_input_folders_are_left_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write_jpeg(&root.join("a.jpg"), &blob_image(30, 20, 1));
        write_jpeg(&root.join("sub/b.JPG"), &blob_image(30, 20, 2));
        touch(&root.join("sub/readme.txt"));
        let before = snapshot(root);
        let report = scan(&[root.to_path_buf()]);
        assert_eq!(report.files.len(), 2);
        assert_eq!(snapshot(root), before);
    }

    #[test]
    fn cancelling_stops_the_walk() {
        let tmp = tempfile::tempdir().unwrap();
        for n in 0..10 {
            touch(&tmp.path().join(format!("{n}.jpg")));
        }
        let cancel = CancelToken::new();
        cancel.cancel();
        let report = scan_inputs(&[tmp.path().to_path_buf()], &cancel, &mut |_| {});
        assert!(report.cancelled);
        assert!(report.files.is_empty());
    }

    #[test]
    fn reports_progress_every_batch_and_at_the_end() {
        let tmp = tempfile::tempdir().unwrap();
        for n in 0..600 {
            touch(&tmp.path().join(format!("{n:04}.jpg")));
        }
        let mut seen = Vec::new();
        let report = scan_inputs(&[tmp.path().to_path_buf()], &CancelToken::new(), &mut |n| {
            seen.push(n)
        });
        assert_eq!(report.files.len(), 600);
        assert_eq!(seen, [256, 512, 600]);
    }

    #[test]
    fn is_under_follows_windows_rules() {
        assert!(is_under(r"C:\Photos\a.jpg", r"c:\photos"));
        assert!(is_under(r"C:\Photos\a.jpg", "C:/Photos/"));
        assert!(is_under(r"C:\Photos", r"C:\Photos"));
        assert!(!is_under(r"C:\Photos2\a.jpg", r"C:\Photos"));
        assert!(!is_under(r"C:\Pho", r"C:\Photos"));
    }
}
