//! Perceptual hashes (dHash) and duplicate grouping.
//!
//! The hash is the 64-bit difference hash of the `image_hasher` crate (gradient algorithm on an
//! 8x8 grid, most significant bit first), taken as a big-endian `u64`. It is computed from the
//! orientation-corrected thumbnail, so a copy that is rotated, resized or recompressed keeps a
//! small Hamming distance to the original. The algorithm is part of the index format: changing it
//! requires a new index schema version.

use image_hasher::{HashAlg, HasherConfig, Image};

/// Two images are duplicates when the Hamming distance of their hashes is at most this.
pub const DEFAULT_MAX_DISTANCE: u32 = 5;

/// The 64-bit dHash of an image.
pub fn dhash<I: Image>(image: &I) -> u64 {
    let hasher = HasherConfig::new()
        .hash_alg(HashAlg::Gradient)
        .hash_size(8, 8)
        .to_hasher();
    let hash = hasher.hash_image(image);
    let bytes: [u8; 8] = hash
        .as_bytes()
        .try_into()
        .expect("an 8x8 gradient hash is 8 bytes");
    u64::from_be_bytes(bytes)
}

/// Number of differing bits between two hashes.
pub fn hamming(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Groups the images whose hashes are within `max_distance` of each other.
///
/// Two images are linked when their Hamming distance is at most `max_distance`; a group is a
/// connected component of that relation (so A and C are grouped through B even if they are
/// further apart than the threshold). Only groups of two or more are returned. The ids of a group
/// are sorted, and the groups are sorted by size (largest first), then by their first id, so the
/// result does not depend on the order of the input.
///
/// Every pair is compared: the cost is O(n²) popcounts, a fraction of a second up to about 20 000
/// images. Beyond that an index structure (for example a BK-tree) would be needed.
pub fn group_duplicates<I: Copy + Ord>(hashes: &[(I, u64)], max_distance: u32) -> Vec<Vec<I>> {
    let mut parents: Vec<usize> = (0..hashes.len()).collect();

    fn find(parents: &mut [usize], mut node: usize) -> usize {
        while parents[node] != node {
            parents[node] = parents[parents[node]];
            node = parents[node];
        }
        node
    }

    for i in 0..hashes.len() {
        for j in (i + 1)..hashes.len() {
            if hamming(hashes[i].1, hashes[j].1) <= max_distance {
                let (root_i, root_j) = (find(&mut parents, i), find(&mut parents, j));
                if root_i != root_j {
                    parents[root_j] = root_i;
                }
            }
        }
    }

    let mut components: std::collections::HashMap<usize, Vec<I>> = std::collections::HashMap::new();
    for (index, (id, _)) in hashes.iter().enumerate() {
        let root = find(&mut parents, index);
        components.entry(root).or_default().push(*id);
    }
    let mut groups: Vec<Vec<I>> = components
        .into_values()
        .filter(|group| group.len() >= 2)
        .collect();
    for group in &mut groups {
        group.sort();
    }
    groups.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a[0].cmp(&b[0])));
    groups
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use image::imageops::{self, FilterType};
    use image::{DynamicImage, RgbImage};

    use super::*;
    use crate::library::decode::{MAX_PIXELS, decode};
    use crate::library::testutil::{ExifSpec, blob_image, insert_exif, jpeg_bytes};
    use crate::library::thumbnail;

    /// The hash of a picture the way the pipeline computes it.
    fn pipeline_hash(image: &RgbImage) -> u64 {
        dhash(&thumbnail::render(&DynamicImage::ImageRgb8(image.clone())))
    }

    fn recompress(image: &RgbImage, quality: u8) -> RgbImage {
        image::load_from_memory(&jpeg_bytes(image, quality))
            .unwrap()
            .to_rgb8()
    }

    #[test]
    fn hamming_counts_the_differing_bits() {
        assert_eq!(hamming(0, 0), 0);
        assert_eq!(hamming(0b1011, 0b0001), 2);
        assert_eq!(hamming(u64::MAX, 0), 64);
        assert_eq!(hamming(u64::MAX, u64::MAX), 0);
    }

    #[test]
    fn the_same_image_has_the_same_hash() {
        let image = blob_image(600, 400, 11);
        assert_eq!(pipeline_hash(&image), pipeline_hash(&image.clone()));
    }

    #[test]
    fn a_resized_and_recompressed_copy_is_a_duplicate() {
        let original = blob_image(1200, 800, 11);
        let resized = imageops::resize(&original, 500, 333, FilterType::Triangle);
        let copy = recompress(&resized, 60);
        let distance = hamming(pipeline_hash(&original), pipeline_hash(&copy));
        assert!(distance <= DEFAULT_MAX_DISTANCE, "distance {distance}");
    }

    #[test]
    fn different_images_are_far_apart() {
        for (a, b) in [(1, 2), (3, 4), (5, 6)] {
            let distance = hamming(
                pipeline_hash(&blob_image(400, 300, a)),
                pipeline_hash(&blob_image(400, 300, b)),
            );
            assert!(distance > 12, "seeds {a} and {b}: distance {distance}");
        }
    }

    #[test]
    fn a_copy_rotated_by_exif_orientation_matches() {
        let upright = blob_image(300, 200, 21);
        let hash_upright = pipeline_hash(&upright);

        // Stored on its side, with orientation 6 telling viewers to rotate it 90 degrees
        // clockwise: displayed, it is the upright picture.
        let on_its_side = imageops::rotate270(&upright);
        let bytes = insert_exif(
            &jpeg_bytes(&on_its_side, 90),
            &ExifSpec {
                orientation: Some(6),
                ..ExifSpec::default()
            },
        );
        let decoded = decode(Cursor::new(bytes), MAX_PIXELS).unwrap();
        let hash_oriented = dhash(&thumbnail::render(&decoded.image));
        let distance = hamming(hash_upright, hash_oriented);
        assert!(distance <= DEFAULT_MAX_DISTANCE, "distance {distance}");

        // Without the orientation the copy would not match: the test is meaningful.
        let hash_raw = pipeline_hash(&on_its_side);
        assert!(hamming(hash_upright, hash_raw) > DEFAULT_MAX_DISTANCE);
    }

    #[test]
    fn groups_are_connected_components() {
        // 1 -- 2 -- 3 (1 and 3 are 8 bits apart, over the threshold of 5), 4 alone, 5 -- 6.
        let hashes = [
            (1u32, 0u64),
            (2, 0b1111),
            (3, 0b1111_1111),
            (4, u64::MAX),
            (5, 0xFF00_0000_0000_0000),
            (6, 0xFF00_0000_0000_0001),
        ];
        let groups = group_duplicates(&hashes, 5);
        assert_eq!(groups, vec![vec![1, 2, 3], vec![5, 6]]);
    }

    #[test]
    fn singletons_are_left_out() {
        let hashes = [(1u32, 0u64), (2, u64::MAX)];
        assert!(group_duplicates(&hashes, 5).is_empty());
        assert!(group_duplicates::<u32>(&[], 5).is_empty());
    }

    #[test]
    fn the_threshold_is_inclusive() {
        let hashes = [(1u32, 0u64), (2, 0b11111)];
        assert_eq!(group_duplicates(&hashes, 5), vec![vec![1, 2]]);
        assert!(group_duplicates(&hashes, 4).is_empty());
    }

    #[test]
    fn the_order_does_not_depend_on_the_input_order() {
        let hashes = vec![
            (9u32, 0u64),
            (3, 1),
            (7, 0b11),
            (20, u64::MAX),
            (15, u64::MAX - 1),
            (1, 0xF0F0_F0F0_F0F0_F0F0),
            (2, 0xF0F0_F0F0_F0F0_F0F1),
        ];
        let expected = vec![vec![3, 7, 9], vec![1, 2], vec![15, 20]];
        assert_eq!(group_duplicates(&hashes, 3), expected);
        let mut reversed = hashes.clone();
        reversed.reverse();
        assert_eq!(group_duplicates(&reversed, 3), expected);
        let mut rotated = hashes;
        rotated.rotate_left(3);
        assert_eq!(group_duplicates(&rotated, 3), expected);
    }

    #[test]
    fn groups_are_sorted_by_size_then_first_id() {
        let hashes = [
            (1u32, 0u64),
            (2, 0),
            (10, u64::MAX),
            (11, u64::MAX),
            (12, u64::MAX),
        ];
        assert_eq!(
            group_duplicates(&hashes, 0),
            vec![vec![10, 11, 12], vec![1, 2]]
        );
    }
}
