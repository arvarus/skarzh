//! The content hash: a SHA-256 of the bytes of a file, to tell the copies that are byte for byte
//! identical.
//!
//! It is **not** the perceptual hash of [`hash`](super::hash) (which finds images that only look
//! alike, whatever their encoding): two files have the same content hash only when every byte is
//! the same. The scan computes it for every file it reads, whether or not the image decodes (a
//! corrupt file has copies too), and the index keeps it in `images.content_hash` as 64 lower-case
//! hexadecimal characters, see [`IndexStore::identical_to`](super::index::IndexStore::identical_to).
//!
//! The file is read in chunks of [`CHUNK_SIZE`] and never held whole in memory, so the cost does
//! not depend on its size and needs no permit of the memory limiter. The cancellation flag is
//! looked at between two chunks: a stopped hash gives nothing (never a partial value).

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

use sha2::{Digest, Sha256};

/// How many bytes are read at a time.
pub const CHUNK_SIZE: usize = 256 * 1024;

/// The SHA-256 (64 lower-case hexadecimal characters) of everything `reader` yields, or `None`
/// when `stop()` became true before the end was reached.
pub fn hash_reader(mut reader: impl Read, stop: &dyn Fn() -> bool) -> io::Result<Option<String>> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_SIZE];
    loop {
        if stop() {
            return Ok(None);
        }
        let read = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut text = String::with_capacity(digest.len() * 2);
    for byte in digest {
        text.push_str(&format!("{byte:02x}"));
    }
    Ok(Some(text))
}

/// [`hash_reader`] of the file at `path`, opened read only.
pub fn hash_file(path: &Path, stop: &dyn Fn() -> bool) -> io::Result<Option<String>> {
    hash_reader(File::open(path)?, stop)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    /// The well-known SHA-256 of the empty input and of `abc`.
    const EMPTY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn never() -> bool {
        false
    }

    #[test]
    fn hashes_known_values() {
        assert_eq!(
            hash_reader(&b""[..], &never).unwrap().as_deref(),
            Some(EMPTY)
        );
        assert_eq!(
            hash_reader(&b"abc"[..], &never).unwrap().as_deref(),
            Some(ABC)
        );
    }

    #[test]
    fn the_hash_does_not_depend_on_how_the_input_is_chunked() {
        // Several chunks, the last one partial.
        let data: Vec<u8> = (0..CHUNK_SIZE * 2 + 123).map(|n| (n % 251) as u8).collect();
        let whole = hash_reader(&data[..], &never).unwrap();
        let one_byte_at_a_time = hash_reader(OneByte(&data), &never).unwrap();
        assert_eq!(whole, one_byte_at_a_time);
        assert_eq!(whole.unwrap(), format!("{:x}", Sha256::digest(&data)));
    }

    /// A reader that gives one byte per call.
    struct OneByte<'a>(&'a [u8]);

    impl Read for OneByte<'_> {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.0.is_empty() || buffer.is_empty() {
                return Ok(0);
            }
            buffer[0] = self.0[0];
            self.0 = &self.0[1..];
            Ok(1)
        }
    }

    #[test]
    fn a_stopped_hash_gives_nothing_not_a_partial_value() {
        let data = vec![7u8; CHUNK_SIZE * 4];
        // Stop after the second chunk was asked for.
        let calls = Cell::new(0);
        let stop = || {
            calls.set(calls.get() + 1);
            calls.get() > 2
        };
        assert_eq!(hash_reader(&data[..], &stop).unwrap(), None);
        assert!(hash_reader(&data[..], &|| true).unwrap().is_none());
    }

    #[test]
    fn a_read_error_is_an_error() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("bad sector"))
            }
        }
        assert!(hash_reader(Broken, &never).is_err());
    }

    #[test]
    fn hashes_a_file_and_reports_a_missing_one() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a.bin");
        std::fs::write(&path, b"abc").unwrap();
        assert_eq!(hash_file(&path, &never).unwrap().as_deref(), Some(ABC));
        assert!(hash_file(&tmp.path().join("missing"), &never).is_err());
    }
}
