//! The filter of the library: which visible images a list, a position, a range of ids or a count
//! is about (ticket "filter the images by date taken, size, name and extension").
//!
//! [`ImageFilter`] is what the front end sends (camelCase JSON, every field optional, an absent or
//! empty filter keeps everything). [`ImageFilter::check`] validates it and builds a
//! [`CheckedFilter`]: **the one place that spells the filter in SQL**. Every read that follows a
//! filter (`list`, `position`, `list_sizes`, `stats`, `matching_ids` of [`IndexStore`]) puts its
//! condition in the `WHERE` of the same `FROM_IMAGES` as the unfiltered read and binds its
//! parameters, so the four agree on the set of images whatever the sort. No part of the SQL comes
//! from the user: the condition is made of fixed fragments and `?` placeholders.
//!
//! The criteria combine with AND:
//!
//! - **date taken**: [`DateTaken::Present`] / [`DateTaken::Absent`], and an inclusive range of whole
//!   days `takenFrom` / `takenTo` (`YYYY-MM-DD`) on the day written in `date_taken` (the camera's
//!   local day: the UTC offset some files carry is ignored). An image without a date is out as soon
//!   as a bound is set;
//! - **size**: `minSize` / `maxSize` in bytes, inclusive;
//! - **name**: a pattern for the whole file name (never the folders), case-insensitive, where `*` is
//!   any run of characters (possibly none) and `?` exactly one character, and every other
//!   character is itself (`%`, `_`, `[`, `\`...);
//! - **extension**: the image's extension is one of the listed ones (case-insensitive, no dot).
//!
//! # Stored columns
//!
//! Names and extensions are matched on two columns of `images` (schema version 5): `name_key`, the
//! file name folded with [`fold`] (lower case, one character for one character), and `extension`,
//! the extension folded the same way (`NULL` when the name has none, see [`file_name_parts`]).
//! They are written by [`IndexStore::upsert`](super::IndexStore::upsert) from the path and filled
//! for the existing rows by the migration, so the scan needs to do nothing for them. The pattern is
//! folded the same way and turned into a SQLite `GLOB` (case-sensitive, so the case is the fold's
//! and not `LIKE`'s ASCII-only one; no escape character; the only special `[` is escaped).

use rusqlite::types::Value;
use serde::Deserialize;
use time::{Date, Month};

/// The longest name pattern, in characters (the longest file name of Windows).
pub const MAX_NAME_PATTERN_CHARS: usize = 255;
/// The most extensions a filter lists.
pub const MAX_EXTENSIONS: usize = 64;
/// The longest extension, in characters.
pub const MAX_EXTENSION_CHARS: usize = 32;

/// What the filter asks about the date taken of an image.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DateTaken {
    /// Dated or not (no criterion).
    #[default]
    Any,
    /// Only the images that have a date taken.
    Present,
    /// Only the images that have none.
    Absent,
}

/// The filter as the front end writes it. Every field is optional; see the module doc.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageFilter {
    /// `any` (default), `present` or `absent`.
    #[serde(default)]
    pub date_taken: DateTaken,
    /// First day of the range, `YYYY-MM-DD`, inclusive.
    pub taken_from: Option<String>,
    /// Last day of the range, `YYYY-MM-DD`, inclusive.
    pub taken_to: Option<String>,
    /// Smallest size in bytes, inclusive.
    pub min_size: Option<i64>,
    /// Largest size in bytes, inclusive.
    pub max_size: Option<i64>,
    /// The name pattern; empty means no criterion.
    pub name: Option<String>,
    /// The extensions to keep, written without the dot; empty means no criterion.
    pub extensions: Option<Vec<String>>,
}

/// A filter that passed [`ImageFilter::check`]: its SQL condition and the values to bind to it, in
/// order. The default one keeps every image.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CheckedFilter {
    /// `a AND b AND ...` over the columns of `images AS i`, empty for no criterion.
    condition: String,
    params: Vec<Value>,
}

impl CheckedFilter {
    /// The filter that keeps every image.
    pub fn none() -> Self {
        Self::default()
    }

    /// No criterion: the reads are the whole library.
    pub fn is_empty(&self) -> bool {
        self.condition.is_empty()
    }

    /// The text to put after `WHERE`: always valid, `1` without a criterion.
    pub(super) fn condition(&self) -> &str {
        if self.condition.is_empty() {
            "1"
        } else {
            &self.condition
        }
    }

    /// The values of the placeholders of [`condition`](Self::condition), then `extra` (what the
    /// statement binds after its `WHERE`), in the order of the `?`.
    pub(super) fn bind(&self, extra: impl IntoIterator<Item = Value>) -> Vec<Value> {
        self.params.iter().cloned().chain(extra).collect()
    }
}

impl ImageFilter {
    /// Validates the filter (`Err` carries a message for an `invalid_argument`: a malformed or
    /// impossible date, a negative size, a minimum over the maximum, a bound after the other, a
    /// pattern that is too long or has a control character, too many extensions or one that is not
    /// an extension) and builds the SQL of it.
    pub fn check(&self) -> Result<CheckedFilter, FilterError> {
        let mut conditions: Vec<&str> = Vec::new();
        let mut params: Vec<Value> = Vec::new();

        match self.date_taken {
            DateTaken::Any => {}
            DateTaken::Present => conditions.push("i.date_taken IS NOT NULL"),
            DateTaken::Absent => conditions.push("i.date_taken IS NULL"),
        }
        let from = self
            .taken_from
            .as_deref()
            .map(|day| parse_day("takenFrom", day))
            .transpose()?;
        let to = self
            .taken_to
            .as_deref()
            .map(|day| parse_day("takenTo", day))
            .transpose()?;
        if let (Some(from), Some(to)) = (&from, &to)
            && from > to
        {
            return Err(FilterError(format!(
                "takenFrom ({from}) must not be after takenTo ({to})"
            )));
        }
        // The text of a date starts with its day (`YYYY-MM-DD`), so comparing the first ten
        // characters compares days; a missing date gives NULL, which keeps nothing.
        if let Some(from) = from {
            conditions.push("substr(i.date_taken, 1, 10) >= ?");
            params.push(Value::Text(from));
        }
        if let Some(to) = to {
            conditions.push("substr(i.date_taken, 1, 10) <= ?");
            params.push(Value::Text(to));
        }

        let min = self.min_size.map(|size| check_size("minSize", size));
        let max = self.max_size.map(|size| check_size("maxSize", size));
        let min = min.transpose()?;
        let max = max.transpose()?;
        if let (Some(min), Some(max)) = (min, max)
            && min > max
        {
            return Err(FilterError(format!(
                "minSize ({min}) must not be over maxSize ({max})"
            )));
        }
        if let Some(min) = min {
            conditions.push("i.size >= ?");
            params.push(Value::Integer(min));
        }
        if let Some(max) = max {
            conditions.push("i.size <= ?");
            params.push(Value::Integer(max));
        }

        if let Some(pattern) = self.name.as_deref().filter(|name| !name.is_empty()) {
            conditions.push("i.name_key GLOB ?");
            params.push(Value::Text(glob_of(pattern)?));
        }

        let extensions = check_extensions(self.extensions.as_deref().unwrap_or_default())?;
        let list;
        if !extensions.is_empty() {
            list = format!("i.extension IN ({})", vec!["?"; extensions.len()].join(","));
            conditions.push(&list);
            params.extend(extensions.into_iter().map(Value::Text));
        }

        Ok(CheckedFilter {
            condition: conditions.join(" AND "),
            params,
        })
    }
}

/// Why a filter was refused (the code is `invalid_argument`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct FilterError(String);

/// A day written `YYYY-MM-DD` (four-digit year from 0001, a real calendar day), as given.
fn parse_day(name: &str, text: &str) -> Result<String, FilterError> {
    let bad = || FilterError(format!("{name} must be a date written YYYY-MM-DD"));
    let bytes = text.as_bytes();
    // ASCII only (so the slices below fall on character boundaries), ten bytes, two dashes.
    if !text.is_ascii() || bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return Err(bad());
    }
    // Digits only: `parse` alone would take a leading `+`.
    let number = |range: std::ops::Range<usize>| -> Option<u8> {
        let digits = &text[range];
        digits
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| digits.parse().ok())
            .flatten()
    };
    let (Some(century), Some(year_in_century), Some(month), Some(day)) =
        (number(0..2), number(2..4), number(5..7), number(8..10))
    else {
        return Err(bad());
    };
    let year = i32::from(century) * 100 + i32::from(year_in_century);
    let date = Month::try_from(month)
        .ok()
        .and_then(|month| Date::from_calendar_date(year, month, day).ok());
    if year >= 1 && date.is_some() {
        Ok(text.to_string())
    } else {
        Err(bad())
    }
}

fn check_size(name: &str, size: i64) -> Result<i64, FilterError> {
    if size < 0 {
        return Err(FilterError(format!(
            "{name} must not be negative, got {size}"
        )));
    }
    Ok(size)
}

/// The `GLOB` pattern of a name pattern: folded, `*` runs collapsed, `?` as is, `[` escaped.
fn glob_of(pattern: &str) -> Result<String, FilterError> {
    if pattern.chars().count() > MAX_NAME_PATTERN_CHARS {
        return Err(FilterError(format!(
            "name must have at most {MAX_NAME_PATTERN_CHARS} characters"
        )));
    }
    if pattern.chars().any(char::is_control) {
        return Err(FilterError(
            "name must not have a control character".to_string(),
        ));
    }
    let mut glob = String::with_capacity(pattern.len());
    for c in pattern.chars() {
        match c {
            // `a**b` means `a*b`.
            '*' if glob.ends_with('*') => {}
            '*' | '?' => glob.push(c),
            // The only character GLOB treats as special besides `*` and `?`: `[[]` is a `[`.
            '[' => glob.push_str("[[]"),
            _ => glob.push(fold_char(c)),
        }
    }
    Ok(glob)
}

/// The folded, distinct extensions of a filter (in the order they were given).
fn check_extensions(extensions: &[String]) -> Result<Vec<String>, FilterError> {
    if extensions.len() > MAX_EXTENSIONS {
        return Err(FilterError(format!(
            "extensions must list at most {MAX_EXTENSIONS} extensions"
        )));
    }
    let mut checked: Vec<String> = Vec::with_capacity(extensions.len());
    for extension in extensions {
        let valid = !extension.is_empty()
            && extension.chars().count() <= MAX_EXTENSION_CHARS
            && !extension
                .chars()
                .any(|c| c == '.' || c == '/' || c == '\\' || c.is_whitespace() || c.is_control());
        if !valid {
            return Err(FilterError(format!(
                "an extension is written without the dot, in 1 to {MAX_EXTENSION_CHARS} characters, got {extension:?}"
            )));
        }
        let folded = fold(extension);
        if !checked.contains(&folded) {
            checked.push(folded);
        }
    }
    Ok(checked)
}

/// The lower case of one character, when it is one character (`É` is `é`); a character whose lower
/// case is several (`İ`) or none stays as it is, so that `?` still means one character of the name.
/// Never looks at the neighbours (unlike [`str::to_lowercase`], whose final sigma depends on the
/// next character), so a name and a piece of pattern fold the same way.
fn fold_char(c: char) -> char {
    let mut lower = c.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some(only), None) => only,
        _ => c,
    }
}

/// The folded text of a name or an extension, see [`fold_char`].
pub(super) fn fold(text: &str) -> String {
    text.chars().map(fold_char).collect()
}

/// What the index keeps of a path for the name and extension criteria: the folded file name (what
/// follows the last `\` or `/`) and the folded extension.
///
/// The extension is what follows the **last** dot of the name (`a.tar.gz` has `gz`), **without** the
/// dot, and the name has none (`None`, stored as `NULL`) when it has no dot, when its only dot is the
/// first character (`.hidden`) or when nothing follows the dot (`a.`): the rules of
/// [`Path::extension`](std::path::Path::extension).
pub(super) fn file_name_parts(path: &str) -> (String, Option<String>) {
    let name = path.rsplit(['\\', '/']).next().unwrap_or(path);
    let extension = match name.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < name.len() => Some(fold(&name[dot + 1..])),
        _ => None,
    };
    (fold(name), extension)
}

#[cfg(test)]
mod tests;
