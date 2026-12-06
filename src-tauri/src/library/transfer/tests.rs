use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use rusqlite::Connection;

use super::*;
use crate::library::cluster;
use crate::library::deletion::Folders;
use crate::library::index::{ImageData, SortKey, index_path};
use crate::library::pipeline::Options;
use crate::library::recycle_bin::TrashError;
use crate::library::removal;
use crate::library::testutil::{
    ExifSpec, blob_image, make_file_symlink, make_junction, snapshot, write_jpeg,
    write_jpeg_with_exif,
};
use crate::library::{CancelToken, run_in_dirs};

/// A fake Recycle Bin: records the paths it is asked for and, for the ones that succeed, takes
/// the file away (as a move does). The real one is never used by a test.
#[derive(Default)]
struct FakeTrash {
    calls: Mutex<Vec<PathBuf>>,
    failing: Mutex<Vec<(String, TrashError)>>,
}

impl FakeTrash {
    fn fail(&self, name: &str, error: TrashError) {
        self.failing.lock().unwrap().push((name.to_string(), error));
    }

    fn called_names(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
            .collect()
    }
}

impl Trash for FakeTrash {
    fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
        self.calls.lock().unwrap().push(path.to_path_buf());
        let name = path.file_name().unwrap().to_string_lossy().to_lowercase();
        if let Some((_, error)) = self
            .failing
            .lock()
            .unwrap()
            .iter()
            .find(|(failing, _)| *failing == name)
        {
            return Err(error.clone());
        }
        fs::remove_file(path).map_err(|error| TrashError::Failed(error.to_string()))
    }
}

/// A copier that runs a hook right after the real copy (a reset, a change of the source, a
/// competing file at the target...), or breaks the copy.
struct HookCopier<F: Fn(&Path, &mut File) -> io::Result<()> + Sync> {
    after: F,
    copies: Mutex<Vec<String>>,
}

impl<F: Fn(&Path, &mut File) -> io::Result<()> + Sync> HookCopier<F> {
    fn new(after: F) -> Self {
        Self {
            after,
            copies: Mutex::new(Vec::new()),
        }
    }

    fn count(&self) -> usize {
        self.copies.lock().unwrap().len()
    }
}

impl<F: Fn(&Path, &mut File) -> io::Result<()> + Sync> Copier for HookCopier<F> {
    fn copy(&self, source: &Path, temp: &mut File, expected: &Snapshot) -> io::Result<Copied> {
        let copied = FileCopier.copy(source, temp, expected)?;
        self.copies
            .lock()
            .unwrap()
            .push(source.file_name().unwrap().to_string_lossy().into_owned());
        (self.after)(source, temp)?;
        Ok(copied)
    }
}

/// The photos of a session in `photos/`, an output folder `sorted/` that does not exist yet, and
/// the session folders.
struct Fixture {
    tmp: tempfile::TempDir,
    job: LibraryJob,
    template: String,
}

/// Dates of the fixture: `(file name, EXIF date)`; `None` writes no EXIF.
type Photo<'a> = (&'a str, Option<&'a str>);

impl Fixture {
    fn new(photos: &[Photo<'_>]) -> Self {
        Self::with_template(photos, "{year}/{month}/{filename}")
    }

    fn with_template(photos: &[Photo<'_>], template: &str) -> Self {
        let fixture = Self {
            tmp: tempfile::tempdir().unwrap(),
            job: LibraryJob::new(),
            template: template.to_string(),
        };
        fs::create_dir_all(fixture.photos()).unwrap();
        for (n, (name, date)) in photos.iter().enumerate() {
            let image = blob_image(48, 32, n as u64 + 1);
            match date {
                Some(date) => write_jpeg_with_exif(
                    &fixture.photos().join(name),
                    &image,
                    &ExifSpec {
                        date_original: Some(date),
                        make: Some("Canon"),
                        model: Some("EOS R6"),
                        ..ExifSpec::default()
                    },
                ),
                None => write_jpeg(&fixture.photos().join(name), &image),
            }
        }
        fixture.scan();
        fixture
    }

    fn photos(&self) -> PathBuf {
        self.tmp.path().join("photos")
    }

    fn output(&self) -> PathBuf {
        self.tmp.path().join("sorted")
    }

    fn outside(&self) -> PathBuf {
        self.tmp.path().join("outside")
    }

    fn session(&self) -> PathBuf {
        self.tmp.path().join("session")
    }

    fn cache(&self) -> PathBuf {
        self.session().join("cache")
    }

    fn thumbnails(&self) -> PathBuf {
        self.session().join("thumbnails")
    }

    fn previews(&self) -> PathBuf {
        self.session().join("previews")
    }

    fn config(&self) -> Config {
        Config {
            inputs: vec![self.photos()],
            output_folder: self.output(),
            path_template: self.template.clone(),
        }
    }

    fn scan(&self) {
        run_in_dirs(
            &[self.photos()],
            &self.cache(),
            &self.thumbnails(),
            &Options {
                threads: Some(2),
                ..Options::default()
            },
            &CancelToken::new(),
            &mut |_| {},
        )
        .unwrap();
    }

    fn store(&self) -> IndexStore {
        IndexStore::open_in(&self.cache()).unwrap()
    }

    fn id_of(&self, name: &str) -> i64 {
        let path = self.photos().join(name).to_string_lossy().into_owned();
        let conn = Connection::open(index_path(&self.cache())).unwrap();
        conn.query_row("SELECT id FROM images WHERE path = ?1", [path], |row| {
            row.get(0)
        })
        .unwrap()
    }

    fn ids(&self, names: &[&str]) -> Vec<i64> {
        names.iter().map(|name| self.id_of(name)).collect()
    }

    fn names(&self) -> Vec<String> {
        self.store()
            .list(SortKey::Path, 0, 1000)
            .unwrap()
            .into_iter()
            .map(|record| {
                Path::new(&record.path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect()
    }

    fn plan(&self, ids: &[i64]) -> Vec<PlannedImage> {
        self.try_plan(ids, Operation::Copy).unwrap()
    }

    fn try_plan(
        &self,
        ids: &[i64],
        operation: Operation,
    ) -> Result<Vec<PlannedImage>, TransferError> {
        plan(&self.job, &self.cache(), &self.config(), ids, operation)
    }

    fn copy(&self, ids: &[i64]) -> Transfer {
        self.run(
            ids,
            Operation::Copy,
            &HashMap::new(),
            &FakeTrash::default(),
            &FileCopier,
        )
        .unwrap()
    }

    fn run(
        &self,
        ids: &[i64],
        operation: Operation,
        choices: &HashMap<i64, ConflictChoice>,
        trash: &dyn Trash,
        copier: &dyn Copier,
    ) -> Result<Transfer, TransferError> {
        let (cache, thumbnails, previews) = (self.cache(), self.thumbnails(), self.previews());
        transfer(
            &self.job,
            &Folders {
                cache: &cache,
                thumbnails: &thumbnails,
                previews: &previews,
            },
            &self.config(),
            Request {
                ids,
                operation,
                conflict_choices: choices,
            },
            Effects { trash, copier },
        )
    }

    fn count_rows(&self, sql: &str) -> i64 {
        let conn = Connection::open(index_path(&self.cache())).unwrap();
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    /// Every file under the output folder, relative, with `/`.
    fn output_files(&self) -> Vec<String> {
        fn visit(root: &Path, dir: &Path, out: &mut Vec<String>) {
            let Ok(entries) = fs::read_dir(dir) else {
                return;
            };
            for entry in entries {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    visit(root, &path, out);
                } else {
                    out.push(
                        path.strip_prefix(root)
                            .unwrap()
                            .to_string_lossy()
                            .replace('\\', "/"),
                    );
                }
            }
        }
        let mut out = Vec::new();
        visit(&self.output(), &self.output(), &mut out);
        out.sort();
        out
    }

    fn shown(&self, relative: &str) -> String {
        let mut path = self.output();
        path.extend(relative.split('/'));
        path.to_string_lossy().into_owned()
    }
}

fn choice(id: i64, choice: ConflictChoice) -> HashMap<i64, ConflictChoice> {
    HashMap::from([(id, choice)])
}

fn failure(id: i64, code: &'static str) -> TransferFailure {
    TransferFailure { id, code }
}

fn skipped(id: i64, reason: &'static str) -> Skipped {
    Skipped { id, reason }
}

const DATED: Photo<'static> = ("a.jpg", Some("2024:07:14 10:30:05"));

/// Adds a row for a file that is not (or not as the scan saw it) in the input folders.
fn add_row(fixture: &Fixture, path: &Path) -> i64 {
    fixture
        .store()
        .upsert(&ImageData {
            path: path.to_string_lossy().into_owned(),
            size: 1,
            mtime_ns: 1,
            ..ImageData::default()
        })
        .unwrap()
}

/// Everything the user owns (the inputs, the output folder, anything else next to them): the
/// session directory is the application's (opening the index writes its journal files).
fn user_files(fixture: &Fixture) -> std::collections::BTreeMap<String, String> {
    let mut all = snapshot(fixture.tmp.path());
    all.retain(|path, _| path != "session" && !path.starts_with("session\\"));
    all
}

/// What a file looks like: its bytes and its modification time.
fn identity(path: &Path) -> (Vec<u8>, SystemTime) {
    (
        fs::read(path).unwrap(),
        fs::metadata(path).unwrap().modified().unwrap(),
    )
}

// --- The plan -------------------------------------------------------------------------------

#[test]
fn the_plan_gives_every_image_its_target_and_status() {
    let fixture = Fixture::new(&[
        ("a.jpg", Some("2024:07:14 10:30:05")),
        ("b.jpg", Some("2023:01:02 03:04:05")),
        ("c.jpg", Some("2022:05:06 07:08:09")),
        ("d.jpg", None),
        ("e.jpg", Some("2021:01:01 00:00:00")),
    ]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"]);
    // `b` is already at its target, `c` has another file there, `e` vanished.
    fs::create_dir_all(fixture.output().join("2023").join("01")).unwrap();
    fs::copy(
        fixture.photos().join("b.jpg"),
        fixture.output().join("2023").join("01").join("b.jpg"),
    )
    .unwrap();
    fs::create_dir_all(fixture.output().join("2022").join("05")).unwrap();
    fs::write(
        fixture.output().join("2022").join("05").join("c.jpg"),
        b"someone else's",
    )
    .unwrap();
    fs::remove_file(fixture.photos().join("e.jpg")).unwrap();
    let before = user_files(&fixture);

    let mut request = ids.clone();
    request.push(9999);
    let plan = fixture.plan(&request);

    assert_eq!(plan.len(), 6);
    let by_id = |n: usize| &plan[n];
    assert_eq!(by_id(0).status, PlanStatus::Ready);
    assert_eq!(
        by_id(0).target.as_deref(),
        Some(&*fixture.shown("2024/07/a.jpg"))
    );
    assert!(!by_id(0).date_fallback);
    assert_eq!(by_id(1).status, PlanStatus::AlreadyThere);
    assert_eq!(
        by_id(1).target.as_deref(),
        Some(&*fixture.shown("2023/01/b.jpg"))
    );
    assert_eq!(by_id(2).status, PlanStatus::Conflict);
    assert_eq!(
        by_id(2).target.as_deref(),
        Some(&*fixture.shown("2022/05/c.jpg"))
    );
    // No date taken: the day the file was written (this test run's, UTC), and flagged.
    assert_eq!(by_id(3).status, PlanStatus::Ready);
    assert!(by_id(3).date_fallback);
    let today = OffsetDateTime::now_utc();
    assert_eq!(
        by_id(3).target.as_deref(),
        Some(&*fixture.shown(&format!(
            "{:04}/{:02}/d.jpg",
            today.year(),
            u8::from(today.month())
        )))
    );
    assert_eq!(by_id(4).status, PlanStatus::Error);
    assert_eq!(by_id(4).code, Some("file_not_found"));
    assert_eq!(by_id(5).code, Some("image_not_found"));
    assert_eq!(by_id(5).target, None);
    // Read only: nothing was created anywhere, not even the output folder of the first image.
    assert_eq!(user_files(&fixture), before);
}

use time::OffsetDateTime;

#[test]
fn the_plan_is_camel_case_json() {
    let fixture = Fixture::new(&[DATED]);
    fs::create_dir_all(fixture.output().join("2024").join("07")).unwrap();
    fs::copy(
        fixture.photos().join("a.jpg"),
        fixture.output().join("2024").join("07").join("a.jpg"),
    )
    .unwrap();
    let mut ids = fixture.ids(&["a.jpg"]);
    ids.push(77);
    let json = serde_json::to_value(fixture.plan(&ids)).unwrap();
    assert_eq!(json[0]["status"], "alreadyThere");
    assert_eq!(json[0]["dateFallback"], false);
    assert_eq!(json[0]["code"], serde_json::Value::Null);
    assert_eq!(json[1]["status"], "error");
    assert_eq!(json[1]["code"], "image_not_found");
    assert_eq!(json[1]["target"], serde_json::Value::Null);
    let wire: Operation = serde_json::from_str("\"move\"").unwrap();
    assert_eq!(wire, Operation::Move);
    let choices: HashMap<i64, ConflictChoice> =
        serde_json::from_str(r#"{"4":"keepBoth","7":"skip"}"#).unwrap();
    assert_eq!(choices[&4], ConflictChoice::KeepBoth);
    assert_eq!(choices[&7], ConflictChoice::Skip);
}

#[test]
fn the_plan_compares_with_the_hash_of_the_file_when_the_index_has_none() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    fs::create_dir_all(fixture.output().join("2024").join("07")).unwrap();
    fs::copy(
        fixture.photos().join("a.jpg"),
        fixture.output().join("2024").join("07").join("a.jpg"),
    )
    .unwrap();
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::AlreadyThere);
    // A hash the scan has not written yet (an older index): the file is read.
    {
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.execute("UPDATE images SET content_hash = NULL", [])
            .unwrap();
    }
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::AlreadyThere);
    // The index's hash is what counts while the file is as it was scanned.
    {
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.execute("UPDATE images SET content_hash = ?1", ["0".repeat(64)])
            .unwrap();
    }
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::Conflict);
    // But not for a file that changed since (its size is not the indexed one).
    {
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.execute("UPDATE images SET size = size + 1", [])
            .unwrap();
    }
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::AlreadyThere);
}

#[test]
fn two_images_for_one_target_are_a_conflict_unless_they_are_the_same_file() {
    // No `{original_folder}` in the template: `x/a.jpg` and `y/a.jpg` both go to `2024/a.jpg`.
    let fixture = Fixture::with_template(&[], "{year}/{filename}");
    for (folder, seed) in [("x", 1), ("y", 2), ("z", 1)] {
        write_jpeg_with_exif(
            &fixture.photos().join(folder).join("a.jpg"),
            &blob_image(40, 40, seed),
            &ExifSpec {
                date_original: Some("2024:07:14 10:30:05"),
                ..ExifSpec::default()
            },
        );
    }
    fixture.scan();
    let id = |folder: &str| {
        let path = fixture.photos().join(folder).join("a.jpg");
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.query_row(
            "SELECT id FROM images WHERE path = ?1",
            [path.to_string_lossy().into_owned()],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
    };
    let plan = fixture.plan(&[id("x"), id("y"), id("z")]);
    assert_eq!(plan[0].status, PlanStatus::Ready);
    // A different image for the same name; and a byte for byte copy of the first.
    assert_eq!(plan[1].status, PlanStatus::Conflict);
    assert_eq!(plan[2].status, PlanStatus::AlreadyThere);
    assert_eq!(plan[0].target, plan[1].target);
}

#[test]
fn the_plan_reports_what_is_wrong_with_each_source() {
    let fixture = Fixture::new(&[DATED]);
    fs::create_dir_all(fixture.outside()).unwrap();
    let elsewhere = fixture.outside().join("elsewhere.jpg");
    write_jpeg(&elsewhere, &blob_image(32, 32, 3));
    let folder = fixture.photos().join("folder.jpg");
    fs::create_dir_all(&folder).unwrap();
    let recycled = fixture.photos().join("$RECYCLE.BIN");
    fs::create_dir_all(&recycled).unwrap();
    write_jpeg(&recycled.join("r.jpg"), &blob_image(32, 32, 4));
    let removed = fixture.id_of("a.jpg");
    removal::remove(&fixture.cache(), &[removed]).unwrap();
    let ids = [
        add_row(&fixture, &elsewhere),
        add_row(&fixture, &folder),
        add_row(&fixture, &recycled.join("r.jpg")),
        add_row(&fixture, Path::new("relative.jpg")),
        add_row(&fixture, &fixture.photos().join("gone").join("x.jpg")),
        removed,
    ];
    let codes: Vec<_> = fixture
        .plan(&ids)
        .iter()
        .map(|entry| (entry.status, entry.code))
        .collect();
    assert_eq!(
        codes,
        [
            (PlanStatus::Error, Some("outside_input_folders")),
            (PlanStatus::Error, Some("not_a_regular_file")),
            (PlanStatus::Error, Some("outside_input_folders")),
            (PlanStatus::Error, Some("outside_input_folders")),
            (PlanStatus::Error, Some("file_not_found")),
            (PlanStatus::Error, Some("image_not_found")),
        ]
    );
}

#[test]
fn the_destination_is_checked_before_anything_is_written() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:01 00:00:00"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    // An output folder that is a file.
    fs::write(fixture.output(), b"a file").unwrap();
    let codes: Vec<_> = fixture.plan(&ids).iter().map(|entry| entry.code).collect();
    assert_eq!(codes, [Some("output_not_a_directory"); 2]);
    fs::remove_file(fixture.output()).unwrap();

    // A file where a folder of the target is needed.
    fs::create_dir_all(fixture.output()).unwrap();
    fs::write(fixture.output().join("2024"), b"a file").unwrap();
    let plan = fixture.plan(&ids);
    assert_eq!(plan[0].code, Some("output_not_a_directory"));
    assert_eq!(plan[1].status, PlanStatus::Ready);

    // An output folder that overlaps an input folder (the session refuses it too).
    let mut config = fixture.config();
    config.output_folder = fixture.photos().join("sorted");
    let plan = super::plan(
        &fixture.job,
        &fixture.cache(),
        &config,
        &ids,
        Operation::Copy,
    )
    .unwrap();
    assert!(
        plan.iter()
            .all(|entry| entry.code == Some("outside_output_folder"))
    );
    config.output_folder = fixture.tmp.path().to_path_buf();
    let plan = super::plan(
        &fixture.job,
        &fixture.cache(),
        &config,
        &ids,
        Operation::Copy,
    )
    .unwrap();
    assert!(
        plan.iter()
            .all(|entry| entry.code == Some("outside_output_folder"))
    );
    assert!(!fixture.photos().join("sorted").exists());
}

#[test]
fn a_junction_or_link_on_the_way_is_refused() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:01 00:00:00"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    fs::create_dir_all(fixture.output()).unwrap();
    fs::create_dir_all(fixture.outside()).unwrap();
    // `sorted/2024` leads out of the output folder.
    if !make_junction(&fixture.output().join("2024"), &fixture.outside()) {
        eprintln!("cannot create a junction here, test skipped");
        return;
    }
    let plan = fixture.plan(&ids);
    assert_eq!(plan[0].code, Some("outside_output_folder"));
    assert_eq!(plan[1].status, PlanStatus::Ready);
    // And the transfer does not write through it.
    let answer = fixture.copy(&ids);
    assert_eq!(answer.failed, [failure(ids[0], "outside_output_folder")]);
    assert_eq!(answer.transferred.len(), 1);
    assert!(fs::read_dir(fixture.outside()).unwrap().next().is_none());
    // The junction itself stays, and so does what it points at.
    assert!(fixture.output().join("2024").exists());
}

#[test]
fn the_plan_checks_its_arguments() {
    let fixture = Fixture::new(&[DATED]);
    let error = fixture.try_plan(&[], Operation::Copy).unwrap_err();
    assert_eq!(error.code(), "invalid_argument");
    let too_many: Vec<i64> = (1..=MAX_TRANSFERRED_IMAGES as i64 + 1).collect();
    assert_eq!(
        fixture
            .try_plan(&too_many, Operation::Move)
            .unwrap_err()
            .code(),
        "invalid_argument"
    );
    // The limit itself is accepted (unknown ids), repeated ids count once.
    let at_limit: Vec<i64> = (10_000..10_000 + MAX_TRANSFERRED_IMAGES as i64).collect();
    assert_eq!(fixture.plan(&at_limit).len(), MAX_TRANSFERRED_IMAGES);
    assert_eq!(fixture.plan(&[5, 5, 5]).len(), 1);
    // A template that is not valid is an error of the call.
    let mut config = fixture.config();
    config.path_template = "{year}".to_string();
    let error = super::plan(
        &fixture.job,
        &fixture.cache(),
        &config,
        &[1],
        Operation::Copy,
    )
    .unwrap_err();
    assert_eq!(error.code(), "template_missing_filename");
}

// --- Copying --------------------------------------------------------------------------------

#[test]
fn a_copy_lands_at_the_planned_target_and_the_source_is_never_touched() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    // A known modification time for the source, to see that the copy has it.
    let when = SystemTime::UNIX_EPOCH + Duration::from_secs(1_500_000_000);
    File::options()
        .write(true)
        .open(fixture.photos().join("a.jpg"))
        .unwrap()
        .set_modified(when)
        .unwrap();
    fixture.scan();
    let planned = fixture.plan(&ids);
    let sources = snapshot(&fixture.photos());

    let answer = fixture.copy(&ids);

    assert_eq!(
        answer.transferred,
        [
            Transferred {
                id: ids[0],
                target: fixture.shown("2024/07/a.jpg"),
                existing: false,
                source_error: None
            },
            Transferred {
                id: ids[1],
                target: fixture.shown("2023/01/b.jpg"),
                existing: false,
                source_error: None
            },
        ]
    );
    assert!(answer.skipped.is_empty() && answer.failed.is_empty());
    assert_eq!(
        answer.transferred[0].target,
        *planned[0].target.as_ref().unwrap()
    );
    // Bytes and modification time are the source's; nothing else is in the destination.
    assert_eq!(fixture.output_files(), ["2023/01/b.jpg", "2024/07/a.jpg"]);
    let (source_bytes, _) = identity(&fixture.photos().join("a.jpg"));
    let (copy_bytes, copy_time) = identity(&fixture.output().join("2024/07/a.jpg"));
    assert_eq!(copy_bytes, source_bytes);
    assert_eq!(copy_time, when);
    // The inputs and the index are as they were: a copy forgets nothing.
    assert_eq!(snapshot(&fixture.photos()), sources);
    assert_eq!(fixture.names(), ["a.jpg", "b.jpg"]);
}

#[test]
fn a_copy_of_the_result_is_read_by_the_next_plan_as_already_there() {
    let fixture = Fixture::new(&[DATED]);
    let ids = fixture.ids(&["a.jpg"]);
    fixture.copy(&ids);
    assert_eq!(fixture.plan(&ids)[0].status, PlanStatus::AlreadyThere);
    // Doing it again writes nothing and says so, for both operations.
    let before = snapshot(&fixture.output());
    let answer = fixture.copy(&ids);
    assert!(answer.transferred[0].existing);
    assert_eq!(answer.transferred[0].target, fixture.shown("2024/07/a.jpg"));
    assert_eq!(snapshot(&fixture.output()), before);
    assert!(fixture.photos().join("a.jpg").exists());
}

#[test]
fn an_image_without_a_date_goes_under_the_day_its_file_was_modified() {
    let fixture = Fixture::with_template(&[("u.jpg", None)], "{year}-{month}-{day}/{filename}");
    let when = SystemTime::UNIX_EPOCH + Duration::from_secs(1_614_834_367); // 2021-03-04 UTC
    File::options()
        .write(true)
        .open(fixture.photos().join("u.jpg"))
        .unwrap()
        .set_modified(when)
        .unwrap();
    fixture.scan();
    let ids = fixture.ids(&["u.jpg"]);
    let plan = fixture.plan(&ids);
    assert!(plan[0].date_fallback);
    assert_eq!(
        plan[0].target.as_deref(),
        Some(&*fixture.shown("2021-03-04/u.jpg"))
    );
    fixture.copy(&ids);
    assert_eq!(fixture.output_files(), ["2021-03-04/u.jpg"]);
}

#[test]
fn every_token_of_the_template_is_used() {
    let fixture = Fixture::with_template(
        &[],
        "{year}/{month}/{day}/{camera}/{original_folder}/{filename}",
    );
    write_jpeg_with_exif(
        &fixture.photos().join("Holiday").join("IMG_0042.jpg"),
        &blob_image(40, 40, 1),
        &ExifSpec {
            date_original: Some("2024:07:14 10:30:05"),
            make: Some("Canon"),
            model: Some("Canon EOS R6"),
            ..ExifSpec::default()
        },
    );
    fixture.scan();
    let ids = [fixture.store().list(SortKey::Path, 0, 10).unwrap()[0].id];
    fixture.copy(&ids);
    assert_eq!(
        fixture.output_files(),
        ["2024/07/14/Canon EOS R6/Holiday/IMG_0042.jpg"]
    );
}

#[test]
fn a_cluster_has_no_token_each_image_is_placed_on_its_own() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    cluster::create(&fixture.cache(), &ids).unwrap();
    fixture.copy(&ids);
    assert_eq!(fixture.output_files(), ["2023/01/b.jpg", "2024/07/a.jpg"]);
    // The cluster is as it was.
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        2
    );
}

// --- Conflicts ------------------------------------------------------------------------------

fn with_conflict() -> (Fixture, i64, PathBuf) {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    let target = fixture.output().join("2024").join("07").join("a.jpg");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(&target, b"another file").unwrap();
    (fixture, id, target)
}

#[test]
fn a_conflict_without_a_choice_or_with_skip_is_skipped_and_nothing_is_touched() {
    let (fixture, id, target) = with_conflict();
    let before = user_files(&fixture);
    for (choices, reason) in [
        (HashMap::new(), "conflict"),
        (choice(id, ConflictChoice::Skip), "skip"),
    ] {
        let trash = FakeTrash::default();
        let answer = fixture
            .run(&[id], Operation::Move, &choices, &trash, &FileCopier)
            .unwrap();
        assert_eq!(answer.skipped, [skipped(id, reason)]);
        assert!(answer.transferred.is_empty() && answer.failed.is_empty());
        // Not even the source of a `move` is touched.
        assert!(trash.called_names().is_empty());
    }
    assert_eq!(user_files(&fixture), before);
    assert_eq!(fs::read(&target).unwrap(), b"another file");
}

#[test]
fn keep_both_writes_next_to_the_other_file_and_never_over_it() {
    let (fixture, id, target) = with_conflict();
    // `a (1).jpg` is taken too (by a folder, which counts), so the copy is `a (2).jpg`.
    fs::create_dir(target.with_file_name("a (1).jpg")).unwrap();
    let answer = fixture
        .run(
            &[id],
            Operation::Copy,
            &choice(id, ConflictChoice::KeepBoth),
            &FakeTrash::default(),
            &FileCopier,
        )
        .unwrap();
    assert_eq!(
        answer.transferred[0].target,
        fixture.shown("2024/07/a (2).jpg")
    );
    assert!(!answer.transferred[0].existing);
    assert_eq!(fs::read(&target).unwrap(), b"another file");
    assert_eq!(
        fs::read(fixture.output().join("2024/07/a (2).jpg")).unwrap(),
        fs::read(fixture.photos().join("a.jpg")).unwrap()
    );

    // Run again: the copy that is there is the same file, no third copy is made.
    let before = snapshot(&fixture.output());
    let again = fixture
        .run(
            &[id],
            Operation::Copy,
            &choice(id, ConflictChoice::KeepBoth),
            &FakeTrash::default(),
            &FileCopier,
        )
        .unwrap();
    assert_eq!(
        again.transferred[0].target,
        fixture.shown("2024/07/a (2).jpg")
    );
    assert!(again.transferred[0].existing);
    assert_eq!(snapshot(&fixture.output()), before);
}

#[test]
fn a_choice_for_an_image_without_a_conflict_changes_nothing() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    let answer = fixture
        .run(
            &[id],
            Operation::Copy,
            &choice(id, ConflictChoice::Skip),
            &FakeTrash::default(),
            &FileCopier,
        )
        .unwrap();
    assert_eq!(answer.transferred.len(), 1);
    assert_eq!(fixture.output_files(), ["2024/07/a.jpg"]);
}

#[test]
fn a_file_that_appears_at_the_target_while_the_copy_is_written_is_never_replaced() {
    for choice in [
        None,
        Some(ConflictChoice::Skip),
        Some(ConflictChoice::KeepBoth),
    ] {
        let fixture = Fixture::new(&[DATED]);
        let id = fixture.id_of("a.jpg");
        let target = fixture.output().join("2024/07/a.jpg");
        // After the copy was read and verified, someone else puts a file at the target.
        let copier = HookCopier::new(|_, _| {
            fs::write(&target, b"theirs").unwrap();
            Ok(())
        });
        let choices: HashMap<i64, ConflictChoice> =
            choice.map(|choice| (id, choice)).into_iter().collect();
        let answer = fixture
            .run(
                &[id],
                Operation::Copy,
                &choices,
                &FakeTrash::default(),
                &copier,
            )
            .unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"theirs", "{choice:?}");
        match choice {
            None => assert_eq!(answer.skipped, [skipped(id, "conflict")]),
            Some(ConflictChoice::Skip) => assert_eq!(answer.skipped, [skipped(id, "skip")]),
            Some(ConflictChoice::KeepBoth) => {
                assert_eq!(
                    answer.transferred[0].target,
                    fixture.shown("2024/07/a (1).jpg")
                );
            }
        }
        // No temporary file is left, whatever happened.
        let expected: &[&str] = if choice == Some(ConflictChoice::KeepBoth) {
            &["2024/07/a (1).jpg", "2024/07/a.jpg"]
        } else {
            &["2024/07/a.jpg"]
        };
        assert_eq!(fixture.output_files(), expected, "{choice:?}");
    }
}

// --- Moving ---------------------------------------------------------------------------------

#[test]
fn a_move_copies_then_the_source_goes_to_the_trash_and_the_image_leaves_the_library() {
    let fixture = Fixture::new(&[
        DATED,
        ("b.jpg", Some("2023:01:02 03:04:05")),
        ("c.jpg", None),
    ]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    let preview = PathBuf::from(
        crate::library::preview::for_image(
            &fixture.job,
            &fixture.cache(),
            &fixture.previews(),
            ids[0],
        )
        .unwrap(),
    );
    let thumbnail = fixture
        .store()
        .get(ids[0])
        .unwrap()
        .unwrap()
        .thumbnail
        .clone()
        .unwrap();
    cluster::create(&fixture.cache(), &[ids[0], ids[2]]).unwrap();
    let generation = fixture.job.similarity().generation();
    let epoch = fixture.job.similarity().epoch();
    let source_bytes = fs::read(fixture.photos().join("a.jpg")).unwrap();
    let trash = FakeTrash::default();

    let answer = fixture
        .run(
            &[ids[0], ids[1]],
            Operation::Move,
            &HashMap::new(),
            &trash,
            &FileCopier,
        )
        .unwrap();

    assert_eq!(answer.transferred.len(), 2);
    assert!(
        answer
            .transferred
            .iter()
            .all(|t| t.source_error.is_none() && !t.existing)
    );
    assert_eq!(trash.called_names(), ["a.jpg", "b.jpg"]);
    // The copy is at the destination, with the source's bytes; the source went to the bin.
    assert_eq!(
        fs::read(fixture.output().join("2024/07/a.jpg")).unwrap(),
        source_bytes
    );
    assert!(!fixture.photos().join("a.jpg").exists());
    assert!(fixture.photos().join("c.jpg").exists());
    // Gone from the library the way a deletion makes it go.
    assert_eq!(fixture.names(), ["c.jpg"]);
    // The cluster keeps the image that stayed.
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        1
    );
    assert!(!preview.exists());
    assert!(!fixture.thumbnails().join(&thumbnail).exists());
    assert!(fixture.job.similarity().generation() > generation);
    assert_eq!(fixture.job.similarity().epoch(), epoch);
    // The image is not a visible image any more: not even a second transfer finds it.
    let again = fixture
        .run(
            &ids[..1],
            Operation::Move,
            &HashMap::new(),
            &trash,
            &FileCopier,
        )
        .unwrap();
    assert_eq!(again.failed, [failure(ids[0], "image_not_found")]);
    assert_eq!(trash.called_names().len(), 2);
}

#[test]
fn a_move_whose_source_cannot_go_to_the_bin_keeps_the_copy_and_the_image() {
    let fixture = Fixture::new(&[
        DATED,
        ("b.jpg", Some("2023:01:02 03:04:05")),
        ("c.jpg", Some("2022:01:01 00:00:00")),
    ]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    let trash = FakeTrash::default();
    trash.fail("a.jpg", TrashError::InUse);
    trash.fail("b.jpg", TrashError::RecycleBinUnavailable);
    let answer = fixture
        .run(&ids, Operation::Move, &HashMap::new(), &trash, &FileCopier)
        .unwrap();

    // The three files are copied; none is "failed".
    assert!(answer.failed.is_empty() && answer.skipped.is_empty());
    let errors: Vec<_> = answer.transferred.iter().map(|t| t.source_error).collect();
    assert_eq!(
        errors,
        [Some("file_in_use"), Some("recycle_bin_unavailable"), None]
    );
    assert_eq!(fixture.output_files().len(), 3);
    // The two images whose source stayed are still in the library, with their files.
    assert_eq!(fixture.names(), ["a.jpg", "b.jpg"]);
    assert!(fixture.photos().join("a.jpg").exists() && fixture.photos().join("b.jpg").exists());
    // Doing it again finds the copies already there, and tries the sources again.
    let again = fixture
        .run(
            &ids[..2],
            Operation::Move,
            &HashMap::new(),
            &FakeTrash::default(),
            &FileCopier,
        )
        .unwrap();
    assert!(
        again
            .transferred
            .iter()
            .all(|t| t.existing && t.source_error.is_none())
    );
    assert!(fixture.names().is_empty());
}

#[test]
fn a_move_of_a_file_already_there_sends_the_source_to_the_bin_without_writing() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    fixture.copy(&[id]);
    let before = snapshot(&fixture.output());
    let trash = FakeTrash::default();
    let answer = fixture
        .run(&[id], Operation::Move, &HashMap::new(), &trash, &FileCopier)
        .unwrap();
    assert!(answer.transferred[0].existing);
    assert_eq!(answer.transferred[0].source_error, None);
    assert_eq!(trash.called_names(), ["a.jpg"]);
    assert_eq!(snapshot(&fixture.output()), before);
    assert!(fixture.names().is_empty());
}

#[test]
fn a_source_edited_while_it_is_copied_is_never_published() {
    for operation in [Operation::Copy, Operation::Move] {
        let fixture = Fixture::new(&[DATED]);
        let id = fixture.id_of("a.jpg");
        let source = fixture.photos().join("a.jpg");
        // The user saves the photo again right after it was read: the copy verifies against the
        // bytes it was read from, but it is not the file that was checked any more.
        let copier = HookCopier::new(|_, _| {
            let mut file = fs::OpenOptions::new().append(true).open(&source)?;
            file.write_all(b"edited")
        });
        let trash = FakeTrash::default();
        let answer = fixture
            .run(&[id], operation, &HashMap::new(), &trash, &copier)
            .unwrap();
        assert_eq!(
            answer.failed,
            [failure(id, "copy_verification_failed")],
            "{operation:?}"
        );
        assert!(answer.transferred.is_empty() && answer.skipped.is_empty());
        assert!(
            fixture.output_files().is_empty(),
            "no copy, no temporary file"
        );
        assert!(trash.called_names().is_empty());
        assert!(source.exists());
        assert_eq!(fixture.names(), ["a.jpg"]);
    }
}

#[test]
fn a_source_touched_or_swapped_between_the_check_and_the_open_is_not_copied() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    let config = fixture.config();
    let inputs = vec![paths::resolve(&fixture.photos())];
    let template = parse_template(&config).unwrap();
    let destination = Destination::resolve(&config, &inputs);
    let record = fixture.store().get(ids[0]).unwrap().unwrap();
    let prepared = prepare(&record, &inputs, &template, &destination).unwrap();
    let dir = fixture.tmp.path().join("staging");
    fs::create_dir(&dir).unwrap();

    // The path now leads to another file of another size (a rename, a replacement).
    fs::copy(
        fixture.photos().join("b.jpg"),
        fixture.photos().join("a.jpg"),
    )
    .unwrap();
    assert_eq!(
        stage(&FileCopier, &prepared.file.path, &dir, &prepared.snapshot).unwrap_err(),
        "copy_verification_failed"
    );
    assert!(fs::read_dir(&dir).unwrap().next().is_none());
}

#[test]
fn a_source_that_changes_after_it_was_published_is_kept_by_a_move() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    let config = fixture.config();
    let inputs = vec![paths::resolve(&fixture.photos())];
    let template = parse_template(&config).unwrap();
    let destination = Destination::resolve(&config, &inputs);
    let record = fixture.store().get(id).unwrap().unwrap();
    let prepared = prepare(&record, &inputs, &template, &destination).unwrap();
    let trash = FakeTrash::default();

    // Edited (same size, other time), or replaced by a different file: kept.
    File::options()
        .write(true)
        .open(fixture.photos().join("a.jpg"))
        .unwrap()
        .set_modified(prepared.snapshot.modified + Duration::from_secs(60))
        .unwrap();
    assert_eq!(
        take_source(&prepared, &trash),
        Err("copy_verification_failed")
    );
    assert!(trash.called_names().is_empty());
    fs::remove_file(fixture.photos().join("a.jpg")).unwrap();
    assert_eq!(take_source(&prepared, &trash), Err("file_not_found"));
    assert!(trash.called_names().is_empty());

    // Unchanged: it goes.
    let again = Fixture::new(&[DATED]);
    let record = again.store().get(again.id_of("a.jpg")).unwrap().unwrap();
    let inputs = vec![paths::resolve(&again.photos())];
    let destination = Destination::resolve(&again.config(), &inputs);
    let prepared = prepare(&record, &inputs, &template, &destination).unwrap();
    assert_eq!(take_source(&prepared, &trash), Ok(()));
    assert_eq!(trash.called_names(), ["a.jpg"]);
}

// --- Is the target the source? --------------------------------------------------------------

/// The destination holds the source itself (a hard link stands in for an alias of the input
/// folder that `canonicalize` does not unify: a share, a host alias).
fn with_the_source_at_the_target() -> (Fixture, i64, PathBuf) {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    let target = fixture.output().join("2024").join("07").join("a.jpg");
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::hard_link(fixture.photos().join("a.jpg"), &target).unwrap();
    (fixture, id, target)
}

#[test]
fn the_source_itself_at_the_target_is_never_taken_for_an_earlier_copy() {
    for operation in [Operation::Copy, Operation::Move] {
        for choice in [
            None,
            Some(ConflictChoice::Skip),
            Some(ConflictChoice::KeepBoth),
        ] {
            let (fixture, id, target) = with_the_source_at_the_target();
            let before = user_files(&fixture);
            let choices: HashMap<i64, ConflictChoice> =
                choice.map(|choice| (id, choice)).into_iter().collect();
            let trash = FakeTrash::default();

            let answer = fixture
                .run(&[id], operation, &choices, &trash, &FileCopier)
                .unwrap();

            let what = format!("{operation:?} {choice:?}");
            assert_eq!(
                answer.failed,
                [failure(id, "outside_output_folder")],
                "{what}"
            );
            assert!(
                answer.transferred.is_empty() && answer.skipped.is_empty(),
                "{what}"
            );
            // Not trashed, nothing written, nothing changed, the image is still in the library.
            assert!(trash.called_names().is_empty(), "{what}");
            assert_eq!(user_files(&fixture), before, "{what}");
            assert!(target.exists() && fixture.photos().join("a.jpg").exists());
            assert_eq!(fixture.names(), ["a.jpg"], "{what}");
        }
    }
}

#[test]
fn the_plan_says_so_too_and_a_different_file_with_the_same_bytes_is_still_already_there() {
    let (fixture, id, _) = with_the_source_at_the_target();
    let plan = fixture.plan(&[id]);
    assert_eq!(plan[0].status, PlanStatus::Error);
    assert_eq!(plan[0].code, Some("outside_output_folder"));
    assert_eq!(
        plan[0].target.as_deref(),
        Some(&*fixture.shown("2024/07/a.jpg"))
    );

    // A real copy (another file) is what `alreadyThere` is about.
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    fixture.copy(&[id]);
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::AlreadyThere);
}

#[test]
fn keep_both_never_steps_onto_the_source_either() {
    let (fixture, id, target) = with_the_source_at_the_target();
    // The name is taken by another file, and the first alternative is the source itself.
    fs::remove_file(&target).unwrap();
    fs::write(&target, b"another file").unwrap();
    fs::hard_link(
        fixture.photos().join("a.jpg"),
        target.with_file_name("a (1).jpg"),
    )
    .unwrap();
    let trash = FakeTrash::default();
    let answer = fixture
        .run(
            &[id],
            Operation::Move,
            &choice(id, ConflictChoice::KeepBoth),
            &trash,
            &FileCopier,
        )
        .unwrap();
    assert_eq!(answer.failed, [failure(id, "outside_output_folder")]);
    assert!(trash.called_names().is_empty());
    assert_eq!(fixture.names(), ["a.jpg"]);
}

// --- The index hash, long names and the cost of keepBoth ------------------------------------

#[test]
fn the_index_hash_is_only_trusted_for_the_file_it_describes() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    fixture.copy(&[id]);
    {
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.execute("UPDATE images SET content_hash = ?1", ["0".repeat(64)])
            .unwrap();
    }
    // As scanned (same size, same time): the index is believed, whatever the target holds.
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::Conflict);
    // Edited in place with the same size, and the clock moves on: the file is read instead.
    let source = fixture.photos().join("a.jpg");
    let modified = fs::metadata(&source).unwrap().modified().unwrap();
    File::options()
        .write(true)
        .open(&source)
        .unwrap()
        .set_modified(modified + Duration::from_secs(10))
        .unwrap();
    assert_eq!(fixture.plan(&[id])[0].status, PlanStatus::AlreadyThere);
}

#[test]
fn a_name_that_will_be_too_long_is_an_error_in_the_plan_and_in_the_transfer() {
    let fixture = Fixture::with_template(&[], "{year}/0123456789a{filename}");
    let long = "n".repeat(230) + ".jpg";
    write_jpeg_with_exif(
        &fixture.photos().join(&long),
        &blob_image(40, 40, 1),
        &ExifSpec {
            date_original: Some("2024:07:14 10:30:05"),
            ..ExifSpec::default()
        },
    );
    write_jpeg_with_exif(
        &fixture.photos().join("short.jpg"),
        &blob_image(40, 40, 2),
        &ExifSpec {
            date_original: Some("2024:07:14 10:30:05"),
            ..ExifSpec::default()
        },
    );
    fixture.scan();
    let ids = fixture.ids(&[long.as_str(), "short.jpg"]);
    // 11 + 234 = 245: fits. Now one that does not.
    assert_eq!(fixture.plan(&ids)[0].status, PlanStatus::Ready);
    let too_long = "m".repeat(246) + ".jpg";
    write_jpeg(&fixture.photos().join(&too_long), &blob_image(40, 40, 3));
    fixture.scan();
    let ids = fixture.ids(&[too_long.as_str(), "short.jpg"]);
    let plan = fixture.plan(&ids);
    assert_eq!(
        (plan[0].status, plan[0].code),
        (PlanStatus::Error, Some("copy_failed"))
    );
    assert_eq!(plan[1].status, PlanStatus::Ready);
    let answer = fixture.copy(&ids);
    assert_eq!(answer.failed, [failure(ids[0], "copy_failed")]);
    assert_eq!(answer.transferred.len(), 1);
    assert_eq!(fixture.output_files().len(), 1);
}

#[test]
fn keep_both_names_stay_within_the_limit_of_a_name() {
    let fixture = Fixture::with_template(&[], "{year}/{filename}");
    let name = "n".repeat(251) + ".jpg";
    write_jpeg_with_exif(
        &fixture.photos().join(&name),
        &blob_image(40, 40, 1),
        &ExifSpec {
            date_original: Some("2024:07:14 10:30:05"),
            ..ExifSpec::default()
        },
    );
    fixture.scan();
    let id = fixture.id_of(&name);
    let target = fixture.output().join("2024").join(&name);
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(&target, b"another file").unwrap();
    let answer = fixture
        .run(
            &[id],
            Operation::Copy,
            &choice(id, ConflictChoice::KeepBoth),
            &FakeTrash::default(),
            &FileCopier,
        )
        .unwrap();
    assert_eq!(answer.transferred.len(), 1, "{answer:?}");
    let written = Path::new(&answer.transferred[0].target)
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert!(written.ends_with(" (1).jpg"), "{written}");
    assert_eq!(written.encode_utf16().count(), 255);
    assert_eq!(fixture.output_files().len(), 2);
}

/// A conflict at `a.jpg` and files of the size of the source (other bytes) at the first
/// `same_size` alternatives, and of another size at the `small` ones that follow.
fn with_alternatives(same_size: usize, small: usize) -> (Fixture, i64, PathBuf) {
    let (fixture, id, target) = with_conflict();
    let size = fs::metadata(fixture.photos().join("a.jpg")).unwrap().len() as usize;
    for n in 1..=same_size {
        fs::write(
            target.with_file_name(format!("a ({n}).jpg")),
            vec![7u8; size],
        )
        .unwrap();
    }
    for n in same_size + 1..=same_size + small {
        fs::write(target.with_file_name(format!("a ({n}).jpg")), b"tiny").unwrap();
    }
    (fixture, id, target)
}

fn keep_both(fixture: &Fixture, id: i64) -> Result<Transfer, TransferError> {
    fixture.run(
        &[id],
        Operation::Copy,
        &choice(id, ConflictChoice::KeepBoth),
        &FakeTrash::default(),
        &FileCopier,
    )
}

#[test]
fn keep_both_reads_a_bounded_number_of_files_of_the_same_size() {
    // At the bound: sixteen candidates were read, the next name is free and costs nothing.
    let (fixture, id, _) = with_alternatives(MAX_HASHED_ALTERNATIVES, 0);
    let answer = keep_both(&fixture, id).unwrap();
    assert_eq!(
        answer.transferred[0].target,
        fixture.shown(&format!("2024/07/a ({}).jpg", MAX_HASHED_ALTERNATIVES + 1))
    );

    // One more file of that size: the image fails, nothing is written.
    let (fixture, id, _) = with_alternatives(MAX_HASHED_ALTERNATIVES + 1, 0);
    let before = fixture.output_files();
    let answer = keep_both(&fixture, id).unwrap();
    assert_eq!(answer.failed, [failure(id, "copy_failed")]);
    assert_eq!(fixture.output_files(), before);
}

#[test]
fn keep_both_steps_over_many_names_that_cost_nothing_to_look_at() {
    // Files of another size are only stat-ed: a hundred of them do not spend the bound.
    let (fixture, id, _) = with_alternatives(3, 100);
    let answer = keep_both(&fixture, id).unwrap();
    assert_eq!(
        answer.transferred[0].target,
        fixture.shown("2024/07/a (104).jpg")
    );
}

#[test]
fn a_failed_copy_never_moves_the_source() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    let copier = HookCopier::new(|_, temp| {
        temp.set_len(3)?;
        Ok(())
    });
    let trash = FakeTrash::default();
    let answer = fixture
        .run(&[id], Operation::Move, &HashMap::new(), &trash, &copier)
        .unwrap();
    assert_eq!(answer.failed, [failure(id, "copy_verification_failed")]);
    assert!(trash.called_names().is_empty());
    assert_eq!(fixture.names(), ["a.jpg"]);
}

// --- Verification and partial files ---------------------------------------------------------

#[test]
fn a_copy_that_does_not_verify_leaves_no_file_in_the_destination() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    // The first copy is damaged on its way to the disk, the second is fine.
    let copier = HookCopier::new(|source, temp| {
        if source.ends_with("a.jpg") {
            temp.write_all(b"junk")?;
        }
        Ok(())
    });
    let answer = fixture
        .run(
            &ids,
            Operation::Copy,
            &HashMap::new(),
            &FakeTrash::default(),
            &copier,
        )
        .unwrap();
    assert_eq!(answer.failed, [failure(ids[0], "copy_verification_failed")]);
    assert_eq!(answer.transferred.len(), 1);
    // Only the good copy: no partial file, no temporary file (the folder of the bad one may stay).
    assert_eq!(fixture.output_files(), ["2023/01/b.jpg"]);
}

#[test]
fn a_copy_that_fails_leaves_no_partial_file_and_does_not_stop_the_others() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    struct Failing;
    impl Copier for Failing {
        fn copy(&self, source: &Path, temp: &mut File, expected: &Snapshot) -> io::Result<Copied> {
            if source.ends_with("a.jpg") {
                temp.write_all(b"half of the bytes")?;
                return Err(io::Error::from_raw_os_error(112));
            }
            FileCopier.copy(source, temp, expected)
        }
    }
    let answer = fixture
        .run(
            &ids,
            Operation::Copy,
            &HashMap::new(),
            &FakeTrash::default(),
            &Failing,
        )
        .unwrap();
    assert_eq!(answer.failed, [failure(ids[0], "disk_full")]);
    assert_eq!(fixture.output_files(), ["2023/01/b.jpg"]);
}

#[test]
fn a_missing_or_locked_source_fails_that_image_only() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    fs::remove_file(fixture.photos().join("a.jpg")).unwrap();
    let answer = fixture.copy(&ids);
    assert_eq!(answer.failed, [failure(ids[0], "file_not_found")]);
    assert_eq!(answer.transferred.len(), 1);
    // Nothing was created for the failed one (not even its folders).
    assert_eq!(fixture.output_files(), ["2023/01/b.jpg"]);
    assert!(!fixture.output().join("2024").exists());
}

#[test]
fn io_failures_have_their_own_codes() {
    assert_eq!(io_code(&io::Error::from_raw_os_error(32)), "file_in_use");
    assert_eq!(io_code(&io::Error::from_raw_os_error(33)), "file_in_use");
    assert_eq!(io_code(&io::Error::from_raw_os_error(112)), "disk_full");
    assert_eq!(io_code(&io::Error::from_raw_os_error(39)), "disk_full");
    assert_eq!(
        io_code(&io::Error::from(io::ErrorKind::NotFound)),
        "file_not_found"
    );
    assert_eq!(
        io_code(&io::Error::from(io::ErrorKind::PermissionDenied)),
        "copy_permission_denied"
    );
    assert_eq!(io_code(&io::Error::other("x")), "copy_failed");
}

// --- Safety checks --------------------------------------------------------------------------

#[test]
fn a_source_outside_the_input_folders_or_that_is_a_link_is_refused_and_nothing_is_written() {
    let fixture = Fixture::new(&[DATED]);
    fs::create_dir_all(fixture.outside()).unwrap();
    let elsewhere = fixture.outside().join("elsewhere.jpg");
    write_jpeg(&elsewhere, &blob_image(32, 32, 3));
    // `photos\..\outside\x.jpg` looks like it starts in the input folder.
    let sneaky = fixture
        .photos()
        .join("..")
        .join("outside")
        .join("elsewhere.jpg");
    let mut ids = vec![add_row(&fixture, &elsewhere), add_row(&fixture, &sneaky)];
    let folder = fixture.photos().join("folder.jpg");
    fs::create_dir_all(&folder).unwrap();
    ids.push(add_row(&fixture, &folder));
    let link = fixture.photos().join("symlink.jpg");
    if make_file_symlink(&link, &elsewhere) {
        ids.push(add_row(&fixture, &link));
    }
    let junction = fixture.photos().join("junction");
    if make_junction(&junction, &fixture.outside()) {
        ids.push(add_row(&fixture, &junction.join("elsewhere.jpg")));
    }
    let trash = FakeTrash::default();
    let answer = fixture
        .run(&ids, Operation::Move, &HashMap::new(), &trash, &FileCopier)
        .unwrap();
    assert!(answer.transferred.is_empty());
    assert_eq!(answer.failed.len(), ids.len());
    assert!(
        answer
            .failed
            .iter()
            .all(|f| f.code == "outside_input_folders" || f.code == "not_a_regular_file")
    );
    assert!(trash.called_names().is_empty());
    assert!(!fixture.output().exists(), "nothing was created");
    assert!(elsewhere.exists());
}

#[test]
fn a_target_never_escapes_the_output_folder_whatever_the_names_hold() {
    // A folder named `..` or with separators and a file with reserved or hostile names.
    let fixture = Fixture::with_template(&[], "{original_folder}/{camera}/{filename}");
    let weird = fixture.photos().join("a b");
    write_jpeg_with_exif(
        &weird.join("con.jpg"),
        &blob_image(32, 32, 1),
        &ExifSpec {
            make: Some(".."),
            model: Some("..\\..\\x/y"),
            ..ExifSpec::default()
        },
    );
    fixture.scan();
    let ids = [fixture.store().list(SortKey::Path, 0, 10).unwrap()[0].id];
    fixture.copy(&ids);
    let files = fixture.output_files();
    assert_eq!(files.len(), 1, "{files:?}");
    assert!(files[0].ends_with("/_con.jpg"), "{files:?}");
    // Dots inside a name are fine, a segment that is only dots is not.
    assert!(
        files[0]
            .split('/')
            .all(|part| !part.is_empty() && !part.trim_matches('.').is_empty()),
        "{files:?}"
    );
    assert!(files[0].starts_with("a b/.._.._x_y/"), "{files:?}");
    // Everything written is under the output folder; nothing next to it.
    let siblings: Vec<_> = fs::read_dir(fixture.tmp.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        !siblings.iter().any(|name| name == "x" || name == "y"),
        "{siblings:?}"
    );
}

#[test]
fn an_output_folder_that_is_an_input_folder_is_never_written() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    let mut config = fixture.config();
    config.output_folder = fixture.photos();
    let (cache, thumbnails, previews) = (fixture.cache(), fixture.thumbnails(), fixture.previews());
    let sources = snapshot(&fixture.photos());
    let trash = FakeTrash::default();
    let answer = transfer(
        &fixture.job,
        &Folders {
            cache: &cache,
            thumbnails: &thumbnails,
            previews: &previews,
        },
        &config,
        Request {
            ids: &[id],
            operation: Operation::Move,
            conflict_choices: &HashMap::new(),
        },
        Effects {
            trash: &trash,
            copier: &FileCopier,
        },
    )
    .unwrap();
    assert_eq!(answer.failed, [failure(id, "outside_output_folder")]);
    assert!(trash.called_names().is_empty());
    assert_eq!(snapshot(&fixture.photos()), sources);
}

// --- Arguments and splitting ----------------------------------------------------------------

#[test]
fn bad_input_fails_the_whole_call_and_writes_nothing() {
    let fixture = Fixture::new(&[DATED]);
    let before = user_files(&fixture);
    let run = |ids: &[i64]| {
        fixture.run(
            ids,
            Operation::Copy,
            &HashMap::new(),
            &FakeTrash::default(),
            &FileCopier,
        )
    };
    assert_eq!(run(&[]).unwrap_err().code(), "invalid_argument");
    let too_many: Vec<i64> = (1..=MAX_TRANSFERRED_IMAGES as i64 + 1).collect();
    assert_eq!(run(&too_many).unwrap_err().code(), "invalid_argument");
    let at_limit: Vec<i64> = (10_000..10_000 + MAX_TRANSFERRED_IMAGES as i64).collect();
    let answer = run(&at_limit).unwrap();
    assert_eq!(answer.failed.len(), MAX_TRANSFERRED_IMAGES);
    assert_eq!(user_files(&fixture), before);
}

#[test]
fn unknown_removed_and_repeated_ids_are_reported_or_counted_once() {
    let fixture = Fixture::new(&[
        DATED,
        ("b.jpg", Some("2023:01:02 03:04:05")),
        ("c.jpg", Some("2022:01:01 00:00:00")),
    ]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    removal::remove(&fixture.cache(), &[ids[1]]).unwrap();
    let answer = fixture.copy(&[ids[0], 9999, ids[1], ids[0], ids[2], 9999]);
    assert_eq!(
        answer.transferred.iter().map(|t| t.id).collect::<Vec<_>>(),
        [ids[0], ids[2]]
    );
    assert_eq!(
        answer.failed,
        [
            failure(9999, "image_not_found"),
            failure(ids[1], "image_not_found")
        ]
    );
    assert_eq!(fixture.output_files(), ["2022/01/c.jpg", "2024/07/a.jpg"]);
}

#[test]
fn a_big_selection_is_sent_in_calls_of_at_most_the_limit() {
    // The caller splits; each call is independent and the second finds what the first wrote.
    let fixture = Fixture::new(&[
        DATED,
        ("b.jpg", Some("2023:01:02 03:04:05")),
        ("c.jpg", Some("2022:01:01 00:00:00")),
    ]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    let first = fixture.copy(&ids[..2]);
    let second = fixture.copy(&ids[1..]);
    assert_eq!(first.transferred.len(), 2);
    assert!(
        second
            .transferred
            .iter()
            .all(|t| t.existing || t.id == ids[2])
    );
    assert_eq!(fixture.output_files().len(), 3);
}

#[test]
fn without_an_index_every_image_is_not_found() {
    let tmp = tempfile::tempdir().unwrap();
    let job = LibraryJob::new();
    let (cache, thumbnails, previews) = (
        tmp.path().join("cache"),
        tmp.path().join("thumbnails"),
        tmp.path().join("previews"),
    );
    let config = Config {
        inputs: vec![tmp.path().join("in")],
        output_folder: tmp.path().join("out"),
        path_template: "{year}/{filename}".into(),
    };
    let answer = transfer(
        &job,
        &Folders {
            cache: &cache,
            thumbnails: &thumbnails,
            previews: &previews,
        },
        &config,
        Request {
            ids: &[1, 2],
            operation: Operation::Copy,
            conflict_choices: &HashMap::new(),
        },
        Effects {
            trash: &FakeTrash::default(),
            copier: &FileCopier,
        },
    )
    .unwrap();
    assert_eq!(
        answer.failed,
        [failure(1, "image_not_found"), failure(2, "image_not_found")]
    );
    assert!(!tmp.path().join("cache").exists() && !tmp.path().join("out").exists());
}

// --- Reset and the gate ---------------------------------------------------------------------

/// Begins a reset, deletes the session directory and ends the reset, the way `session_reset` does.
fn reset(fixture: &Fixture) {
    let guard = fixture.job.begin_reset(Duration::from_secs(10)).unwrap();
    fs::remove_dir_all(fixture.session()).unwrap();
    drop(guard);
}

#[test]
fn a_reset_between_two_files_stops_the_next_one_and_reports_what_was_done() {
    let fixture = Fixture::new(&[
        DATED,
        ("b.jpg", Some("2023:01:02 03:04:05")),
        ("c.jpg", Some("2022:01:01 00:00:00")),
    ]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    let copier = HookCopier::new(|_, _| {
        reset(&fixture);
        Ok(())
    });
    let trash = FakeTrash::default();
    // Only the first call of the hook resets: the session is gone for the rest.
    let answer = fixture
        .run(&ids, Operation::Move, &HashMap::new(), &trash, &copier)
        .unwrap();
    // The file that was being copied is finished (never interrupted in the middle), its source
    // is in the bin, the others were not started.
    assert_eq!(copier.count(), 1);
    assert_eq!(answer.transferred.len(), 1);
    assert_eq!(answer.transferred[0].id, ids[0]);
    assert_eq!(answer.transferred[0].source_error, None);
    assert_eq!(
        answer.skipped,
        [skipped(ids[1], "cancelled"), skipped(ids[2], "cancelled")]
    );
    assert_eq!(fixture.output_files(), ["2024/07/a.jpg"]);
    assert_eq!(trash.called_names(), ["a.jpg"]);
    // The index was not written and the session directory was not recreated.
    assert!(!fixture.session().exists());
}

#[test]
fn a_reset_before_the_first_file_is_an_error_when_nothing_was_done() {
    let fixture = Fixture::new(&[DATED, ("b.jpg", Some("2023:01:02 03:04:05"))]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    // The first copy fails (so nothing is written) and a reset begins meanwhile.
    struct FailingThenReset<'a>(&'a Fixture);
    impl Copier for FailingThenReset<'_> {
        fn copy(&self, _: &Path, _: &mut File, _: &Snapshot) -> io::Result<Copied> {
            reset(self.0);
            Err(io::Error::other("boom"))
        }
    }
    let error = fixture
        .run(
            &ids,
            Operation::Copy,
            &HashMap::new(),
            &FakeTrash::default(),
            &FailingThenReset(&fixture),
        )
        .unwrap_err();
    assert_eq!(error, TransferError::Cancelled);
    assert_eq!(error.code(), "transfer_cancelled");
    assert!(fixture.output_files().is_empty());
    assert!(!fixture.session().exists());
}

#[test]
fn a_call_that_ends_after_a_reset_and_a_new_session_writes_nothing_in_the_new_one() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    // The only file is copied, then the session is reset and a new one is indexed before the move
    // takes the gate again: its token stays cancelled.
    let copier = HookCopier::new(|_, _| {
        reset(&fixture);
        write_jpeg(&fixture.photos().join("new.jpg"), &blob_image(48, 32, 20));
        fixture.scan();
        Ok(())
    });
    let trash = FakeTrash::default();
    let answer = fixture
        .run(&[id], Operation::Move, &HashMap::new(), &trash, &copier)
        .unwrap();
    // The file moved, whatever happens to the session, and is reported.
    assert_eq!(answer.transferred.len(), 1);
    assert_eq!(trash.called_names(), ["a.jpg"]);
    // The new index was left alone: it still has the row of the file that moved (the next scan
    // finds it gone), its image and its thumbnails, and nothing of it was removed.
    assert_eq!(fixture.names(), ["a.jpg", "new.jpg"]);
    assert_eq!(fs::read_dir(fixture.thumbnails()).unwrap().count(), 2);
}

#[test]
fn the_gate_is_not_held_while_a_file_is_read_or_written() {
    let fixture = Fixture::new(&[DATED]);
    let id = fixture.id_of("a.jpg");
    // While the copy runs, the write side of the gate (a reset) can be taken at once.
    let job = fixture.job.clone();
    let copier = HookCopier::new(move |_, _| {
        let (tx, rx) = std::sync::mpsc::channel();
        let job = job.clone();
        std::thread::spawn(move || {
            let guard = job.begin_reset(Duration::from_secs(10)).unwrap();
            drop(guard);
            let _ = tx.send(());
        });
        rx.recv_timeout(Duration::from_secs(5))
            .expect("a reset waited for a file that was being copied");
        Ok(())
    });
    let answer = fixture
        .run(
            &[id],
            Operation::Copy,
            &HashMap::new(),
            &FakeTrash::default(),
            &copier,
        )
        .unwrap();
    // The file in progress is finished and reported; nothing else was affected.
    assert_eq!(answer.transferred.len(), 1);
}
