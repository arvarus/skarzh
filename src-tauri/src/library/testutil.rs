//! Fixtures shared by the tests of the library: generated images, hand-built EXIF segments,
//! directory snapshots.

use std::collections::BTreeMap;
use std::fs;
use std::io::Cursor;
use std::path::Path;

use image::codecs::jpeg::JpegEncoder;
use image::{ExtendedColorType, ImageEncoder, Rgb, RgbImage};
use sha2::{Digest, Sha256};

/// Small deterministic pseudo random generator (no dependency, stable across versions).
pub struct Lcg(u64);

impl Lcg {
    pub fn new(seed: u64) -> Self {
        Self(
            seed.wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407),
        )
    }

    pub fn next_u32(&mut self) -> u32 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.0 >> 33) as u32
    }

    pub fn next_f32(&mut self) -> f32 {
        self.next_u32() as f32 / (1u32 << 31) as f32
    }
}

/// A smooth random picture: a 12x12 grid of random colours interpolated bilinearly. The same seed
/// gives the same picture at any size, and different seeds give clearly different pictures.
pub fn blob_image(width: u32, height: u32, seed: u64) -> RgbImage {
    const GRID: usize = 12;
    let mut random = Lcg::new(seed);
    let mut cells = [[[0f32; 3]; GRID]; GRID];
    for row in &mut cells {
        for cell in row.iter_mut() {
            for channel in cell.iter_mut() {
                *channel = random.next_f32() * 255.0;
            }
        }
    }
    RgbImage::from_fn(width, height, |x, y| {
        let fx = x as f32 / width.max(2) as f32 * (GRID - 1) as f32;
        let fy = y as f32 / height.max(2) as f32 * (GRID - 1) as f32;
        let (x0, y0) = (fx.floor() as usize, fy.floor() as usize);
        let (x1, y1) = ((x0 + 1).min(GRID - 1), (y0 + 1).min(GRID - 1));
        let (tx, ty) = (fx - x0 as f32, fy - y0 as f32);
        let mut pixel = [0u8; 3];
        for (c, out) in pixel.iter_mut().enumerate() {
            let top = cells[y0][x0][c] * (1.0 - tx) + cells[y0][x1][c] * tx;
            let bottom = cells[y1][x0][c] * (1.0 - tx) + cells[y1][x1][c] * tx;
            *out = (top * (1.0 - ty) + bottom * ty) as u8;
        }
        Rgb(pixel)
    })
}

pub fn jpeg_bytes(image: &RgbImage, quality: u8) -> Vec<u8> {
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            ExtendedColorType::Rgb8,
        )
        .unwrap();
    out
}

pub fn plain_jpeg_bytes(width: u32, height: u32) -> Vec<u8> {
    jpeg_bytes(&blob_image(width, height, 1), 90)
}

pub fn png_bytes(image: &RgbImage) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    image
        .write_to(&mut out, image::ImageFormat::Png)
        .expect("encode png");
    out.into_inner()
}

pub fn write_jpeg(path: &Path, image: &RgbImage) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, jpeg_bytes(image, 90)).unwrap();
}

pub fn write_png(path: &Path, image: &RgbImage) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, png_bytes(image)).unwrap();
}

/// The EXIF fields a test fixture can carry.
#[derive(Default)]
pub struct ExifSpec<'a> {
    pub make: Option<&'a str>,
    pub model: Option<&'a str>,
    /// `DateTime` (0x0132), in IFD0.
    pub date_modified: Option<&'a str>,
    /// `DateTimeOriginal` (0x9003), in the Exif IFD.
    pub date_original: Option<&'a str>,
    /// `DateTimeDigitized` (0x9004), in the Exif IFD.
    pub date_digitized: Option<&'a str>,
    /// `OffsetTimeOriginal` (0x9011), in the Exif IFD.
    pub offset_original: Option<&'a str>,
    pub orientation: Option<u16>,
}

struct Entry {
    tag: u16,
    kind: u16,
    count: u32,
    data: Vec<u8>,
}

impl Entry {
    fn ascii(tag: u16, text: &str) -> Self {
        let mut data = text.as_bytes().to_vec();
        data.push(0);
        Self {
            tag,
            kind: 2,
            count: data.len() as u32,
            data,
        }
    }

    fn short(tag: u16, value: u16) -> Self {
        Self {
            tag,
            kind: 3,
            count: 1,
            data: value.to_le_bytes().to_vec(),
        }
    }

    fn long(tag: u16, value: u32) -> Self {
        Self {
            tag,
            kind: 4,
            count: 1,
            data: value.to_le_bytes().to_vec(),
        }
    }
}

fn ifd_len(entries: &[Entry]) -> usize {
    let data: usize = entries
        .iter()
        .filter(|entry| entry.data.len() > 4)
        .map(|entry| entry.data.len() + entry.data.len() % 2)
        .sum();
    2 + entries.len() * 12 + 4 + data
}

/// Serialises one little-endian IFD that starts at `offset` in the TIFF block.
fn ifd_bytes(mut entries: Vec<Entry>, offset: usize) -> Vec<u8> {
    entries.sort_by_key(|entry| entry.tag);
    let mut out = Vec::new();
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    let mut data_area = Vec::new();
    let data_start = offset + 2 + entries.len() * 12 + 4;
    for entry in &entries {
        out.extend_from_slice(&entry.tag.to_le_bytes());
        out.extend_from_slice(&entry.kind.to_le_bytes());
        out.extend_from_slice(&entry.count.to_le_bytes());
        if entry.data.len() <= 4 {
            let mut inline = entry.data.clone();
            inline.resize(4, 0);
            out.extend_from_slice(&inline);
        } else {
            out.extend_from_slice(&((data_start + data_area.len()) as u32).to_le_bytes());
            data_area.extend_from_slice(&entry.data);
            if entry.data.len() % 2 == 1 {
                data_area.push(0);
            }
        }
    }
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&data_area);
    out
}

/// A TIFF block (header and IFDs) holding the fields of the spec.
pub fn tiff_block(spec: &ExifSpec) -> Vec<u8> {
    let mut ifd0 = Vec::new();
    if let Some(text) = spec.make {
        ifd0.push(Entry::ascii(0x010F, text));
    }
    if let Some(text) = spec.model {
        ifd0.push(Entry::ascii(0x0110, text));
    }
    if let Some(value) = spec.orientation {
        ifd0.push(Entry::short(0x0112, value));
    }
    if let Some(text) = spec.date_modified {
        ifd0.push(Entry::ascii(0x0132, text));
    }
    let mut exif_ifd = Vec::new();
    if let Some(text) = spec.date_original {
        exif_ifd.push(Entry::ascii(0x9003, text));
    }
    if let Some(text) = spec.date_digitized {
        exif_ifd.push(Entry::ascii(0x9004, text));
    }
    if let Some(text) = spec.offset_original {
        exif_ifd.push(Entry::ascii(0x9011, text));
    }

    let has_exif_ifd = !exif_ifd.is_empty();
    if has_exif_ifd {
        // The pointer is a LONG: its size does not depend on its value.
        ifd0.push(Entry::long(0x8769, 0));
    }
    let exif_offset = 8 + ifd_len(&ifd0);
    if has_exif_ifd {
        for entry in &mut ifd0 {
            if entry.tag == 0x8769 {
                entry.data = (exif_offset as u32).to_le_bytes().to_vec();
            }
        }
    }

    let mut tiff = vec![b'I', b'I', 0x2A, 0x00, 8, 0, 0, 0];
    tiff.extend_from_slice(&ifd_bytes(ifd0, 8));
    if has_exif_ifd {
        tiff.extend_from_slice(&ifd_bytes(exif_ifd, exif_offset));
    }
    tiff
}

/// Inserts an EXIF APP1 segment right after the SOI marker of a JPEG.
pub fn insert_exif(jpeg: &[u8], spec: &ExifSpec) -> Vec<u8> {
    let tiff = tiff_block(spec);
    let length = (2 + 6 + tiff.len()) as u16;
    let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(b"Exif\0\0");
    out.extend_from_slice(&tiff);
    out.extend_from_slice(&jpeg[2..]);
    out
}

pub fn jpeg_bytes_with_exif(width: u32, height: u32, spec: &ExifSpec) -> Vec<u8> {
    insert_exif(&plain_jpeg_bytes(width, height), spec)
}

pub fn write_jpeg_with_exif(path: &Path, image: &RgbImage, spec: &ExifSpec) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, insert_exif(&jpeg_bytes(image, 90), spec)).unwrap();
}

/// Everything observable about a directory tree: relative path, kind, size, modification time
/// and a digest of the content. Equal snapshots mean nothing was created, changed or removed.
pub fn snapshot(root: &Path) -> BTreeMap<String, String> {
    fn visit(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).unwrap();
            let relative = path.strip_prefix(root).unwrap().display().to_string();
            if metadata.is_dir() {
                out.insert(relative, format!("dir {:?}", metadata.modified().unwrap()));
                visit(root, &path, out);
            } else {
                let digest = Sha256::digest(fs::read(&path).unwrap());
                out.insert(
                    relative,
                    format!(
                        "file {} {:?} {:x}",
                        metadata.len(),
                        metadata.modified().unwrap(),
                        digest
                    ),
                );
            }
        }
    }
    let mut out = BTreeMap::new();
    visit(root, root, &mut out);
    out
}

/// Creates a directory junction `link` pointing to `target`; false when it could not be created.
pub fn make_junction(link: &Path, target: &Path) -> bool {
    std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output()
        .is_ok_and(|output| output.status.success())
}

/// Creates a file symbolic link; false when the account is not allowed to (needs developer mode
/// or an elevated process).
pub fn make_file_symlink(link: &Path, target: &Path) -> bool {
    std::os::windows::fs::symlink_file(target, link).is_ok()
}
