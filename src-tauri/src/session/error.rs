//! Typed errors of the session module.
//!
//! Every error serialises to `{ "code": "...", "message": "..." }`, plus a `context` object of
//! strings when the error is about a folder (left out otherwise). The `code` is stable and meant
//! to be switched on by the front end; the `message` is an English description for logs and
//! fallback display; the `context` carries the offending folder paths (see
//! [`SessionError::context`]) so that the front end can name them in its own words.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::ser::{SerializeStruct, Serializer};

use super::template::TemplateError;

/// Everything that can go wrong in a session operation.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SessionError {
    #[error("at least one input folder is required")]
    NoInputFolders,
    #[error("the path must be absolute: {}", .0.display())]
    PathNotAbsolute(PathBuf),
    #[error("input folder not found: {}", .0.display())]
    InputNotFound(PathBuf),
    #[error("input path is not a folder: {}", .0.display())]
    InputNotADirectory(PathBuf),
    #[error("input folder listed more than once: {}", .0.display())]
    DuplicateInput(PathBuf),
    #[error("input folder {} is inside input folder {}", .inner.display(), .outer.display())]
    NestedInputs { outer: PathBuf, inner: PathBuf },
    #[error("output folder {} is inside input folder {}", .output.display(), .input.display())]
    OutputInsideInput { output: PathBuf, input: PathBuf },
    #[error("input folder {} is inside output folder {}", .input.display(), .output.display())]
    InputInsideOutput { input: PathBuf, output: PathBuf },
    #[error("output path is not a folder: {}", .0.display())]
    OutputNotADirectory(PathBuf),
    #[error("cannot create the output folder {}: {reason}", .path.display())]
    OutputCreateFailed { path: PathBuf, reason: String },
    #[error("the folder overlaps the application session data: {}", .0.display())]
    SessionDirConflict(PathBuf),
    #[error(transparent)]
    Template(#[from] TemplateError),
    #[error("a session already exists: reset it first")]
    SessionAlreadyExists,
    #[error("there is no session")]
    NoSession,
    #[error("the session directory exists but session.json is missing")]
    SessionFileMissing,
    #[error("session.json is corrupted: {0}")]
    SessionCorrupted(String),
    #[error("session.json uses schema version {found}, this version supports up to {supported}")]
    SessionSchemaTooNew { found: u64, supported: u32 },
    #[error("refusing to delete the session directory: {0}")]
    ResetUnsafe(String),
    #[error("i/o error: {0}")]
    Io(String),
}

impl SessionError {
    /// Wraps an i/o error with the operation it happened in.
    pub(crate) fn io(context: impl std::fmt::Display, error: &io::Error) -> Self {
        Self::Io(format!("{context}: {error}"))
    }

    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoInputFolders => "no_input_folders",
            Self::PathNotAbsolute(_) => "path_not_absolute",
            Self::InputNotFound(_) => "input_not_found",
            Self::InputNotADirectory(_) => "input_not_a_directory",
            Self::DuplicateInput(_) => "duplicate_input",
            Self::NestedInputs { .. } => "nested_inputs",
            Self::OutputInsideInput { .. } => "output_inside_input",
            Self::InputInsideOutput { .. } => "input_inside_output",
            Self::OutputNotADirectory(_) => "output_not_a_directory",
            Self::OutputCreateFailed { .. } => "output_create_failed",
            Self::SessionDirConflict(_) => "session_dir_conflict",
            Self::Template(error) => error.code(),
            Self::SessionAlreadyExists => "session_already_exists",
            Self::NoSession => "no_session",
            Self::SessionFileMissing => "session_file_missing",
            Self::SessionCorrupted(_) => "session_corrupted",
            Self::SessionSchemaTooNew { .. } => "session_schema_too_new",
            Self::ResetUnsafe(_) => "reset_unsafe",
            Self::Io(_) => "io",
        }
    }
}

/// Structured details of an error: string values by camelCase key (see
/// [`SessionError::context`]). Empty when the error has none.
pub type ErrorContext = BTreeMap<&'static str, String>;

impl SessionError {
    /// The folder paths an error is about, for the front end to name them. Keys:
    ///
    /// - `path`: the offending folder (an input for `path_not_absolute`, `input_not_found`,
    ///   `input_not_a_directory`, `duplicate_input` and `session_dir_conflict`; the output for
    ///   `output_not_a_directory` and `output_create_failed`);
    /// - `otherPath`: the folder it conflicts with. `nested_inputs`: `path` is the inner input,
    ///   `otherPath` the outer one. `output_inside_input`: `path` is the output, `otherPath` the
    ///   input. `input_inside_output`: `path` is the input, `otherPath` the output.
    ///
    /// Empty (and left out of the JSON) for every other error.
    pub fn context(&self) -> ErrorContext {
        let paths: Vec<(&'static str, &Path)> = match self {
            Self::PathNotAbsolute(path)
            | Self::InputNotFound(path)
            | Self::InputNotADirectory(path)
            | Self::DuplicateInput(path)
            | Self::OutputNotADirectory(path)
            | Self::SessionDirConflict(path)
            | Self::OutputCreateFailed { path, .. } => vec![("path", path)],
            Self::NestedInputs { outer, inner } => vec![("path", inner), ("otherPath", outer)],
            Self::OutputInsideInput { output, input } => {
                vec![("path", output), ("otherPath", input)]
            }
            Self::InputInsideOutput { input, output } => {
                vec![("path", input), ("otherPath", output)]
            }
            _ => Vec::new(),
        };
        paths
            .into_iter()
            .map(|(key, path)| (key, path.to_string_lossy().into_owned()))
            .collect()
    }
}

/// Serialises `{ code, message }`, plus `context` when it is not empty. Shared with the other
/// error types that wrap a [`SessionError`].
pub(crate) fn serialize_error<S: Serializer>(
    serializer: S,
    name: &'static str,
    code: &str,
    message: &str,
    context: &ErrorContext,
) -> Result<S::Ok, S::Error> {
    let fields = if context.is_empty() { 2 } else { 3 };
    let mut state = serializer.serialize_struct(name, fields)?;
    state.serialize_field("code", code)?;
    state.serialize_field("message", message)?;
    if !context.is_empty() {
        state.serialize_field("context", context)?;
    }
    state.end()
}

impl Serialize for SessionError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serialize_error(
            serializer,
            "SessionError",
            self.code(),
            &self.to_string(),
            &self.context(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn errors_without_a_folder_have_no_context_key() {
        for error in [
            SessionError::NoInputFolders,
            SessionError::NoSession,
            SessionError::SessionAlreadyExists,
            SessionError::SessionCorrupted("x".into()),
            SessionError::Io("x".into()),
            SessionError::ResetUnsafe("x".into()),
            SessionError::from(TemplateError::Empty),
        ] {
            assert!(error.context().is_empty(), "{}", error.code());
            let json = serde_json::to_value(&error).unwrap();
            assert!(json.get("context").is_none(), "{}", error.code());
            assert_eq!(json.as_object().unwrap().len(), 2);
        }
    }

    #[test]
    fn folder_errors_serialise_their_context() {
        let path = PathBuf::from;
        let cases = [
            (
                SessionError::PathNotAbsolute(path("photos")),
                "path_not_absolute",
                json!({ "path": "photos" }),
            ),
            (
                SessionError::InputNotFound(path(r"C:\nope")),
                "input_not_found",
                json!({ "path": r"C:\nope" }),
            ),
            (
                SessionError::InputNotADirectory(path(r"C:\a.txt")),
                "input_not_a_directory",
                json!({ "path": r"C:\a.txt" }),
            ),
            (
                SessionError::DuplicateInput(path(r"C:\a")),
                "duplicate_input",
                json!({ "path": r"C:\a" }),
            ),
            (
                SessionError::NestedInputs {
                    outer: path(r"C:\a"),
                    inner: path(r"C:\a\b"),
                },
                "nested_inputs",
                json!({ "path": r"C:\a\b", "otherPath": r"C:\a" }),
            ),
            (
                SessionError::OutputInsideInput {
                    output: path(r"C:\a\out"),
                    input: path(r"C:\a"),
                },
                "output_inside_input",
                json!({ "path": r"C:\a\out", "otherPath": r"C:\a" }),
            ),
            (
                SessionError::InputInsideOutput {
                    input: path(r"C:\out\a"),
                    output: path(r"C:\out"),
                },
                "input_inside_output",
                json!({ "path": r"C:\out\a", "otherPath": r"C:\out" }),
            ),
            (
                SessionError::OutputNotADirectory(path(r"C:\f.txt")),
                "output_not_a_directory",
                json!({ "path": r"C:\f.txt" }),
            ),
            (
                SessionError::OutputCreateFailed {
                    path: path(r"C:\out"),
                    reason: "denied".into(),
                },
                "output_create_failed",
                json!({ "path": r"C:\out" }),
            ),
            (
                SessionError::SessionDirConflict(path(r"C:\data")),
                "session_dir_conflict",
                json!({ "path": r"C:\data" }),
            ),
        ];
        for (error, code, context) in cases {
            let value = serde_json::to_value(&error).unwrap();
            assert_eq!(value["code"], code);
            assert_eq!(value["context"], context, "{code}");
            assert!(value["message"].is_string());
        }
    }

    #[test]
    fn serialises_to_code_and_message() {
        let json = serde_json::to_value(SessionError::NoSession).unwrap();
        assert_eq!(json["code"], "no_session");
        assert_eq!(json["message"], "there is no session");
    }

    #[test]
    fn template_errors_keep_their_own_code() {
        let error = SessionError::from(TemplateError::Empty);
        assert_eq!(error.code(), "template_empty");
        let json = serde_json::to_value(&error).unwrap();
        assert_eq!(json["code"], "template_empty");
    }

    #[test]
    fn path_in_message() {
        let error = SessionError::InputNotFound(PathBuf::from(r"C:\nope"));
        assert!(error.to_string().contains(r"C:\nope"));
    }
}
