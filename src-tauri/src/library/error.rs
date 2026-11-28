//! Typed errors of the library module.
//!
//! [`LibraryError`] is a failure of the whole operation (index database, i/o on the application
//! data). It serialises to `{ "code": "...", "message": "..." }` like the session errors.
//! [`ImageError`] is a failure on one image: it never aborts a run, it is recorded in the
//! `error` column of the image row.

use std::io;

use serde::Serialize;
use serde::ser::{SerializeStruct, Serializer};

/// Everything that can make a whole library operation fail.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LibraryError {
    #[error("index database error: {0}")]
    Database(String),
    #[error("i/o error: {0}")]
    Io(String),
    #[error("the index uses schema version {found}, this version supports up to {supported}")]
    SchemaTooNew { found: i64, supported: i64 },
}

impl LibraryError {
    /// Wraps an i/o error with the operation it happened in.
    pub(crate) fn io(context: impl std::fmt::Display, error: &io::Error) -> Self {
        Self::Io(format!("{context}: {error}"))
    }

    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Database(_) => "index_database",
            Self::Io(_) => "io",
            Self::SchemaTooNew { .. } => "index_schema_too_new",
        }
    }
}

impl From<rusqlite::Error> for LibraryError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error.to_string())
    }
}

impl Serialize for LibraryError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("LibraryError", 2)?;
        state.serialize_field("code", self.code())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

/// Why one image could not be processed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ImageError {
    /// The file could not be opened or read.
    #[error("{0}")]
    Io(String),
    /// The content is not one of the supported formats (JPEG, PNG, WebP, TIFF).
    #[error("{0}")]
    UnsupportedFormat(String),
    /// The image has more pixels than [`MAX_PIXELS`](super::decode::MAX_PIXELS).
    #[error("{width}x{height} pixels is over the limit")]
    TooLarge { width: u32, height: u32 },
    /// The decoder refused the content.
    #[error("{0}")]
    Decode(String),
    /// The thumbnail could not be written.
    #[error("{0}")]
    Thumbnail(String),
}

impl ImageError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Io(_) => "io",
            Self::UnsupportedFormat(_) => "unsupported_format",
            Self::TooLarge { .. } => "too_large",
            Self::Decode(_) => "decode",
            Self::Thumbnail(_) => "thumbnail",
        }
    }

    /// The text stored in the `error` column: `<code>: <message>`. The part before the first
    /// `:` is the stable [`code`](Self::code).
    pub fn to_record(&self) -> String {
        format!("{}: {}", self.code(), self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_error_serialises_to_code_and_message() {
        let json = serde_json::to_value(LibraryError::Io("boom".into())).unwrap();
        assert_eq!(json["code"], "io");
        assert_eq!(json["message"], "i/o error: boom");
    }

    #[test]
    fn image_error_record_starts_with_its_code() {
        let error = ImageError::TooLarge {
            width: 20000,
            height: 20000,
        };
        assert_eq!(
            error.to_record(),
            "too_large: 20000x20000 pixels is over the limit"
        );
        assert_eq!(ImageError::Decode("bad".into()).to_record(), "decode: bad");
    }
}
