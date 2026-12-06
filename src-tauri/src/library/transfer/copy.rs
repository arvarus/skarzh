//! Writing one file in the destination: a verified copy under a temporary name, then a rename
//! that never replaces anything.
//!
//! # Steps
//!
//! 1. [`stage`] creates a uniquely named temporary file **in the folder of the target** (so the
//!    last step is a rename on one volume), asks the [`Copier`] to fill it (the real one reads
//!    the source and hashes the bytes it reads), gives it the modification time of the source,
//!    flushes it to the disk, then **verifies** it: the size, then the SHA-256 of what was
//!    written read back from the disk, against what the copier read from the source. The source
//!    is also checked against the [`Snapshot`] taken when it was checked (a file that is not the
//!    one that was looked at, or that changed since, is `copy_verification_failed`). Any failure
//!    removes the temporary file (a guard does it on every error return), so a failed copy leaves
//!    no partial file. **A guard cannot run when the process dies**: a release build aborts on a
//!    panic (`panic = "abort"`), and a crash or a power cut stops everything anyway, so the
//!    temporary file `.skarzh-<pid>-<n>.part` of that moment stays in the destination. It is
//!    never mistaken for a copy (nothing reads it), and it is **not** swept by a later call: the
//!    transfer never deletes anything in the destination, and deleting a file that merely looks
//!    like ours is not worth that rule.
//! 2. [`publish`] gives the temporary file its final name **without replacing anything**: the
//!    name is taken with `File::create_new` (an exclusive creation: it fails when anything, a
//!    file, a folder, a link, already has that name) and the temporary file is then renamed over
//!    that empty file, which the application itself has just created. (A hard link would be the
//!    textbook way, but it does not exist on FAT and exFAT, the file systems of the cards and
//!    drives photos are copied to, nor on many shares.) For a moment an empty file with the final
//!    name exists; a crash in that moment leaves it, which shows up as a conflict, never as a lost
//!    file. If the empty file is not empty when the rename is about to replace it, someone else
//!    wrote in it, and it is left alone (the name is taken). Several names can be offered in a
//!    row (the "keep both" choice).
//!
//! `std::fs::rename` replaces an existing file on Windows: it is only ever called on the empty
//! file `publish` just created.

use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use crate::library::content_hash;

/// What a [`Copier`] did: the number of bytes it read from the source and their SHA-256.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Copied {
    pub size: u64,
    /// 64 lower-case hexadecimal characters.
    pub hash: String,
}

/// What the source looked like when it was checked: the copy is of that file or of nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Snapshot {
    pub len: u64,
    pub modified: SystemTime,
}

impl Snapshot {
    /// The snapshot of a file (`None` when the file system gives no modification time).
    pub fn of(metadata: &Metadata) -> Option<Self> {
        Some(Self {
            len: metadata.len(),
            modified: metadata.modified().ok()?,
        })
    }

    /// Whether `metadata` is that of a regular file that still has this size and time.
    pub fn matches(&self, metadata: &Metadata) -> bool {
        metadata.file_type().is_file()
            && metadata.len() == self.len
            && metadata.modified().ok() == Some(self.modified)
    }
}

/// The source is not the file that was checked any more (see [`Snapshot`]): carried by the
/// `io::Error` of a [`Copier`] and turned into `copy_verification_failed` by [`stage`].
#[derive(Debug)]
pub struct SourceChanged;

impl std::fmt::Display for SourceChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the source file changed since it was checked")
    }
}

impl std::error::Error for SourceChanged {}

impl SourceChanged {
    /// The error a copier returns for a source that does not match its snapshot.
    pub fn error() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, Self)
    }

    fn is(error: &io::Error) -> bool {
        error
            .get_ref()
            .is_some_and(|inner| inner.is::<SourceChanged>())
    }
}

/// Something that copies the bytes of a file into a new file. A trait so that the tests slow
/// it down or corrupt its result (see `FileCopier` for the real one); the verification is not
/// part of it.
pub trait Copier: Sync {
    /// Reads `source` to the end, writes everything to `temp` (empty, open for writing) and
    /// returns what it read. The source is only opened for reading, and must still be what
    /// `expected` says once it is open (else `Err(SourceChanged::error())`).
    fn copy(&self, source: &Path, temp: &mut File, expected: &Snapshot) -> io::Result<Copied>;
}

/// The real copy: the source is read in chunks of [`content_hash::CHUNK_SIZE`] (never held
/// whole), each chunk is written to `temp` and hashed.
#[derive(Debug, Clone, Copy, Default)]
pub struct FileCopier;

impl Copier for FileCopier {
    fn copy(&self, source: &Path, temp: &mut File, expected: &Snapshot) -> io::Result<Copied> {
        let source = File::open(source)?;
        // What was opened, not what the path says now (the path may lead elsewhere by now).
        if !expected.matches(&source.metadata()?) {
            return Err(SourceChanged::error());
        }
        let mut tee = Tee {
            source,
            sink: &mut *temp,
            size: 0,
        };
        // A reset never interrupts a file in the middle (see the module doc of `transfer`).
        let hash = content_hash::hash_reader(&mut tee, &|| false)?
            .expect("a hash that is never stopped is complete");
        let size = tee.size;
        temp.flush()?;
        Ok(Copied { size, hash })
    }
}

/// A reader that writes what it reads to `sink` and counts it.
struct Tee<'a, R, W> {
    source: R,
    sink: &'a mut W,
    size: u64,
}

impl<R: Read, W: Write> Read for Tee<'_, R, W> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let read = self.source.read(buffer)?;
        self.sink.write_all(&buffer[..read])?;
        self.size += read as u64;
        Ok(read)
    }
}

/// A verified copy waiting under its temporary name. Removes the file when dropped.
#[derive(Debug)]
pub(crate) struct Staged {
    path: PathBuf,
    /// What the source held when it was copied.
    pub(crate) copied: Copied,
}

impl Drop for Staged {
    fn drop(&mut self) {
        if !self.path.as_os_str().is_empty() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Makes a temporary file in `dir` (which exists) that nothing else has.
fn create_temp(dir: &Path) -> io::Result<(PathBuf, File)> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    loop {
        let name = format!(
            ".skarzh-{}-{}.part",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let path = dir.join(name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

/// Copies `source` to a temporary file in `dir` and verifies it (module doc, step 1). The copy
/// gets the modification time of the source (`expected`). `Err` is a stable code and leaves
/// nothing behind.
pub(crate) fn stage(
    copier: &dyn Copier,
    source: &Path,
    dir: &Path,
    expected: &Snapshot,
) -> Result<Staged, &'static str> {
    let (path, mut file) = create_temp(dir).map_err(|error| super::io_code(&error))?;
    // From here the file is removed whatever happens.
    let mut staged = Staged {
        path,
        copied: Copied {
            size: 0,
            hash: String::new(),
        },
    };
    staged.copied = copier.copy(source, &mut file, expected).map_err(|error| {
        if SourceChanged::is(&error) {
            "copy_verification_failed"
        } else {
            super::io_code(&error)
        }
    })?;
    file.set_modified(expected.modified)
        .map_err(|error| super::io_code(&error))?;
    file.sync_all().map_err(|error| super::io_code(&error))?;
    drop(file);

    // Verified from the disk: the size, then the hash of what was written.
    let written = fs::metadata(&staged.path).map_err(|error| super::io_code(&error))?;
    if written.len() != staged.copied.size {
        return Err("copy_verification_failed");
    }
    let hash = content_hash::hash_file(&staged.path, &|| false)
        .map_err(|error| super::io_code(&error))?
        .expect("a hash that is never stopped is complete");
    if hash != staged.copied.hash {
        return Err("copy_verification_failed");
    }
    Ok(staged)
}

/// What [`publish`] did.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Published {
    /// The file is at this path.
    Done(PathBuf),
    /// Every name offered was taken: nothing was written, the temporary file is removed.
    Taken,
}

/// Gives the staged file the first of `names` (file names in `dir`) that is free, without ever
/// replacing anything (module doc, step 2). The temporary file is gone afterwards, whatever the
/// result.
pub(crate) fn publish(
    mut staged: Staged,
    dir: &Path,
    names: impl IntoIterator<Item = String>,
) -> Result<Published, &'static str> {
    for name in names {
        let target = dir.join(name);
        let reserved = match File::create_new(&target) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            // Windows says "access denied" for a name that is a folder or a pending delete.
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied && target.exists() => {
                continue;
            }
            Err(error) => return Err(super::io_code(&error)),
        };
        // The empty file is ours: replacing it is not overwriting anything, unless someone
        // wrote in it since.
        let still_empty = reserved
            .metadata()
            .is_ok_and(|metadata| metadata.len() == 0);
        drop(reserved);
        if !still_empty {
            continue;
        }
        return match fs::rename(&staged.path, &target) {
            Ok(()) => {
                staged.path = PathBuf::new();
                Ok(Published::Done(target))
            }
            Err(error) => {
                // Only the empty file this call made.
                if fs::metadata(&target).is_ok_and(|metadata| metadata.len() == 0) {
                    let _ = fs::remove_file(&target);
                }
                Err(super::io_code(&error))
            }
        };
    }
    Ok(Published::Taken)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn source_in(dir: &Path, bytes: &[u8]) -> PathBuf {
        let path = dir.join("source.bin");
        fs::write(&path, bytes).unwrap();
        path
    }

    /// What `source` looks like now.
    fn snap(source: &Path) -> Snapshot {
        Snapshot::of(&fs::metadata(source).unwrap()).unwrap()
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_staged_copy_is_verified_and_has_the_modification_time_of_the_source() {
        let tmp = dir();
        let out = tmp.path().join("out");
        fs::create_dir(&out).unwrap();
        let bytes: Vec<u8> = (0..content_hash::CHUNK_SIZE * 2 + 17)
            .map(|n| (n % 253) as u8)
            .collect();
        let source = source_in(tmp.path(), &bytes);
        let modified = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_500_000_000);
        File::options()
            .write(true)
            .open(&source)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let staged = stage(&FileCopier, &source, &out, &snap(&source)).unwrap();
        assert_eq!(staged.copied.size, bytes.len() as u64);
        let temp = fs::read_dir(&out).unwrap().next().unwrap().unwrap().path();
        assert_eq!(fs::read(&temp).unwrap(), bytes);
        assert_eq!(fs::metadata(&temp).unwrap().modified().unwrap(), modified);
        drop(staged);
        assert!(files(&out).is_empty(), "dropped, the temporary file goes");
    }

    #[test]
    fn a_copy_that_is_not_the_source_is_refused_and_leaves_nothing() {
        struct Corrupting(&'static str);
        impl Copier for Corrupting {
            fn copy(
                &self,
                source: &Path,
                temp: &mut File,
                expected: &Snapshot,
            ) -> io::Result<Copied> {
                let copied = FileCopier.copy(source, temp, expected)?;
                match self.0 {
                    // A byte flipped on the way to the disk.
                    "flip" => {
                        temp.set_len(0)?;
                        temp.write_all(&vec![0xAB; copied.size as usize])?;
                    }
                    // A short write.
                    _ => temp.set_len(copied.size - 1)?,
                }
                Ok(copied)
            }
        }
        for mode in ["flip", "short"] {
            let tmp = dir();
            let out = tmp.path().join("out");
            fs::create_dir(&out).unwrap();
            let source = source_in(tmp.path(), b"some photo bytes");
            let error = stage(&Corrupting(mode), &source, &out, &snap(&source)).unwrap_err();
            assert_eq!(error, "copy_verification_failed", "{mode}");
            assert!(files(&out).is_empty(), "{mode}: no partial file");
        }
    }

    #[test]
    fn a_failing_copier_leaves_nothing_and_a_missing_source_is_not_found() {
        let tmp = dir();
        let out = tmp.path().join("out");
        fs::create_dir(&out).unwrap();
        struct Failing;
        impl Copier for Failing {
            fn copy(&self, _: &Path, temp: &mut File, _: &Snapshot) -> io::Result<Copied> {
                temp.write_all(b"half")?;
                Err(io::Error::other("boom"))
            }
        }
        let source = source_in(tmp.path(), b"x");
        assert_eq!(
            stage(&Failing, &source, &out, &snap(&source)).unwrap_err(),
            "copy_failed"
        );
        assert_eq!(
            stage(&FileCopier, &tmp.path().join("gone"), &out, &snap(&source)).unwrap_err(),
            "file_not_found"
        );
        assert!(files(&out).is_empty());
    }

    #[test]
    fn a_source_that_is_not_what_was_checked_is_not_copied() {
        let tmp = dir();
        let out = tmp.path().join("out");
        fs::create_dir(&out).unwrap();
        let source = source_in(tmp.path(), b"the bytes that were checked");
        let checked = snap(&source);

        // The file was edited (size) or touched (time) after it was checked, or was replaced by
        // a folder (which does not match): whatever the path leads to when it is opened must be what was looked at.
        fs::write(&source, b"edited").unwrap();
        assert_eq!(
            stage(&FileCopier, &source, &out, &checked).unwrap_err(),
            "copy_verification_failed"
        );
        fs::write(&source, b"the bytes that were checked").unwrap();
        let touched = File::options().write(true).open(&source).unwrap();
        touched
            .set_modified(checked.modified + std::time::Duration::from_secs(5))
            .unwrap();
        drop(touched);
        assert_eq!(
            stage(&FileCopier, &source, &out, &checked).unwrap_err(),
            "copy_verification_failed"
        );
        fs::remove_file(&source).unwrap();
        fs::create_dir(&source).unwrap();
        assert!(!checked.matches(&fs::metadata(&source).unwrap()));
        assert!(files(&out).is_empty(), "nothing is left behind");
    }

    #[test]
    fn publishing_never_replaces_and_tries_the_next_name() {
        let tmp = dir();
        let out = tmp.path().join("out");
        fs::create_dir(&out).unwrap();
        fs::write(out.join("a.jpg"), b"theirs").unwrap();
        fs::create_dir(out.join("a (1).jpg")).unwrap();
        let source = source_in(tmp.path(), b"mine");
        let staged = stage(&FileCopier, &source, &out, &snap(&source)).unwrap();

        // The only name offered is taken: nothing is written, the temporary file goes.
        let taken = publish(staged, &out, ["a.jpg".to_string()]).unwrap();
        assert_eq!(taken, Published::Taken);
        assert_eq!(files(&out), ["a (1).jpg", "a.jpg"]);
        assert_eq!(fs::read(out.join("a.jpg")).unwrap(), b"theirs");

        // Several names: the first free one is used (a folder's name is taken too).
        let staged = stage(&FileCopier, &source, &out, &snap(&source)).unwrap();
        let names = ["a.jpg", "a (1).jpg", "a (2).jpg"].map(str::to_string);
        let done = publish(staged, &out, names).unwrap();
        assert_eq!(done, Published::Done(out.join("a (2).jpg")));
        assert_eq!(fs::read(out.join("a (2).jpg")).unwrap(), b"mine");
        assert_eq!(fs::read(out.join("a.jpg")).unwrap(), b"theirs");
        assert_eq!(files(&out), ["a (1).jpg", "a (2).jpg", "a.jpg"]);
    }
}
