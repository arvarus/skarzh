//! The Windows Recycle Bin, behind a trait so that the deletion logic is tested without it.
//!
//! [`RecycleBin`] is the only implementation of [`Trash`] the application uses: it asks the shell
//! (`IFileOperation`, through the `trash` crate) to **move** a file to the Recycle Bin, so the user
//! can restore it from Explorer. The flags are `FOF_NO_UI | FOF_ALLOWUNDO | FOF_WANTNUKEWARNING`:
//! no dialog, and a file that the shell would have to destroy for good instead of recycling (a
//! network share or removable drive without a Recycle Bin, a file bigger than the bin) is *refused*
//! (the shell reports it as a failure of that item), never deleted. There is no permanent delete
//! anywhere in the application, and no code path may add one: this is the single place that
//! removes a file of the user, and only by moving it to the bin.
//!
//! The call runs on a thread of its own: the crate initialises COM (apartment threaded) on the
//! thread it is called from and panics when that thread already uses another mode, which would
//! abort the application (`panic = "abort"`); a fresh thread per file has a clean COM state and
//! uninitialises it when it ends, at no cost that matters next to the shell operation.
//!
//! Tests never use [`RecycleBin`]: they use a fake [`Trash`] that records its calls.

use std::path::Path;

/// Why a file could not be moved to the Recycle Bin.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TrashError {
    /// The file (or its folder) is not there.
    #[error("the file does not exist")]
    NotFound,
    /// The user may not delete the file (permissions, read-only share, elevation needed).
    #[error("access denied")]
    AccessDenied,
    /// Another program has the file open.
    #[error("the file is in use")]
    InUse,
    /// The shell could not put it in the Recycle Bin and would have deleted it instead: the file
    /// is untouched.
    #[error("the Recycle Bin cannot take this file")]
    RecycleBinUnavailable,
    /// Anything else (the text is for developers).
    #[error("{0}")]
    Failed(String),
}

impl TrashError {
    /// The stable code the commands report for this failure.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "file_not_found",
            Self::AccessDenied => "permission_denied",
            Self::InUse => "file_in_use",
            Self::RecycleBinUnavailable => "recycle_bin_unavailable",
            Self::Failed(_) => "trash_failed",
        }
    }
}

/// Something that moves a file to the Recycle Bin.
pub trait Trash: Sync {
    /// Moves the file at `path` (absolute, a regular file: the caller checked) to the Recycle
    /// Bin. It never deletes it for good: an `Err` leaves the file where it is.
    fn move_to_trash(&self, path: &Path) -> Result<(), TrashError>;
}

/// The real Recycle Bin of Windows.
#[derive(Debug, Clone, Copy, Default)]
pub struct RecycleBin;

impl Trash for RecycleBin {
    fn move_to_trash(&self, path: &Path) -> Result<(), TrashError> {
        let path = path.to_path_buf();
        let worker = std::thread::Builder::new()
            .name("skarzh-recycle-bin".to_string())
            .spawn(move || trash::delete(&path))
            .map_err(|error| TrashError::Failed(format!("cannot start the thread: {error}")))?;
        match worker.join() {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(from_trash(&error)),
            Err(_) => Err(TrashError::Failed("the Recycle Bin call panicked".into())),
        }
    }
}

fn from_trash(error: &trash::Error) -> TrashError {
    match error {
        trash::Error::Os { code, description } => classify(*code, description),
        // The folder of the file could not be resolved: it is gone.
        trash::Error::CanonicalizePath { .. } => TrashError::NotFound,
        other => TrashError::Failed(other.to_string()),
    }
}

// The `HRESULT`s of the shell, from `winerror.h` and `shobjidl_core.h` (`COPYENGINE_E_*`).
const ACCESS_DENIED: [u32; 3] = [
    0x8007_0005, // E_ACCESSDENIED, HRESULT_FROM_WIN32(ERROR_ACCESS_DENIED)
    0x8027_0021, // COPYENGINE_E_ACCESS_DENIED_SRC
    0x8027_0002, // COPYENGINE_E_REQUIRES_ELEVATION
];
const IN_USE: [u32; 3] = [
    0x8007_0020, // HRESULT_FROM_WIN32(ERROR_SHARING_VIOLATION)
    0x8007_0021, // HRESULT_FROM_WIN32(ERROR_LOCK_VIOLATION)
    0x8027_0027, // COPYENGINE_E_SHARING_VIOLATION_SRC
];
const NOT_FOUND: [u32; 3] = [
    0x8007_0002, // HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)
    0x8007_0003, // HRESULT_FROM_WIN32(ERROR_PATH_NOT_FOUND)
    0x8027_0023, // COPYENGINE_E_PATH_NOT_FOUND_SRC
];
const NO_RECYCLE_BIN: [u32; 5] = [
    0x8027_0035, // COPYENGINE_E_RECYCLE_UNKNOWN_ERROR
    0x8027_0036, // COPYENGINE_E_RECYCLE_FORCE_NUKE
    0x8027_0037, // COPYENGINE_E_RECYCLE_SIZE_TOO_BIG
    0x8027_0038, // COPYENGINE_E_RECYCLE_PATH_TOO_LONG
    0x8027_003A, // COPYENGINE_E_RECYCLE_BIN_NOT_FOUND
];

/// Maps an `HRESULT` of the shell to what the user can act on.
fn classify(code: i32, description: &str) -> TrashError {
    let code = code as u32;
    if ACCESS_DENIED.contains(&code) {
        TrashError::AccessDenied
    } else if IN_USE.contains(&code) {
        TrashError::InUse
    } else if NOT_FOUND.contains(&code) {
        TrashError::NotFound
    } else if NO_RECYCLE_BIN.contains(&code) {
        TrashError::RecycleBinUnavailable
    } else {
        TrashError::Failed(description.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shell_failures_the_user_can_act_on_have_their_own_code() {
        let code = |hresult: u32| classify(hresult as i32, "text").code();
        assert_eq!(code(0x8007_0005), "permission_denied");
        assert_eq!(code(0x8027_0021), "permission_denied");
        assert_eq!(code(0x8007_0020), "file_in_use");
        assert_eq!(code(0x8027_0027), "file_in_use");
        assert_eq!(code(0x8007_0002), "file_not_found");
        assert_eq!(code(0x8027_0023), "file_not_found");
        assert_eq!(code(0x8027_0036), "recycle_bin_unavailable");
        assert_eq!(code(0x8027_0037), "recycle_bin_unavailable");
        assert_eq!(code(0x8027_003A), "recycle_bin_unavailable");
        // Anything else keeps the text for developers and is a plain failure.
        assert_eq!(
            classify(0x8000_4005_u32 as i32, "unspecified error"),
            TrashError::Failed("unspecified error".into())
        );
        assert_eq!(code(0x8000_4005), "trash_failed");
    }

    #[test]
    fn an_unresolvable_folder_means_the_file_is_gone() {
        let error = trash::Error::CanonicalizePath {
            original: r"C:\gone".into(),
        };
        assert_eq!(from_trash(&error), TrashError::NotFound);
        assert_eq!(
            from_trash(&trash::Error::TargetedRoot).code(),
            "trash_failed"
        );
    }
}
