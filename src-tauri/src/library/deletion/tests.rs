use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::Connection;

use super::*;
use crate::library::cluster;
use crate::library::index::{ImageData, SortKey, index_path};
use crate::library::pipeline::Options;
use crate::library::recycle_bin::TrashError;
use crate::library::removal;
use crate::library::testutil::{blob_image, make_file_symlink, make_junction, write_jpeg};
use crate::library::{CancelToken, run_in_dirs};

/// A fake Recycle Bin: records the paths it is asked for and, for the ones that succeed, takes
/// the file away (as a move does). The real one is never used by a test.
#[derive(Default)]
struct FakeTrash {
    calls: Mutex<Vec<PathBuf>>,
    /// File names (lower case) that fail, with the failure.
    failing: Mutex<Vec<(String, TrashError)>>,
}

impl FakeTrash {
    fn fail(&self, name: &str, error: TrashError) {
        self.failing.lock().unwrap().push((name.to_string(), error));
    }

    fn calls(&self) -> Vec<PathBuf> {
        self.calls.lock().unwrap().clone()
    }

    fn called_names(&self) -> Vec<String> {
        self.calls()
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

/// A session folder with an index, thumbnails, previews, a folder of photos and one outside the
/// inputs.
struct Fixture {
    tmp: tempfile::TempDir,
    job: LibraryJob,
}

impl Fixture {
    fn new(names: &[&str]) -> Self {
        let fixture = Self {
            tmp: tempfile::tempdir().unwrap(),
            job: LibraryJob::new(),
        };
        fs::create_dir_all(fixture.photos()).unwrap();
        for (n, name) in names.iter().enumerate() {
            write_jpeg(
                &fixture.photos().join(name),
                &blob_image(48, 32, n as u64 + 1),
            );
        }
        fixture.scan();
        fixture
    }

    fn photos(&self) -> PathBuf {
        self.tmp.path().join("photos")
    }

    fn outside(&self) -> PathBuf {
        self.tmp.path().join("outside")
    }

    fn cache(&self) -> PathBuf {
        self.tmp.path().join("session").join("cache")
    }

    fn thumbnails(&self) -> PathBuf {
        self.tmp.path().join("session").join("thumbnails")
    }

    fn previews(&self) -> PathBuf {
        self.tmp.path().join("session").join("previews")
    }

    fn inputs(&self) -> Vec<PathBuf> {
        vec![self.photos()]
    }

    fn scan(&self) {
        run_in_dirs(
            &self.inputs(),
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

    /// The id of a photo of `photos/` (read from the table, removed or not).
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

    fn folders(&self) -> (PathBuf, PathBuf, PathBuf) {
        (self.cache(), self.thumbnails(), self.previews())
    }

    fn delete(&self, ids: &[i64], trash: &dyn Trash) -> Result<Deleted, DeletionError> {
        let (cache, thumbnails, previews) = self.folders();
        delete(
            &self.job,
            &Folders {
                cache: &cache,
                thumbnails: &thumbnails,
                previews: &previews,
            },
            &self.inputs(),
            ids,
            trash,
        )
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

    fn count_rows(&self, sql: &str) -> i64 {
        let conn = Connection::open(index_path(&self.cache())).unwrap();
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    /// Makes the preview of an image the way `library_preview` does (the real call, which reads
    /// the original).
    fn preview_of(&self, id: i64) -> PathBuf {
        PathBuf::from(preview::for_image(&self.job, &self.cache(), &self.previews(), id).unwrap())
    }

    fn thumbnail_files(&self) -> usize {
        fs::read_dir(self.thumbnails())
            .map(|entries| entries.count())
            .unwrap_or(0)
    }
}

fn failure(id: i64, code: &'static str) -> DeleteFailure {
    DeleteFailure { id, code }
}

// --- What a deletion does -------------------------------------------------------------------

#[test]
fn the_files_go_to_the_trash_and_the_images_leave_everything() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
    // `a` and `c` are in a cluster, `c` has a preview and a thumbnail.
    let preview = fixture.preview_of(ids[2]);
    let thumbnail_of_c = fixture
        .store()
        .get(ids[2])
        .unwrap()
        .unwrap()
        .thumbnail
        .clone()
        .unwrap();
    assert!(fixture.thumbnails().join(&thumbnail_of_c).is_file());
    cluster::create(&fixture.cache(), &[ids[0], ids[2]]).unwrap();
    let generation = fixture.job.similarity().generation();
    let epoch = fixture.job.similarity().epoch();

    let trash = FakeTrash::default();
    let answer = fixture.delete(&[ids[2], ids[0]], &trash).unwrap();

    // In the order asked, and the shell got the files themselves.
    assert_eq!(answer.deleted, [ids[2], ids[0]]);
    assert!(answer.failed.is_empty());
    assert_eq!(trash.called_names(), ["c.jpg", "a.jpg"]);
    assert!(!fixture.photos().join("a.jpg").exists());
    assert!(!fixture.photos().join("c.jpg").exists());
    assert!(fixture.photos().join("b.jpg").exists());
    // Gone from the library, the clusters, the thumbnails and the previews.
    assert_eq!(fixture.names(), ["b.jpg", "d.jpg"]);
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM images"), 2);
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        0
    );
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM clusters"), 0);
    assert!(!fixture.thumbnails().join(&thumbnail_of_c).exists());
    assert_eq!(fixture.thumbnail_files(), 2);
    assert!(!preview.exists());
    // The cached similarity orders are out of date, the ids are still valid.
    assert!(fixture.job.similarity().generation() > generation);
    assert_eq!(fixture.job.similarity().epoch(), epoch);
}

#[test]
fn the_files_the_trash_is_given_are_inside_the_input_folders() {
    let fixture = Fixture::new(&["a.jpg"]);
    let trash = FakeTrash::default();
    fixture.delete(&[fixture.id_of("a.jpg")], &trash).unwrap();
    let [path] = trash.calls().try_into().unwrap();
    let photos = fs::canonicalize(fixture.photos()).unwrap();
    assert_eq!(path, photos.join("a.jpg"));
}

#[test]
fn a_failure_leaves_the_image_untouched_and_does_not_stop_the_others() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg"]);
    cluster::create(&fixture.cache(), &[ids[1], ids[2]]).unwrap();
    let before = fixture.store().get(ids[1]).unwrap().unwrap();

    let trash = FakeTrash::default();
    trash.fail("b.jpg", TrashError::InUse);
    trash.fail("d.jpg", TrashError::AccessDenied);
    trash.fail("e.jpg", TrashError::RecycleBinUnavailable);
    trash.fail("f.jpg", TrashError::Failed("boom".into()));
    let answer = fixture.delete(&ids, &trash).unwrap();

    assert_eq!(answer.deleted, [ids[0], ids[2]]);
    assert_eq!(
        answer.failed,
        [
            failure(ids[1], "file_in_use"),
            failure(ids[3], "permission_denied"),
            failure(ids[4], "recycle_bin_unavailable"),
            failure(ids[5], "trash_failed"),
        ]
    );
    // Every image was tried, in order, and the failed ones are exactly as they were.
    assert_eq!(trash.called_names().len(), 6);
    assert_eq!(fixture.names(), ["b.jpg", "d.jpg", "e.jpg", "f.jpg"]);
    assert_eq!(
        fixture.store().get(ids[1]).unwrap().unwrap().path,
        before.path
    );
    assert!(fixture.photos().join("b.jpg").exists());
    // The cluster keeps the failed image (it is the only one left in it).
    let members = cluster::members(&fixture.cache(), before.cluster_id.unwrap()).unwrap();
    assert_eq!(members.images.len(), 1);
}

#[test]
fn a_vanished_file_stays_in_the_library_as_not_found() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    fs::remove_file(fixture.photos().join("a.jpg")).unwrap();
    let trash = FakeTrash::default();
    let answer = fixture.delete(&ids, &trash).unwrap();
    assert_eq!(answer.deleted, [ids[1]]);
    assert_eq!(answer.failed, [failure(ids[0], "file_not_found")]);
    assert_eq!(trash.called_names(), ["b.jpg"]);
    assert_eq!(fixture.names(), ["a.jpg"]);
}

#[test]
fn a_changed_file_is_moved_all_the_same() {
    let fixture = Fixture::new(&["a.jpg"]);
    let id = fixture.id_of("a.jpg");
    // The file changed after the scan: the row holds the old size and time.
    write_jpeg(&fixture.photos().join("a.jpg"), &blob_image(200, 100, 9));
    let trash = FakeTrash::default();
    let answer = fixture.delete(&[id], &trash).unwrap();
    assert_eq!(answer.deleted, [id]);
    assert!(fixture.names().is_empty());
    assert_eq!(fixture.thumbnail_files(), 0);
}

#[test]
fn unknown_removed_and_repeated_ids_are_reported_or_counted_once() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg", "c.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    removal::remove(&fixture.cache(), &[ids[1]]).unwrap();
    let trash = FakeTrash::default();

    let answer = fixture
        .delete(&[ids[0], 9999, ids[1], ids[0], ids[2], 9999], &trash)
        .unwrap();

    assert_eq!(answer.deleted, [ids[0], ids[2]]);
    assert_eq!(
        answer.failed,
        [
            failure(9999, "image_not_found"),
            failure(ids[1], "image_not_found")
        ]
    );
    // A removed image's file is never touched, and a repeated id is moved once.
    assert_eq!(trash.called_names(), ["a.jpg", "c.jpg"]);
    assert!(fixture.photos().join("b.jpg").exists());
    // Doing it again finds nothing: they are gone for good.
    let again = fixture.delete(&[ids[0]], &trash).unwrap();
    assert!(again.deleted.is_empty());
    assert_eq!(again.failed, [failure(ids[0], "image_not_found")]);
    assert_eq!(trash.calls().len(), 2);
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
    let folders = Folders {
        cache: &cache,
        thumbnails: &thumbnails,
        previews: &previews,
    };
    let trash = FakeTrash::default();
    let answer = delete(&job, &folders, &[], &[1, 2], &trash).unwrap();
    assert!(answer.deleted.is_empty());
    assert_eq!(
        answer.failed,
        [failure(1, "image_not_found"), failure(2, "image_not_found")]
    );
    assert!(trash.calls().is_empty());
    assert!(!tmp.path().join("cache").exists(), "nothing was created");
}

#[test]
fn bad_input_fails_the_whole_call_and_moves_nothing() {
    let fixture = Fixture::new(&["a.jpg"]);
    let trash = FakeTrash::default();
    let error = fixture.delete(&[], &trash).unwrap_err();
    assert_eq!(error.code(), "invalid_argument");
    let too_many: Vec<i64> = (1..=MAX_DELETED_IMAGES as i64 + 1).collect();
    let error = fixture.delete(&too_many, &trash).unwrap_err();
    assert_eq!(error.code(), "invalid_argument");
    // The limit itself is accepted (all unknown ids here).
    let at_limit: Vec<i64> = (10_000..10_000 + MAX_DELETED_IMAGES as i64).collect();
    let answer = fixture.delete(&at_limit, &trash).unwrap();
    assert_eq!(answer.failed.len(), MAX_DELETED_IMAGES);
    assert!(trash.calls().is_empty());
    assert_eq!(fixture.names(), ["a.jpg"]);
}

// --- Safety checks --------------------------------------------------------------------------

/// Adds a row for a file that is not in the input folders (the index is the authority, so a
/// corrupted or hostile row must still not make the application move it).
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

#[test]
fn a_path_outside_the_input_folders_is_refused() {
    let fixture = Fixture::new(&["a.jpg"]);
    fs::create_dir_all(fixture.outside()).unwrap();
    let elsewhere = fixture.outside().join("elsewhere.jpg");
    write_jpeg(&elsewhere, &blob_image(32, 32, 3));
    let output = fixture.tmp.path().join("sorted");
    fs::create_dir_all(&output).unwrap();
    write_jpeg(&output.join("out.jpg"), &blob_image(32, 32, 4));
    // A sibling folder whose name starts like the input folder.
    let sibling = fixture.tmp.path().join("photos-old");
    fs::create_dir_all(&sibling).unwrap();
    write_jpeg(&sibling.join("old.jpg"), &blob_image(32, 32, 5));
    // A relative path.
    let ids = [
        add_row(&fixture, &elsewhere),
        add_row(&fixture, &output.join("out.jpg")),
        add_row(&fixture, &sibling.join("old.jpg")),
        add_row(&fixture, Path::new("relative.jpg")),
    ];

    let trash = FakeTrash::default();
    let answer = fixture.delete(&ids, &trash).unwrap();

    assert!(answer.deleted.is_empty());
    assert!(
        answer
            .failed
            .iter()
            .all(|failure| failure.code == "outside_input_folders")
    );
    assert_eq!(answer.failed.len(), 4);
    assert!(trash.calls().is_empty());
    assert!(elsewhere.exists() && output.join("out.jpg").exists());
    // Refused images stay in the library.
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM images"), 5);
}

#[test]
fn files_in_the_recycle_bin_and_system_folders_are_refused_and_never_handed_to_the_shell() {
    let fixture = Fixture::new(&["a.jpg"]);
    let mut ids = Vec::new();
    let mut files = Vec::new();
    for folder in [
        "$RECYCLE.BIN/S-1-5-21-1/",
        "$recycle.bin/",
        "RECYCLER/",
        "System Volume Information/",
        "sub/$Recycle.Bin/",
    ] {
        let dir = fixture.photos().join(folder);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("$R1234.jpg");
        write_jpeg(&file, &blob_image(32, 32, 9));
        ids.push(add_row(&fixture, &file));
        files.push(file);
    }
    // A name that only looks like a system folder is an ordinary folder.
    let ordinary = fixture.photos().join("$RECYCLE.BIN.old");
    fs::create_dir_all(&ordinary).unwrap();
    write_jpeg(&ordinary.join("ok.jpg"), &blob_image(32, 32, 8));
    let ok = add_row(&fixture, &ordinary.join("ok.jpg"));

    let trash = FakeTrash::default();
    let mut all = ids.clone();
    all.push(ok);
    let answer = fixture.delete(&all, &trash).unwrap();

    assert_eq!(answer.deleted, [ok]);
    assert_eq!(
        answer.failed,
        ids.iter()
            .map(|id| failure(*id, "outside_input_folders"))
            .collect::<Vec<_>>()
    );
    // Only the ordinary file reached the shell.
    assert_eq!(trash.called_names(), ["ok.jpg"]);
    assert!(files.iter().all(|file| file.exists()));
}

#[test]
fn an_input_folder_inside_a_system_folder_is_refused_too() {
    let tmp = tempfile::tempdir().unwrap();
    let input = tmp.path().join("$RECYCLE.BIN").join("mine");
    fs::create_dir_all(&input).unwrap();
    let file = input.join("a.jpg");
    write_jpeg(&file, &blob_image(32, 32, 1));
    let inputs = [paths::resolve(&input)];
    assert_eq!(
        checked_path(&file.to_string_lossy(), &inputs),
        Err("outside_input_folders")
    );
    // The same folder under another name is accepted.
    let plain = tmp.path().join("plain");
    fs::create_dir_all(&plain).unwrap();
    write_jpeg(&plain.join("a.jpg"), &blob_image(32, 32, 1));
    let inputs = [paths::resolve(&plain)];
    assert!(checked_path(&plain.join("a.jpg").to_string_lossy(), &inputs).is_ok());
}

#[test]
fn dot_dot_and_another_case_are_resolved_before_the_check() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    fs::create_dir_all(fixture.outside()).unwrap();
    let elsewhere = fixture.outside().join("x.jpg");
    write_jpeg(&elsewhere, &blob_image(32, 32, 3));
    // `photos\..\outside\x.jpg` looks like it starts in the input folder.
    let sneaky = fixture.photos().join("..").join("outside").join("x.jpg");
    let sneaky_id = add_row(&fixture, &sneaky);
    // `PHOTOS\A.JPG` is the same file as `photos\a.jpg` on Windows.
    let upper = fixture.tmp.path().join("PHOTOS").join("b.jpg");
    let upper_id = add_row(&fixture, &upper);

    let trash = FakeTrash::default();
    let answer = fixture.delete(&[sneaky_id, upper_id], &trash).unwrap();

    assert_eq!(answer.failed, [failure(sneaky_id, "outside_input_folders")]);
    assert_eq!(answer.deleted, [upper_id]);
    assert!(elsewhere.exists());
    let photos = fs::canonicalize(fixture.photos()).unwrap();
    assert_eq!(trash.calls(), [photos.join("b.jpg")]);
}

#[test]
fn an_input_folder_given_with_dot_dot_or_another_case_still_matches() {
    let fixture = Fixture::new(&["a.jpg"]);
    let id = fixture.id_of("a.jpg");
    let (cache, thumbnails, previews) = fixture.folders();
    let spelled = fixture.tmp.path().join("PHOTOS").join("..").join("Photos");
    let trash = FakeTrash::default();
    let answer = delete(
        &fixture.job,
        &Folders {
            cache: &cache,
            thumbnails: &thumbnails,
            previews: &previews,
        },
        &[spelled],
        &[id],
        &trash,
    )
    .unwrap();
    assert_eq!(answer.deleted, [id]);
}

#[test]
fn a_junction_that_leads_out_of_the_input_folders_is_refused() {
    let fixture = Fixture::new(&["a.jpg"]);
    fs::create_dir_all(fixture.outside()).unwrap();
    let elsewhere = fixture.outside().join("x.jpg");
    write_jpeg(&elsewhere, &blob_image(32, 32, 3));
    let link = fixture.photos().join("link");
    if !make_junction(&link, &fixture.outside()) {
        eprintln!("cannot create a junction here, test skipped");
        return;
    }
    let id = add_row(&fixture, &link.join("x.jpg"));

    let trash = FakeTrash::default();
    let answer = fixture.delete(&[id], &trash).unwrap();

    assert_eq!(answer.failed, [failure(id, "outside_input_folders")]);
    assert!(trash.calls().is_empty());
    assert!(elsewhere.exists());
}

#[test]
fn a_symbolic_link_a_folder_and_a_junction_are_not_regular_files() {
    let fixture = Fixture::new(&["a.jpg"]);
    fs::create_dir_all(fixture.outside()).unwrap();
    let elsewhere = fixture.outside().join("x.jpg");
    write_jpeg(&elsewhere, &blob_image(32, 32, 3));
    // A folder named like a photo.
    let folder = fixture.photos().join("folder.jpg");
    fs::create_dir_all(&folder).unwrap();
    let mut ids = vec![add_row(&fixture, &folder)];
    // A junction (to a folder) named like a photo, and a file symbolic link to a real photo.
    let junction = fixture.photos().join("junction.jpg");
    if make_junction(&junction, &fixture.outside()) {
        ids.push(add_row(&fixture, &junction));
    }
    let symlink = fixture.photos().join("symlink.jpg");
    if make_file_symlink(&symlink, &elsewhere) {
        ids.push(add_row(&fixture, &symlink));
    } else {
        eprintln!("cannot create a file symbolic link here, that part is skipped");
    }

    let trash = FakeTrash::default();
    let answer = fixture.delete(&ids, &trash).unwrap();

    assert!(answer.deleted.is_empty());
    assert_eq!(answer.failed.len(), ids.len());
    assert!(
        answer
            .failed
            .iter()
            .all(|failure| failure.code == "not_a_regular_file")
    );
    assert!(trash.calls().is_empty());
    assert!(elsewhere.exists(), "the target of a link is never touched");
    assert!(folder.is_dir());
}

#[test]
fn a_file_in_a_missing_folder_is_not_found() {
    let fixture = Fixture::new(&["a.jpg"]);
    let id = add_row(&fixture, &fixture.photos().join("gone").join("x.jpg"));
    let trash = FakeTrash::default();
    let answer = fixture.delete(&[id], &trash).unwrap();
    assert_eq!(answer.failed, [failure(id, "file_not_found")]);
}

// --- What leaves with the image -------------------------------------------------------------

#[test]
fn every_trace_of_the_path_goes_and_an_old_undo_cannot_bring_it_back() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg", "c.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    // `a` and `b` are in a cluster, `a` is removed from the session (undoable), `b` is deleted.
    cluster::create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    let removed = removal::remove(&fixture.cache(), &[ids[0]]).unwrap();
    let trash = FakeTrash::default();
    let answer = fixture.delete(&[ids[1], ids[2]], &trash).unwrap();
    assert_eq!(answer.deleted, [ids[1], ids[2]]);

    // The cluster stays while the undo can bring `a` back; `b` is not a member any more.
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        1
    );
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM clusters"), 1);
    // The undo gives `a` back, in its cluster, and nothing else.
    let restored = removal::restore(&fixture.cache(), removed.removal_id).unwrap();
    assert_eq!(restored.restored, 1);
    assert_eq!(fixture.names(), ["a.jpg"]);
    let a = fixture.store().get(ids[0]).unwrap().unwrap();
    let members = cluster::members(&fixture.cache(), a.cluster_id.unwrap()).unwrap();
    assert_eq!(members.images.len(), 1);
}

#[test]
fn a_path_that_was_excluded_is_a_plain_new_file_once_its_row_is_purged() {
    // The rows of a path go whatever their state: hidden by a removal, member of a cluster.
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    cluster::create(&fixture.cache(), &[ids[0], ids[1]]).unwrap();
    removal::remove(&fixture.cache(), &[ids[0]]).unwrap();
    let a_path = fixture
        .photos()
        .join("a.jpg")
        .to_string_lossy()
        .into_owned();

    let mut store = fixture.store();
    let purged = store
        .transaction(|store| store.purge_paths(std::slice::from_ref(&a_path)))
        .unwrap();
    store.close().unwrap();

    assert_eq!(purged.len(), 1);
    assert_eq!(purged[0].path, a_path);
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM excluded_paths"), 0);
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM images"), 1);
    assert_eq!(
        fixture.count_rows("SELECT COUNT(*) FROM cluster_members"),
        1
    );
    // The file comes back (restored from the bin): a scan indexes it as a new visible image.
    fixture.scan();
    assert_eq!(fixture.names(), ["a.jpg", "b.jpg"]);
    let again = fixture
        .store()
        .get(fixture.id_of("a.jpg"))
        .unwrap()
        .unwrap();
    assert_eq!(again.cluster_id, None);
}

#[test]
fn purging_a_path_with_no_row_is_not_an_error() {
    let fixture = Fixture::new(&["a.jpg"]);
    let mut store = fixture.store();
    let purged = store
        .transaction(|store| store.purge_paths(&["C:\\nowhere.jpg".to_string()]))
        .unwrap();
    assert!(purged.is_empty());
    assert_eq!(store.count().unwrap(), 1);
}

#[test]
fn a_scan_that_already_deleted_the_row_is_not_a_problem() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    // The scan runs between the lookup and the write: simulated by a trash that, like the move,
    // takes the file away, after which a scan prunes the row before the deletion writes.
    struct ScanningTrash<'a>(&'a Fixture, FakeTrash);
    impl Trash for ScanningTrash<'_> {
        fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
            self.1.move_to_trash(path)?;
            self.0.scan();
            Ok(())
        }
    }
    let trash = ScanningTrash(&fixture, FakeTrash::default());
    let answer = fixture.delete(&ids, &trash).unwrap();
    assert_eq!(answer.deleted, ids);
    assert!(fixture.names().is_empty());
}

#[test]
fn the_preview_goes_even_when_the_scan_already_deleted_the_row() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    let preview_a = fixture.preview_of(ids[0]);
    let preview_b = fixture.preview_of(ids[1]);
    assert!(preview_a.is_file() && preview_b.is_file());
    struct ScanningTrash<'a>(&'a Fixture, FakeTrash);
    impl Trash for ScanningTrash<'_> {
        fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
            self.1.move_to_trash(path)?;
            self.0.scan();
            Ok(())
        }
    }
    let trash = ScanningTrash(&fixture, FakeTrash::default());
    let answer = fixture.delete(&ids[..1], &trash).unwrap();
    assert_eq!(answer.deleted, [ids[0]]);
    // The scan deleted the row before the purge, which found nothing: the preview was named from
    // the row read before the move.
    assert!(!preview_a.exists());
    assert!(preview_b.is_file());
}

#[test]
fn a_failing_index_write_after_the_move_still_reports_the_files_as_deleted() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    let preview_a = fixture.preview_of(ids[0]);
    let thumbnails = fixture.thumbnail_files();
    // The index breaks once the first file has moved (a table of the purge disappears).
    struct BreakingTrash<'a>(&'a Fixture, FakeTrash);
    impl Trash for BreakingTrash<'_> {
        fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
            self.1.move_to_trash(path)?;
            let conn = Connection::open(index_path(&self.0.cache())).unwrap();
            conn.execute_batch("DROP TABLE excluded_paths").unwrap();
            Ok(())
        }
    }
    let trash = BreakingTrash(&fixture, FakeTrash::default());
    let answer = fixture.delete(&ids[..1], &trash).unwrap();

    assert_eq!(answer.deleted, [ids[0]]);
    assert!(answer.failed.is_empty());
    assert!(!fixture.photos().join("a.jpg").exists());
    // Nothing was written: the row and its derived files stay until the next scan.
    assert_eq!(fixture.count_rows("SELECT COUNT(*) FROM images"), 2);
    assert!(preview_a.is_file());
    assert_eq!(fixture.thumbnail_files(), thumbnails);
}

#[test]
fn derived_files_of_other_images_and_foreign_files_stay() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg"]);
    let other_preview = fixture.preview_of(ids[1]);
    fs::write(fixture.thumbnails().join("notes.txt"), b"mine").unwrap();
    fs::write(fixture.previews().join("keep.me"), b"mine").unwrap();
    let a_thumbnail = fixture
        .store()
        .get(ids[0])
        .unwrap()
        .unwrap()
        .thumbnail
        .clone()
        .unwrap();
    // A row whose recorded thumbnail name is not one of ours must not be followed outside.
    let victim = fixture.tmp.path().join("victim.jpg");
    fs::write(&victim, b"keep").unwrap();
    {
        let conn = Connection::open(index_path(&fixture.cache())).unwrap();
        conn.execute(
            "UPDATE images SET thumbnail = '..\\..\\victim.jpg' WHERE id = ?1",
            [ids[0]],
        )
        .unwrap();
    }

    let trash = FakeTrash::default();
    fixture.delete(&[ids[0]], &trash).unwrap();

    assert!(victim.exists());
    assert!(other_preview.exists());
    assert!(fixture.thumbnails().join("notes.txt").exists());
    assert!(fixture.previews().join("keep.me").exists());
    // The thumbnail under its real name was not referenced any more by the row: left for the
    // scan, which removes the files no row refers to.
    assert!(fixture.thumbnails().join(&a_thumbnail).exists());
    fixture.scan();
    assert!(!fixture.thumbnails().join(&a_thumbnail).exists());
}

// --- Reset and the gate ---------------------------------------------------------------------

#[test]
fn a_reset_during_the_moves_stops_them_and_writes_nothing() {
    let fixture = Fixture::new(&["a.jpg", "b.jpg", "c.jpg"]);
    let ids = fixture.ids(&["a.jpg", "b.jpg", "c.jpg"]);
    let job = fixture.job.clone();

    // The first file moves, then a reset begins (and finishes, deleting the session) before the
    // second would start.
    struct ResettingTrash<'a> {
        fixture: &'a Fixture,
        fake: FakeTrash,
    }
    impl Trash for ResettingTrash<'_> {
        fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
            self.fake.move_to_trash(path)?;
            let guard = self
                .fixture
                .job
                .begin_reset(std::time::Duration::from_secs(10))
                .unwrap();
            fs::remove_dir_all(self.fixture.tmp.path().join("session")).unwrap();
            drop(guard);
            Ok(())
        }
    }
    let trash = ResettingTrash {
        fixture: &fixture,
        fake: FakeTrash::default(),
    };
    let generation = job.similarity().generation();

    let error = fixture.delete(&ids, &trash).unwrap_err();

    assert_eq!(error, DeletionError::Cancelled);
    assert_eq!(error.code(), "delete_cancelled");
    // No file was started after the reset; the first one is in the (fake) bin.
    assert_eq!(trash.fake.calls().len(), 1);
    assert!(!fixture.photos().join("a.jpg").exists());
    assert!(fixture.photos().join("b.jpg").exists());
    // The session directory was not recreated.
    assert!(!fixture.tmp.path().join("session").exists());
    let _ = generation;
}

#[test]
fn a_call_that_ends_after_a_reset_and_a_new_session_writes_nothing() {
    let fixture = Fixture::new(&["a.jpg"]);
    let id = fixture.id_of("a.jpg");

    // The last (only) file moves, then the session is reset and a new one is indexed before the
    // deletion takes the gate again: its token stays cancelled.
    struct LateTrash<'a> {
        fixture: &'a Fixture,
        fake: FakeTrash,
    }
    impl Trash for LateTrash<'_> {
        fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
            self.fake.move_to_trash(path)?;
            let guard = self
                .fixture
                .job
                .begin_reset(std::time::Duration::from_secs(10))
                .unwrap();
            fs::remove_dir_all(self.fixture.tmp.path().join("session")).unwrap();
            drop(guard);
            // A new session over the same photos (and one the old call must not touch).
            write_jpeg(
                &self.fixture.photos().join("new.jpg"),
                &blob_image(48, 32, 20),
            );
            self.fixture.scan();
            Ok(())
        }
    }
    let trash = LateTrash {
        fixture: &fixture,
        fake: FakeTrash::default(),
    };

    let error = fixture.delete(&[id], &trash).unwrap_err();

    assert_eq!(error, DeletionError::Cancelled);
    // The new index was left alone: it has its image, and no file of it was removed.
    assert_eq!(fixture.names(), ["new.jpg"]);
    assert_eq!(fixture.thumbnail_files(), 1);
}

#[test]
fn the_gate_is_not_held_while_a_file_moves() {
    let fixture = Fixture::new(&["a.jpg"]);
    let id = fixture.id_of("a.jpg");
    // While the "move" runs, the write side of the gate (a reset) can be taken at once.
    struct GateProbe<'a> {
        job: &'a LibraryJob,
        fake: FakeTrash,
    }
    impl Trash for GateProbe<'_> {
        fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
            let (tx, rx) = std::sync::mpsc::channel();
            let job = self.job.clone();
            std::thread::spawn(move || {
                // `begin_reset` waits for the write side of the gate.
                let guard = job.begin_reset(std::time::Duration::from_secs(10)).unwrap();
                drop(guard);
                let _ = tx.send(());
            });
            rx.recv_timeout(std::time::Duration::from_secs(5))
                .expect("a reset waited for a file that was moving");
            self.fake.move_to_trash(path)
        }
    }
    let trash = GateProbe {
        job: &fixture.job,
        fake: FakeTrash::default(),
    };
    // The reset in the probe makes the call end as cancelled (its token is cancelled), which is
    // the point: it was able to run while the file moved.
    let error = fixture.delete(&[id], &trash).unwrap_err();
    assert_eq!(error, DeletionError::Cancelled);
}
