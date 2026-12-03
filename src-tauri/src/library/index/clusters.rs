//! Clusters in the index: groups of images the user made by hand.
//!
//! An image is in at most one cluster. Membership is stored by the image **path**
//! (`cluster_members.path` is the primary key), not by its id: the scan keeps the id of a path that
//! stays, but a path that vanishes and comes back gets a new one, and a changed file is a
//! re-indexed row of the same path, so the path is what survives. A member whose image is no
//! longer indexed (its file is gone) is kept, dormant, and counts for nothing: it does not show in
//! a cluster, a size or an order, and it takes part again if the file comes back. A removed image
//! (see [`exclusions`](super::exclusions)) is the same for every read: it keeps its member row
//! while the removal can still be undone, and leaves the cluster for good when it can not. A
//! cluster without any visible image is deleted by [`IndexStore::collect_clusters`], called by the
//! next [`IndexStore::create_cluster`] and the next removal.
//!
//! The id of a cluster is an `AUTOINCREMENT`, so it is never reused within a session (a dissolved
//! cluster's number is not given again) and it is the creation order. It doubles as the number
//! shown for a cluster that has no name.

use rusqlite::{OptionalExtension, params};
use serde::Serialize;

use super::{IDS_PER_QUERY, IndexStore, PATH_ORDER, VISIBLE_IMAGES};
use crate::library::error::LibraryError;

/// A cluster as the commands return it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterInfo {
    pub id: i64,
    /// The name the user gave, `None` while the cluster is unnamed (the front end then shows its
    /// number, which is the `id`).
    pub name: Option<String>,
    /// Number of images of the cluster that are in the index.
    pub size: u64,
}

/// A cluster and the `(id, size)` of its images.
pub type ClusterWithImages = (ClusterInfo, Vec<(i64, u64)>);

impl IndexStore {
    /// Makes one new cluster of the images with these ids (unknown ids are skipped; repeated ids
    /// count once). Images that were in another cluster are moved, and a cluster left without any
    /// image disappears (the caller runs it in one transaction). `None` when none of the ids is in
    /// the index (nothing is created).
    ///
    /// When the images are exactly all the images of one existing cluster, that cluster is
    /// returned as it is (same id, same name): grouping a whole cluster again must not replace it
    /// with an unnamed one.
    pub fn create_cluster(&self, ids: &[i64]) -> Result<Option<ClusterInfo>, LibraryError> {
        let paths = self.paths_of(ids)?;
        if paths.is_empty() {
            return Ok(None);
        }
        if let Some(existing) = self.whole_cluster_of(&paths)? {
            return Ok(Some(existing));
        }
        self.conn
            .execute("INSERT INTO clusters (name) VALUES (NULL)", [])?;
        let cluster = self.conn.last_insert_rowid();
        {
            let mut statement = self.conn.prepare_cached(
                "INSERT INTO cluster_members (path, cluster_id) VALUES (?1, ?2) \
                 ON CONFLICT(path) DO UPDATE SET cluster_id = excluded.cluster_id",
            )?;
            for path in &paths {
                statement.execute(params![path, cluster])?;
            }
        }
        // The clusters the images left, when nothing visible remains in them.
        self.collect_clusters()?;
        self.cluster(cluster)
    }

    /// Sets (`Some`) or clears (`None`: automatic name) the name of a cluster; `false` when there
    /// is no such cluster.
    pub fn rename_cluster(&self, id: i64, name: Option<&str>) -> Result<bool, LibraryError> {
        let changed = self.conn.execute(
            "UPDATE clusters SET name = ?2 WHERE id = ?1",
            params![id, name],
        )?;
        Ok(changed > 0)
    }

    /// Deletes a cluster and its membership (the images stay in the index); `false` when there is
    /// no such cluster.
    pub fn dissolve_cluster(&self, id: i64) -> Result<bool, LibraryError> {
        self.conn
            .execute("DELETE FROM cluster_members WHERE cluster_id = ?1", [id])?;
        let deleted = self
            .conn
            .execute("DELETE FROM clusters WHERE id = ?1", [id])?;
        Ok(deleted > 0)
    }

    /// A cluster with the number of its visible images (indexed and not removed), `None` when there is no such cluster.
    pub fn cluster(&self, id: i64) -> Result<Option<ClusterInfo>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT c.id, c.name, COUNT(i.id) FROM clusters AS c \
             LEFT JOIN cluster_members AS m ON m.cluster_id = c.id \
             LEFT JOIN {VISIBLE_IMAGES} AS i ON i.path = m.path \
             WHERE c.id = ?1 GROUP BY c.id"
        ))?;
        Ok(statement
            .query_row([id], |row| {
                Ok(ClusterInfo {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    size: row.get::<_, i64>(2)? as u64,
                })
            })
            .optional()?)
    }

    /// The `(id, size)` of the images of a cluster, by path (the order of the `cluster` sort);
    /// `None` when there is no such cluster. One statement, so one snapshot: the answer is a
    /// cluster as it was at one moment, never half of two.
    pub fn cluster_images(&self, id: i64) -> Result<Option<Vec<(i64, u64)>>, LibraryError> {
        let mut statement = self.conn.prepare_cached(&format!(
            "SELECT i.id, i.size FROM clusters AS c \
             LEFT JOIN cluster_members AS m ON m.cluster_id = c.id \
             LEFT JOIN {VISIBLE_IMAGES} AS i ON i.path = m.path \
             WHERE c.id = ?1 ORDER BY {PATH_ORDER}"
        ))?;
        let rows = statement.query_map([id], |row| {
            Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, Option<i64>>(1)?))
        })?;
        let mut found = false;
        let mut images = Vec::new();
        for row in rows {
            found = true;
            if let (Some(id), Some(size)) = row? {
                images.push((id, size as u64));
            }
        }
        Ok(found.then_some(images))
    }

    /// A cluster and its images, read in one snapshot (a read transaction), so that `size` is the
    /// number of images given whatever a scan writes meanwhile; `None` when there is no such
    /// cluster.
    pub fn cluster_with_images(&self, id: i64) -> Result<Option<ClusterWithImages>, LibraryError> {
        let snapshot = self.conn.unchecked_transaction()?;
        let found = match (self.cluster(id)?, self.cluster_images(id)?) {
            (Some(info), Some(images)) => Some((info, images)),
            _ => None,
        };
        snapshot.commit()?;
        Ok(found)
    }

    /// Collects what the clusters no longer need (the caller runs it in a transaction):
    ///
    /// 1. the member rows of the images whose removal is final (see
    ///    [`exclusions`](super::exclusions)): they can never come back;
    /// 2. the clusters that have no image left to show: an image counts when it is indexed and
    ///    either visible or removed with a removal that can still be undone, so that an undo finds
    ///    its cluster again (with its name and number);
    /// 3. the member rows of the clusters that were just deleted, dormant ones included.
    pub(super) fn collect_clusters(&self) -> Result<(), LibraryError> {
        self.conn.execute(
            "DELETE FROM cluster_members WHERE path IN ( \
                 SELECT path FROM excluded_paths WHERE removal = 0)",
            [],
        )?;
        self.conn.execute(
            "DELETE FROM clusters WHERE NOT EXISTS ( \
                 SELECT 1 FROM cluster_members AS m \
                 JOIN images AS i ON i.path = m.path \
                 LEFT JOIN excluded_paths AS x ON x.path = i.path \
                 WHERE m.cluster_id = clusters.id AND (x.path IS NULL OR x.removal <> 0))",
            [],
        )?;
        self.conn.execute(
            "DELETE FROM cluster_members WHERE cluster_id NOT IN (SELECT id FROM clusters)",
            [],
        )?;
        Ok(())
    }

    /// The cluster whose indexed images are exactly `paths` (distinct), if there is one.
    fn whole_cluster_of(&self, paths: &[String]) -> Result<Option<ClusterInfo>, LibraryError> {
        let mut clusters = std::collections::HashSet::new();
        let mut members = 0;
        for chunk in paths.chunks(IDS_PER_QUERY) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let mut statement = self.conn.prepare(&format!(
                "SELECT cluster_id FROM cluster_members WHERE path IN ({placeholders})"
            ))?;
            let rows = statement.query_map(rusqlite::params_from_iter(chunk), |row| {
                row.get::<_, i64>(0)
            })?;
            for cluster in rows {
                clusters.insert(cluster?);
                members += 1;
            }
        }
        let mut found = clusters.into_iter();
        let (Some(only), None) = (found.next(), found.next()) else {
            return Ok(None);
        };
        // Every image is in that cluster, and the cluster has no other indexed image.
        Ok(self
            .cluster(only)?
            .filter(|info| members == paths.len() && info.size == paths.len() as u64))
    }

    /// The paths of the images with these ids, each once (ids that are not in the index, or that
    /// the user removed from the session, are skipped).
    pub(super) fn paths_of(&self, ids: &[i64]) -> Result<Vec<String>, LibraryError> {
        let mut paths = Vec::with_capacity(ids.len());
        for chunk in ids.chunks(IDS_PER_QUERY) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let mut statement = self.conn.prepare(&format!(
                "SELECT i.path FROM {VISIBLE_IMAGES} AS i WHERE i.id IN ({placeholders})"
            ))?;
            let rows = statement.query_map(rusqlite::params_from_iter(chunk), |row| {
                row.get::<_, String>(0)
            })?;
            for path in rows {
                paths.push(path?);
            }
        }
        // Repeated ids, in different chunks, would repeat a path.
        paths.sort_unstable();
        paths.dedup();
        Ok(paths)
    }
}
