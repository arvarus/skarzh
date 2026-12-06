//! Whether two paths are **the same file**: the identity the file system gives it (the volume
//! serial number and the file index, `GetFileInformationByHandle`), not its content or its name.
//!
//! The transfer needs it because a path is not an identity: an output folder reached through an
//! alias of an input folder (an administrative share, a host alias, a mount that `canonicalize`
//! does not unify) would make a "copy at the destination" the source itself, and a file with the
//! same hash there would be taken for an earlier copy while it is the only one. A hard link is
//! the same case, and what the tests use.
//!
//! The files are opened for their **attributes only** (`FILE_READ_ATTRIBUTES`, every sharing
//! mode): nothing is read, and a file that another program has locked can still be compared.
//!
//! The second `unsafe` of the library, next to [`ram`](super::ram): one call to
//! `GetFileInformationByHandle` on a handle that [`File`] owns.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

/// What the file system calls a file: unique among the files that exist at the same moment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileId {
    volume: u32,
    index: u64,
}

/// The identity of the file at `path` (a link is followed: the identity is that of what it opens).
pub fn of(path: &Path) -> io::Result<FileId> {
    identity(&open_for_attributes(path)?)
}

/// Whether the two paths lead to the same file.
pub fn same_file(a: &Path, b: &Path) -> io::Result<bool> {
    Ok(of(a)? == of(b)?)
}

#[cfg(windows)]
fn open_for_attributes(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;

    // FILE_READ_ATTRIBUTES
    OpenOptions::new().access_mode(0x80).open(path)
}

#[cfg(not(windows))]
fn open_for_attributes(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).open(path)
}

#[cfg(windows)]
fn identity(file: &File) -> io::Result<FileId> {
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    // SAFETY: `info` is a plain C struct that is valid when zeroed; the handle is open and owned
    // by `file` for the duration of the call, and the function only writes into the struct.
    let info = unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(file.as_raw_handle(), &mut info) == 0 {
            return Err(io::Error::last_os_error());
        }
        info
    };
    Ok(FileId {
        volume: info.dwVolumeSerialNumber,
        index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    })
}

#[cfg(not(windows))]
fn identity(_: &File) -> io::Result<FileId> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_path_a_hard_link_and_a_different_spelling_are_one_file_a_copy_is_not() {
        let tmp = tempfile::tempdir().unwrap();
        let original = tmp.path().join("a.jpg");
        fs::write(&original, b"bytes").unwrap();
        let link = tmp.path().join("link.jpg");
        fs::hard_link(&original, &link).unwrap();
        let copy = tmp.path().join("copy.jpg");
        fs::copy(&original, &copy).unwrap();
        let spelled = tmp.path().join(".").join("A.JPG");

        assert!(same_file(&original, &original).unwrap());
        assert!(same_file(&original, &link).unwrap());
        assert!(same_file(&original, &spelled).unwrap());
        assert!(!same_file(&original, &copy).unwrap());
        assert_eq!(
            same_file(&original, &tmp.path().join("missing"))
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn a_file_another_program_holds_open_can_still_be_compared() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.jpg");
        fs::write(&path, b"bytes").unwrap();
        let _locked = {
            use std::os::windows::fs::OpenOptionsExt;
            // No sharing at all.
            OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&path)
                .unwrap()
        };
        assert!(same_file(&path, &path).unwrap());
    }
}
