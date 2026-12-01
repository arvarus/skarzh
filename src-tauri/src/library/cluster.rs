//! Clusters: groups of images the user makes by hand ("Create cluster" on the selection).
//!
//! An image is in at most one cluster; a cluster has an `id` (the order of creation, never reused
//! in a session, shown as "Cluster {id}" while it has no name) and an optional name. They live in
//! the index (see [`index`](super::index)), keyed by the image path, so they survive a rescan, the
//! re-indexing of a changed file and a restart, and are wiped with the session. Nothing here touches
//! a file of the library: dissolving a cluster only removes the grouping.
//!
//! The backend never produces a text for the user: the name is what the user typed, or `None`.
//!
//! Every function opens its own short-lived connection (read-write for the writers, read-only for
//! [`members`]) and closes it before returning, so the callers hold
//! [`LibraryJob::read_access`](super::job::LibraryJob::read_access) while they run: a session reset
//! waits for them. The writers are short transactions: next to a scan they wait for its batch
//! (busy timeout of a few seconds). Nothing here changes the similarity cache: the similarity order
//! is made of ids and hashes, and the clusters are joined to the rows when they are read.

use std::path::Path;

use serde::Serialize;

use super::error::LibraryError;
use super::index::{ClusterInfo, IndexStore};
use super::query::ImageRef;

/// The most images a cluster is made of in one call of [`create`]; more is `invalid_argument`.
pub const MAX_CLUSTER_IMAGES: usize = 100_000;

/// The longest name of a cluster, in characters (after trimming).
pub const MAX_NAME_CHARS: usize = 80;

/// A cluster and its images, as `cluster_members` answers: read in one snapshot, so
/// `images.len() == cluster.size`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterMembers {
    pub cluster: ClusterInfo,
    /// The images of the cluster by path, the order of the `cluster` sort.
    pub images: Vec<ImageRef>,
}

/// Why a cluster command failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClusterError {
    /// A parameter is out of range (the code is `invalid_argument`).
    #[error("{0}")]
    InvalidArgument(String),
    /// There is no cluster with this id (it was dissolved, or never existed).
    #[error("cluster not found")]
    ClusterNotFound,
    /// None of the images given is in the index (they were removed, or there is no index yet).
    #[error("image not found")]
    ImageNotFound,
    #[error(transparent)]
    Library(#[from] LibraryError),
}

impl ClusterError {
    /// Stable machine-readable code of the error.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidArgument(_) => "invalid_argument",
            Self::ClusterNotFound => "cluster_not_found",
            Self::ImageNotFound => "image_not_found",
            Self::Library(error) => error.code(),
        }
    }
}

/// The name to store for what the user typed: trimmed, at most [`MAX_NAME_CHARS`] characters, no
/// control character. Empty (or `None`) means "back to the automatic name" and gives `None`.
pub fn normalise_name(name: Option<&str>) -> Result<Option<String>, ClusterError> {
    let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) else {
        return Ok(None);
    };
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(ClusterError::InvalidArgument(format!(
            "a cluster name has at most {MAX_NAME_CHARS} characters"
        )));
    }
    if name.chars().any(char::is_control) {
        return Err(ClusterError::InvalidArgument(
            "a cluster name cannot hold control characters".to_string(),
        ));
    }
    Ok(Some(name.to_string()))
}

/// Makes one new cluster of the images with these ids, in one transaction. Repeated ids count
/// once, ids that are not in the index (an image a scan removed meanwhile) are skipped, images that
/// were in another cluster are moved, and a cluster left without any image disappears. When the
/// images are exactly all the images of one existing cluster, nothing changes and that cluster is
/// returned with its name.
///
/// `invalid_argument` for no id or more than [`MAX_CLUSTER_IMAGES`]; `image_not_found` when none
/// of the ids is in the index.
pub fn create(cache_dir: &Path, ids: &[i64]) -> Result<ClusterInfo, ClusterError> {
    if ids.is_empty() {
        return Err(ClusterError::InvalidArgument(
            "a cluster needs at least one image".to_string(),
        ));
    }
    if ids.len() > MAX_CLUSTER_IMAGES {
        return Err(ClusterError::InvalidArgument(format!(
            "a cluster holds at most {MAX_CLUSTER_IMAGES} images, got {}",
            ids.len()
        )));
    }
    let mut distinct = ids.to_vec();
    distinct.sort_unstable();
    distinct.dedup();
    let Some(mut index) = IndexStore::open_for_write(cache_dir)? else {
        return Err(ClusterError::ImageNotFound);
    };
    let created = index.transaction(|store| store.create_cluster(&distinct))?;
    index.close()?;
    created.ok_or(ClusterError::ImageNotFound)
}

/// Gives a cluster a name, or back its automatic one (see [`normalise_name`]); returns the cluster.
/// `cluster_not_found` when there is none with this id.
pub fn rename(cache_dir: &Path, id: i64, name: Option<&str>) -> Result<ClusterInfo, ClusterError> {
    let name = normalise_name(name)?;
    let Some(mut index) = IndexStore::open_for_write(cache_dir)? else {
        return Err(ClusterError::ClusterNotFound);
    };
    let renamed = index.transaction(|store| {
        if store.rename_cluster(id, name.as_deref())? {
            store.cluster(id)
        } else {
            Ok(None)
        }
    })?;
    index.close()?;
    renamed.ok_or(ClusterError::ClusterNotFound)
}

/// Dissolves a cluster: its images stay in the library, only the grouping goes.
/// `cluster_not_found` when there is none with this id.
pub fn dissolve(cache_dir: &Path, id: i64) -> Result<(), ClusterError> {
    let Some(mut index) = IndexStore::open_for_write(cache_dir)? else {
        return Err(ClusterError::ClusterNotFound);
    };
    let dissolved = index.transaction(|store| store.dissolve_cluster(id))?;
    index.close()?;
    if dissolved {
        Ok(())
    } else {
        Err(ClusterError::ClusterNotFound)
    }
}

/// A cluster with the ids and sizes of its images, in the order the `cluster` sort lists them (by
/// path): what the front end turns into a selection. One snapshot of the index (see
/// [`ClusterMembers`]). `cluster_not_found` when there is no such cluster.
pub fn members(cache_dir: &Path, id: i64) -> Result<ClusterMembers, ClusterError> {
    let Some(index) = IndexStore::open_read_only(cache_dir)? else {
        return Err(ClusterError::ClusterNotFound);
    };
    let found = index.cluster_with_images(id)?;
    index.close()?;
    let (cluster, images) = found.ok_or(ClusterError::ClusterNotFound)?;
    Ok(ClusterMembers {
        cluster,
        images: images.into_iter().map(ImageRef::from).collect(),
    })
}

#[cfg(test)]
mod tests;
