# skarzh

Desktop photo tool built with [Tauri 2](https://tauri.app) (Rust backend, system webview) and [Svelte](https://svelte.dev) (SvelteKit in static SPA mode, TypeScript).

Target platform: Windows (macOS possibly later).

> Status: early development. The window offers the session screens (first-run setup, continue or start a new session) and the library screen (scan progress and a virtualised grid of thumbnails); the review screens are added in later tickets.

## Prerequisites (Windows)

- [Rust](https://rustup.rs) via `rustup` (stable toolchain, MSVC target `x86_64-pc-windows-msvc`).
- [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (Visual Studio 2022 Build Tools) with the "Desktop development with C++" workload, which includes the MSVC toolchain and the Windows SDK.
- [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/) (already installed on Windows 11).
- [Node.js](https://nodejs.org) (LTS or newer) with npm.

See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for details.

## Getting started

```sh
npm install
npm run tauri dev
```

The first run compiles the Rust dependencies, which takes a few minutes. Vite serves the front end on `http://localhost:1420` with hot reload; Rust changes trigger a rebuild.

## Build

```sh
npm run tauri build
```

This builds the release executable and the Windows installer. The installer lands in `src-tauri/target/release/bundle/nsis/skarzh_<version>_x64-setup.exe` (about 2.6 MB) and the executable in `src-tauri/target/release/skarzh.exe`. A build takes about 5 minutes from scratch on a quiet 20-thread machine (the release profile uses `lto = true` and `codegen-units = 1`; about 3 minutes with a warm cache). For the executable only, without the installer:

```sh
npm run tauri build -- --no-bundle
```

### Installer

- **Format: NSIS** (`bundle.targets` is `["nsis"]` in `src-tauri/tauri.conf.json`, not `"all"`). NSIS is the usual choice for a per-user installer: it installs without an administrator prompt and needs no extra tooling beyond what Tauri downloads itself. MSI was not chosen: it needs the WiX toolset, and a per-user MSI is awkward to produce (MSI is mainly meant for per-machine installs and managed deployments, which are not a goal here). Only Windows is targeted, so no other bundle type is built.
- **Per user, no administrator prompt**: `bundle.windows.nsis.installMode` is `currentUser`. The application is installed in `%LOCALAPPDATA%\skarzh` by default (the user can pick another folder), the shortcut goes in the current user's Start menu and the uninstall entry is under `HKCU`. The installer also accepts `/S` (silent) and `/D=<folder>` (install folder; it must be the last argument, unquoted).
- **Uninstall**: from Windows settings (Apps) or `uninstall.exe` in the install folder. It removes the program, the shortcut and the uninstall entry, and leaves the session data in `%LOCALAPPDATA%\com.arvarus.skarzh` unless the user ticks the box offered by the uninstaller. Observed with the silent uninstaller: it leaves the small `HKCU\Software\arvarus\skarzh` registry key (the install folder), written by the NSIS template of Tauri.
- **WebView2**: the Tauri default is kept (`downloadBootstrapper`, silent). If the WebView2 runtime is missing (already installed on Windows 11), the installer downloads Microsoft's small bootstrapper and runs it, which needs an internet connection at that moment; when the runtime is present nothing is downloaded and the installer works offline.
- **Metadata**: publisher and copyright `arvarus`, short and long description, category `Photography`, licence `MIT` with `LICENSE` shown by the installer (all in `bundle` of `tauri.conf.json`). The version comes from `tauri.conf.json`, kept in sync by release-please: do not edit it by hand. The identifier stays `com.arvarus.skarzh`.
- **Not signed**: there is no code signing yet, so Windows SmartScreen warns when the installer is downloaded ("Windows protected your PC": More info, Run anyway). There is no auto-update either.
- **Prerequisite**: the first bundling downloads NSIS and a Tauri NSIS plugin (checked by hash) from GitHub into `%LOCALAPPDATA%\tauri`, so it needs internet access once; nothing is installed system-wide.
- **Release**: when release-please creates a release, the `installer` job of `release-please.yml` builds the installer from the tag and attaches it to the GitHub release (see [Continuous integration and releases](#continuous-integration-and-releases)).

## Checks

| Command                | What it does                                                                      |
| ---------------------- | --------------------------------------------------------------------------------- |
| `npm run lint`         | ESLint (TypeScript and Svelte)                                                    |
| `npm run format:check` | Prettier check (`npm run format` rewrites the files)                              |
| `npm run check`        | `svelte-check` (type-checks TypeScript and Svelte)                                |
| `npm run test`         | Vitest unit tests of the front end                                                |
| `npm run verify:front` | The four commands above                                                           |
| `npm run verify:rust`  | `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` |
| `npm run verify`       | `verify:front` then `verify:rust`: run it before every commit                     |

The licence checks (`npm run licenses:check`, `cargo deny`, `npm run notices:check`) are separate from `verify`: see [Licences](#licences).

### Known `npm audit` findings

`npm audit` reports moderate findings (`glob` GHSA-3g3m-2fjr-6pw4, `minimatch` GHSA-g3hv-75wg-m249 and the packages depending on them: `@npmcli/arborist`, `pacote`, `cacache`, `tuf-js`, `npm-packlist`, ...). They all come from one development tool, `license-checker-rseidelsohn` (used by `npm run licenses:check` to list the licences), through its `@npmcli/arborist` dependency. They are accepted: the tool only runs on a developer machine or in CI on the project's own dependency tree, nothing of it is in the application (the shipped front end contains only svelte, SvelteKit, `devalue`, `@tauri-apps/api` and the dialog plugin, see `THIRD_PARTY_NOTICES.md`), and it handles no untrusted glob pattern. There is no non-breaking fix (`npm audit fix` without `--force` changes nothing); revisit when a release of the tool depends on patched `@npmcli/*` packages.

## Session

skarzh works on one session at a time. A session is the user's setup (input folders, output folder, path template) plus everything the application derives from it (scan results, thumbnail cache, perceptual hashes, later review decisions). At each launch the user continues the previous session or starts a new one: a new session deletes all the application data of the previous one. The input and output folders belong to the user: the session logic never modifies or deletes anything in them (it only creates the output folder when it is missing). There is **one exception**, `library_delete` (see [Moving images to the Recycle Bin](#moving-images-to-the-recycle-bin)): on an explicit user action it moves the files of chosen images from the **input** folders to the Windows Recycle Bin, never as a permanent delete, only for paths known by the index and still inside the input folders, only regular files. The output folder is never touched.

The code lives in `src-tauri/src/session/` (plain Rust, unit-tested on temporary directories); the commands in `src-tauri/src/lib.rs` are thin wrappers around it.

### Storage

Everything is under the application local data directory (`%LOCALAPPDATA%\com.arvarus.skarzh`):

```text
session/
  session.json   schemaVersion, config, createdAt, updatedAt (RFC 3339 UTC); written atomically
  thumbnails/    thumbnail cache: <key>.jpg (see Library)
  previews/      large previews of the side panel: <key>.jpg, created on demand (see Previews)
  cache/         index.db: the image index (see Library); later: review decisions...
```

`session.json` is written to a temporary file in the same directory, flushed, then renamed over the target, so a crash never leaves a partial file. A file that is corrupted, or written by a newer schema version, is reported as `unreadable` and never overwritten: the only way out is a reset. Resuming changes nothing on disk. All data derived from a session must live under `session/`, so that a reset wipes it.

A reset deletes `session/` recursively. It refuses (`reset_unsafe`, nothing touched) unless the directory is exactly `<app data>/session`, is not a filesystem root, and neither contains nor lies inside any configured input or output folder. Links (symlinks, junctions) are never followed: a link found inside is removed itself, its target is left alone. A running scan job is cancelled and awaited before anything is deleted (see Library: Scan job); backend jobs added later must be wired the same way.

### Commands

On failure every command returns an error `{ "code": string, "message": string, "context"?: { [key: string]: string } }`; switch on `code`. `context` holds the folders a validation error is about (see "Error codes" below) and is left out when there is none.

| Command                                | Result                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `session_status()`                     | `{ state: "none" }`, `{ state: "existing", summary }` or `{ state: "unreadable", reason }`        |
| `session_create({ config })`           | the created `Session`; `session_already_exists` when anything (even unreadable) is already there  |
| `session_get()` / `session_resume()`   | the saved `Session` (`no_session`, `session_corrupted`, `session_schema_too_new`...)              |
| `session_reset()`                      | nothing; idempotent (no session is not an error); cancels the scan first, `scan_cancel_timeout`   |
| `validate_path_template({ template })` | the template normalised to `/` separators                                                         |
| `preview_path_template({ template })`  | the template rendered with a fixed sample: 2024-07-14, `Canon EOS R6`, `Holidays`, `IMG_0042.jpg` |

JSON shapes (camelCase):

```ts
type SessionConfig = {
  inputFolders: string[];
  outputFolder: string;
  pathTemplate: string;
};
type Session = {
  schemaVersion: number;
  config: SessionConfig;
  createdAt: string; // RFC 3339 UTC
  updatedAt: string;
};
type SessionSummary = {
  inputFolders: string[];
  outputFolder: string;
  pathTemplate: string; // so that the startup screen needs no `session_get`
  createdAt: string;
  updatedAt: string;
};
type AppError = {
  code: string;
  message: string; // English, for logs: the UI never displays it
  context?: { path?: string; otherPath?: string }; // see below
};
type SessionStatus =
  | { state: "none" }
  | { state: "existing"; summary: SessionSummary }
  | { state: "unreadable"; reason: AppError };
```

`session_create` validates the configuration, creates the output folder if needed and stores the path template normalised. Error codes:

| Code                                                                                | Meaning                                                                |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `no_input_folders`                                                                  | no input folder                                                        |
| `path_not_absolute`                                                                 | an input or the output path is relative                                |
| `input_not_found`, `input_not_a_directory`                                          | an input does not exist, or is a file                                  |
| `duplicate_input`                                                                   | the same folder twice (links resolved, case-insensitive)               |
| `nested_inputs`                                                                     | an input is inside another input                                       |
| `output_inside_input`, `input_inside_output`                                        | the output and an input overlap (an identical folder counts as inside) |
| `output_not_a_directory`, `output_create_failed`                                    | the output is a file, or cannot be created                             |
| `session_dir_conflict`                                                              | a folder is, contains or lies inside the application session directory |
| `session_already_exists`                                                            | `session_create` while a session exists: reset first                   |
| `no_session`, `session_file_missing`, `session_corrupted`, `session_schema_too_new` | reading problems (also reported by `session_status`)                   |
| `reset_unsafe`                                                                      | the reset safety checks refused to delete                              |
| `io`                                                                                | other i/o error                                                        |
| `template_*`                                                                        | invalid path template, see below                                       |

The validation errors about a folder carry its path(s) in `context` (strings, camelCase keys), so that the UI can name the folder; the other errors have no `context`. `path` is the offending folder and `otherPath` the folder it conflicts with:

| Code                                                                                                       | `path`                          | `otherPath`                |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------- |
| `path_not_absolute`, `input_not_found`, `input_not_a_directory`, `duplicate_input` (the second occurrence) | the input (as sent)             |                            |
| `nested_inputs`                                                                                            | the inner input                 | the outer input            |
| `output_inside_input`                                                                                      | the output                      | the input that contains it |
| `input_inside_output`                                                                                      | the input                       | the output                 |
| `output_not_a_directory`, `output_create_failed`                                                           | the output                      |                            |
| `session_dir_conflict`                                                                                     | the input or output in conflict |                            |

For example `{ "code": "nested_inputs", "message": "...", "context": { "path": "C:\\photos\\2023", "otherPath": "C:\\photos" } }`. `path_not_absolute` is reported for the first relative path found, input or output.

### Path template

A template is a relative path built from literal text and tokens, for example `{year}/{month}/{camera}/{filename}`. Tokens: `{year}` (4 digits), `{month}` and `{day}` (2 digits), `{camera}` (`unknown-camera` when empty), `{original_folder}` and `{filename}`. Values are sanitised when rendered: characters invalid on Windows and control characters become `_`, trailing dots and spaces are trimmed, and a segment that would be empty or a reserved Windows name is made safe (`_` or a `_` prefix). Each rule has its own error code:

| Code                                                                                     | Rule                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `template_empty`                                                                         | the template is not empty                                                             |
| `template_unknown_token`, `template_unbalanced_braces`, `template_nested_braces`         | only the six tokens, with balanced and non-nested braces                              |
| `template_absolute_path`, `template_drive_letter`, `template_unc_path`                   | relative path: no leading `/` or `\`, no `C:`, no `\\server`                          |
| `template_dot_segment`, `template_empty_segment`                                         | no `.`, `..` or empty segment (`a//b`, trailing separator); `/` and `\` both accepted |
| `template_invalid_character`                                                             | no `<>:"\|?*` or control character in literal text                                    |
| `template_reserved_name`                                                                 | no literal segment named `CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`     |
| `template_invalid_segment_end`                                                           | a literal segment does not end with a dot or a space                                  |
| `template_missing_filename`, `template_duplicate_filename`, `template_filename_not_last` | `{filename}` appears exactly once, in the last segment (`{year}_{filename}` is fine)  |
| `template_too_long`                                                                      | rendered with the longest plausible values, the path stays within 240 characters      |

Applying a template to real files is not implemented yet.

## Library (scan, EXIF, thumbnails, hashes)

`src-tauri/src/library/` indexes the photos of a session. The building blocks are plain Rust (unit-tested on temporary directories, no Tauri type); `src-tauri/src/library_commands.rs` is the thin Tauri layer (commands and events) and `src/lib/library.ts` the typed front-end wrappers. The library screen (see User interface) shows the result.

What it does, for the images found below the input folders:

- **Formats**: JPEG, PNG, WebP and TIFF, recognised by extension (`.jpg .jpeg .png .webp .tif .tiff`, case-insensitive) and then by content (a `.jpg` that is really a GIF is recorded as an error). HEIC and RAW are not supported.
- **Scan**: a read-only walk of the input folders. Symbolic links and junctions are skipped (no loop, no escape from the inputs); other files are ignored. The system folders of a drive (`$RECYCLE.BIN`, `RECYCLER`, `System Volume Information`, case-insensitive, below the input folder; an input folder that is itself named so is the user's choice) are not entered, so an input that is a drive root does not index the files already in the Recycle Bin; the rows of an earlier scan that did walk them disappear at the next scan like any vanished file. A missing or unreadable folder is a warning, not an error, and the index rows below it are kept.
- **EXIF**: date taken (`DateTimeOriginal`, else `DateTimeDigitized`, else `DateTime`), camera make and model, orientation. Missing or damaged EXIF just leaves the fields empty. GPS is not read or stored. The date is stored as written by the camera, `YYYY-MM-DDTHH:MM:SS`, followed by the UTC offset (`+02:00`) when the file has one.
- **Thumbnails**: at most 256 px on the longest side (aspect ratio kept, never upscaled), EXIF orientation applied, transparency flattened on white, JPEG quality 80, stored flat as `session/thumbnails/<key>.jpg`. The key is the first 128 bits of the SHA-256 of the lower-cased path, the modification time and the size, in hexadecimal, so a changed file gets a new thumbnail and an unchanged one finds its own.
- **Previews**: the larger image of the side panel, made on demand (see Previews).
- **Perceptual hash**: 64-bit dHash (`image_hasher`, gradient 8x8) of the orientation-corrected thumbnail, so a resized, recompressed or rotated copy stays close. Two images are duplicates when the Hamming distance of their hashes is at most 5 (a parameter); duplicates are grouped transitively (connected components), by comparing every pair, which is fine up to about 20 000 images (the same cost applies to the similarity sort below).
- **Index**: SQLite (`rusqlite`, bundled) in `session/cache/index.db`, WAL mode, schema version in `PRAGMA user_version` (migrations are applied in order, a newer schema is refused). One row per image: path (unique), size, modification time (ns), pixel size after orientation, format, date taken, camera make and model, orientation, thumbnail file name, hash, `error` (`<code>: <message>` when the file could not be processed) and scan time. Schema version 2 adds the clusters (see Clusters): the tables `clusters` (`id` autoincrement, `name`) and `cluster_members` (`path` primary key, `cluster_id`, indexed), added to an index of version 1 by the migration that the next scan applies (nothing is lost); until then the queries read such an index as empty, as they always did for an older schema. Schema version 3 adds the images the user removed from the session (see Removing images): the tables `removals` (`id` autoincrement) and `excluded_paths` (`path` primary key, `removal`), added by the same kind of migration.

Incremental rules (`library::pipeline::run`): a row whose path, size and modification time are unchanged, and whose thumbnail file still exists, is reused without reading the file (an unchanged file with an error is not retried). A changed file is recomputed in place (same id) and its previous thumbnail removed. A row whose file is gone is deleted with its thumbnail, except below a folder that could not be read in that run. Thumbnail files that no row refers to are removed. A file that cannot be decoded gets its `error` recorded and never stops the run; images over 100 megapixels (still enough for large panoramas) are refused the same way. The work is done by a `rayon` pool of cores - 1 threads (at least 1), one image decoded at a time per worker, within a memory budget (see Memory); a cancel token is checked between files and a progress callback (`scanning` then `indexing`, `done` of `total`) is called from the calling thread. A cancelled run keeps a consistent index and prunes nothing.

### Previews

The side panel of the library screen shows a larger image than the 256 px thumbnail. It is made by the backend (the original is never served to the window) by `library::preview` and the `library_preview` command.

- **Content**: the image decoded through `decode::decode_with` (pixel limit of 100 megapixels, memory permit, EXIF orientation applied), scaled down to at most **1600 px** on the longest side (aspect ratio kept, never upscaled, transparency flattened on white), as a JPEG of quality 85.
- **File**: `session/previews/<key>.jpg`, written through a uniquely named temporary file that is renamed at the end (two calls for the same image at the same time are safe, a crash never leaves a partial preview). The key is the first 128 bits of the SHA-256 of a `preview:1600` prefix, the lower-cased path, the modification time and the size recorded in the index, so a changed file gets a new preview and a preview key never equals a thumbnail key. A preview that exists is reused without reading the original.
- **Cache policy**: previews stay until the session is reset (the folder is under the session directory, so `session_reset` wipes it). There is no eviction and the preview of a changed or deleted photo is not removed when it is replaced: the space used is bounded by the number of images the user looked at (a few hundred kilobytes each).
- **Memory and cancellation**: the decode asks for a permit from the same memory limiter as the scan (`LibraryJob::memory_limiter`, one budget for both), and the wait for it and the work check a cancel token. A session reset cancels it before waiting for the queries in flight. The query gate (`LibraryJob::read_access`) is taken only for the index lookup and for the final write, never while the original is read and decoded (which can hang on a slow disk or a network share and cannot be interrupted): a reset, and the library queries queued behind it, never wait for that. Before writing, under the gate, the preview checks that no reset began since its lookup (its cancel token, which a reset cancels before it takes the write side of the gate) and that the index still exists; otherwise it returns `preview_cancelled` and writes nothing, not even the `previews/` folder, so a preview that ends after a reset never recreates the deleted session. A scan that ends meanwhile does not matter.
- **Errors**: `library_preview` fails with `image_not_found`, `preview_cancelled`, one of the decoding errors of an image (`io`, `unsupported_format`, `too_large`, `decode`), or `index_database` / `index_schema_too_new`; see Library error codes.

### Memory

The workers decode in parallel, and a decoded image takes `width x height x bytes per pixel` (3 for an 8-bit RGB JPEG, 4 for RGBA, 8 for 16-bit RGBA): about 300 to 800 MB for the largest accepted image. Without a bound, a folder of large photos would use that much per worker, and a failed allocation ends the whole application (release builds abort on panic). The total is therefore bounded by a **memory budget** (`library::memory::MemoryLimiter`) shared by the workers, without reducing their number (small photos are not slowed down):

- **Cost**: once the header of a file is read, and before any pixel is decoded, the worker asks for `width x height x bytes per pixel x 2` bytes (`memory::estimate_decode_cost`): the decoded buffer plus one more full-size copy, which exists at the same time when the EXIF rotation is applied (measured: the peak working set of the process decoding one 90 megapixel JPEG with a rotation, alone, is 528 MiB for an estimate of 514 MiB). It waits while the permits already granted plus its cost would go over the budget. The permit is given back as soon as the full-size pixels are dropped, right after the thumbnail is rendered (the hash and the thumbnail file are written without holding it), and on every other way out (error, cancellation).
- **Budget**: a quarter of the physical memory (`GlobalMemoryStatusEx`), clamped between 1 and 4 GiB; 2 GiB when the memory cannot be read. Setting `Options::memory_budget_bytes` (`Some(bytes)`) replaces it; the application does not set it, tests use tiny values to decode one image at a time. With the 4 GiB maximum, 19 workers (a 20-thread machine) decoding 24 megapixel RGB photos (144 MB each) never wait; an 800x600 photo costs 2.9 MB.
- **A huge image runs alone**: an image whose cost is over the whole budget is still processed, when nothing else is running, and nothing else starts while it runs. Progress is guaranteed (no deadlock) and the memory stays bounded by the largest accepted image.
- **Fairness**: requests are served in arrival order (FIFO), so a large image cannot wait forever while small ones keep arriving; the price is that a waiting large image holds back the ones behind it until enough memory is free.
- **Cancellation**: a worker waiting for memory looks at the cancel token every 25 ms and leaves without recording anything.

To measure it, two ignored tests (`library::pipeline::perf`) generate a mixed folder (12 JPEGs of 60 to 90 megapixels, 30 of 24, 1000 of 800x600) in `SKARZH_PERF_DIR` and print the peak working set of a run: `cargo test --manifest-path src-tauri/Cargo.toml --release --lib perf_generate_mixed -- --ignored --nocapture`, then `... perf_mixed_folder -- --ignored --nocapture` (`SKARZH_PERF_BUDGET_MIB` overrides the budget). Delete the folder afterwards.

The input folders are only ever read. The index must be closed (`IndexStore::close` or dropped) and the run finished before the session directory is deleted: `session_reset` takes care of it (see Scan job).

### Scan job

One scan runs at a time, on its own OS thread (`std::thread`: neither the main thread nor an async worker), so the window never blocks; the images are processed by the `rayon` pool described above. The Tauri-free core is `library::job::LibraryJob` (managed state), `src-tauri/src/library_commands.rs` forwards its events to the window.

- `scan_start` reads the **current session** (input folders, cache and thumbnails folders): the front end never gives a path. It returns at once. It fails with `no_session` (or the reading error of an unreadable session) and with `scan_already_running` while a job runs.
- `scan_cancel` sets the cancel token; the job notices it between two files, keeps the index consistent, prunes nothing and ends with the status `cancelled`.
- A second `scan_start` after a complete run is a quick no-op for the data: every row is reused without reading the photos (only the folder walk and the checks are repeated).
- A job that fails as a whole (index database, i/o) ends with `failed` and the `scan://failed` event; a damaged photo never does, it is recorded in its row. In debug and test builds a panic in the job is caught and becomes `failed` with `internal_error`; with the release profile (`panic = "abort"`) a panic ends the process, which is why decoding is guarded by the pixel limit and returns errors. The job state sits behind a mutex that is never held while working, and a poisoned lock is taken over, so a job can not block the UI.
- **Reset**: `session_reset` first cancels the running job and waits for its thread (up to 10 seconds: on a timeout it returns `scan_cancel_timeout` and deletes nothing), waits for the queries in flight (they hold a read gate while their index connection is open), blocks new jobs (`no_session`) and queries during the deletion, deletes the session directory (no index handle is left open, which Windows would not allow), then sets the status back to `idle`. `session_create` also leaves the status `idle`.

### Commands

Errors are `{ code, message }` (see the error codes below); the arguments are named like the properties below.

| Command                                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scan_start()`                                              | nothing; starts the job and returns at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `scan_cancel()`                                             | nothing; stops the running job (nothing happens when there is none)                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `scan_status()`                                             | `ScanStatus`: `idle`, `running` (+ latest progress), `finished`, `failed`, `cancelled`                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `library_stats()`                                           | `{ total, failed, hashed }` (images removed from the session are not counted)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `library_list({ sort, offset, limit, similarityDistance })` | `ImageRecord[]`: `sort` is `"path"` (default), `"dateTaken"`, `"similarity"` (see Similarity order) or `"cluster"` (see Clusters); `limit` is capped at 1000; `similarityDistance` 0 to 64 (default 5, `invalid_argument` otherwise) is only read by `"similarity"`                                                                                                                                                                                                                                                        |
| `library_get({ id })`                                       | the `ImageRecord`, or `null`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `library_position({ id, sort, similarityDistance })`        | the `offset` at which `library_list` (same `sort` and `similarityDistance`) returns the image, or `null` when it is not in the library                                                                                                                                                                                                                                                                                                                                                                                     |
| `library_ids({ sort, offset, limit, similarityDistance })`  | `{ id, size }[]`: the ids and file sizes of the images at positions `offset` to `offset + limit` of the order of `library_list` (same `sort` and `similarityDistance` rules); `limit` is capped at 50 000 per call (a whole library takes `ceil(total / 50000)` calls), empty past the end; a `"similarity"` answer can be shorter than the range while a scan runs                                                                                                                                                        |
| `library_preview({ id })`                                   | the absolute path of the JPEG preview (1600 px at most), made now unless it exists                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `cluster_create({ ids })`                                   | `{ id, name, size }`: the new cluster, or the existing one unchanged (id and name kept) when the images are exactly all the images of one cluster (see Clusters); `invalid_argument` for no id or more than 100 000, `image_not_found` when none of the ids is in the library                                                                                                                                                                                                                                              |
| `cluster_rename({ id, name })`                              | `{ id, name, size }`; `name` is trimmed, 1 to 80 characters, no control character (`invalid_argument`); `null` or an empty text gives back the automatic name; `cluster_not_found`                                                                                                                                                                                                                                                                                                                                         |
| `cluster_dissolve({ id })`                                  | nothing; the images stay in the library; `cluster_not_found`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cluster_members({ id })`                                   | `{ cluster: { id, name, size }, images: [{ id, size }] }`: the images by path, read in one snapshot (`images.length == cluster.size`); `cluster_not_found`                                                                                                                                                                                                                                                                                                                                                                 |
| `library_remove({ ids })`                                   | `{ removalId, removed }`: removes the images from the session until it is reset (see Removing images); `removed` is how many were hidden, `removalId` undoes this removal while it is the last one; `invalid_argument` for no id or more than 100 000, `image_not_found` when none of the ids is a visible image                                                                                                                                                                                                           |
| `library_restore({ removalId })`                            | `{ restored }`: undoes the removal `removalId` if it is still the last one (the images are back, in their clusters), `restored` is how many; 0 for an older removal, one already undone or a reset session; `invalid_argument` unless `removalId` is positive                                                                                                                                                                                                                                                              |
| `library_delete({ ids })`                                   | `{ deleted: number[], failed: [{ id, code }] }`: moves the files of the images to the **Windows Recycle Bin** and removes the images from the library (see Moving images to the Recycle Bin); `failed` says why an image was left untouched (`image_not_found`, `file_not_found`, `outside_input_folders`, `not_a_regular_file`, `permission_denied`, `file_in_use`, `recycle_bin_unavailable`, `trash_failed`); `invalid_argument` for no id or more than 10 000, `delete_cancelled` when a session reset began meanwhile |
| `duplicate_groups({ maxDistance })`                         | `number[][]`: groups of image ids; `maxDistance` 0 to 64 (default 5), else `invalid_argument`                                                                                                                                                                                                                                                                                                                                                                                                                              |

The queries open their own short-lived read-only connection on `cache/index.db`, so they work while a job writes. Before the first scan (no index yet) they return an empty result, not an error; they never create anything.

#### Similarity order

`library_list` with `sort: "similarity"` puts the near-duplicates next to each other, for a Hamming distance of at most `similarityDistance` between hashes (the front end offers strict / standard / wide as 2 / 5 / 10). The order is:

1. the groups of near-duplicates (connected components, as `duplicate_groups`), the largest group first; groups of the same size are ordered by the path of their first image; inside a group the images are ordered by path;
2. then the images that have a hash and no similar image, by path;
3. then the images without a hash (scan error), by path.

"By path" is the order of `sort: "path"` (case-insensitive, then id). The dHash finds near-duplicates (a resized, recompressed or slightly edited copy), not pictures that look alike for a human.

The order of the whole library cannot be made by SQLite, so it is computed from all the hashes (every pair is compared: O(n²), a fraction of a second up to about 20 000 images, which is the limit; beyond it the first page of a new order takes noticeably longer) and kept in memory for the last 3 distances (8 bytes per image); a page is a slice of it. It is computed again after every scan end (finished, cancelled or failed), after a reset, and, while a scan runs, for the first request made at least one second after the previous refresh once new images were committed, so the order is at most about a second behind the index. Only one order is computed at a time (a request for another distance waits for its turn). An order that is one refresh old when a page is served is served as it is (the next request recomputes it), but a page never holds ids that were read before a reset or the end of a scan: when one of those happens twice during a single request, the page is empty (the front end reloads on those events). A page can be shorter than `limit` while a scan runs, because an image that vanished since the order was made is skipped. `ImageRecord` is the same for every sort.

#### Clusters

A cluster is a group of images the user makes by hand ("Create cluster" on the selection). An image is in at most one cluster; creating a cluster moves the images out of the one they were in, and a cluster left without any image disappears in the same transaction. Dissolving a cluster only removes the grouping: no image and no file is touched. There is no automatic clustering, no nesting.

- **Storage**: in the index (`cache/index.db`, schema version 2), nothing outside the session directory, so a session reset wipes them. Membership is keyed by the image **path** (`cluster_members.path` is the primary key, which is what makes "at most one cluster" a rule of the database): a rescan, and the re-indexing of a changed file (same path, new mtime), keep the cluster. A file that vanishes leaves its member dormant (it is in no list, no size, no order; it is back with the file); a cluster that has no indexed image left is deleted by the next `cluster_create`.
- **Name**: `id` is an `AUTOINCREMENT` (the creation order, never reused within a session, also the number shown for an unnamed cluster); `name` is what the user typed or `null`. The backend never produces a text for the user: the front end shows `name ?? t("cluster.auto", { n: id })` ("Cluster 3"). A name is trimmed and has at most 80 characters (counted as characters) and no control character; renaming to an empty text, or to `null`, gives back the automatic name.
- **In the records**: `library_list`, `library_get` (and so every sort, the `similarity` pages included) join the cluster tables, so an `ImageRecord` carries `clusterId` and `clusterName` (`null` without a cluster; `clusterName` is also `null` for an unnamed cluster).
- **Sort `cluster`** (`library_list`, `library_position`, `library_ids`): the clusters first, in the order they were created, their images by path; then the images that are in none, by path. It is a plain `ORDER BY` of the database (`c.id IS NULL, c.id, path, id` over the same join as the pages), written once for the three commands, so they agree (a test checks it); there is no cache and nothing to invalidate: it is always the order of the clusters at that moment, and the front end only has to read its pages again after a cluster command. The `similarity` cache is not involved either (it holds ids and hashes, and the clusters are joined when the page is read).
- **Commands** hold the read side of the query gate (`LibraryJob::read_access`) while their connection is open, like the queries, so a session reset waits for them and they never create anything (there is no index: `image_not_found` / `cluster_not_found`; an index of an older schema reads the same way until a scan migrates it). The writers use a read-write connection with a busy timeout of 5 seconds, in short transactions: next to a scan that writes they wait for its batch. `cluster_create` takes at most 100 000 ids (more is `invalid_argument`); repeated ids count once and ids that are not in the library any more are skipped (`image_not_found` when none is left, nothing is created then). When the images are exactly all the images of one existing cluster, `cluster_create` changes nothing and returns that cluster with its name (grouping a whole cluster again must not replace it with an unnamed one); any other set, even a part of a cluster or a cluster plus one image, makes a new cluster.

#### Removing images

"Remove from session" hides images for the rest of the session, without touching a file: the input and output folders are never written to, whatever happens here. It is for the images the user does not want to see or sort (a blurry shot, a screenshot). There is no "removed images" list and no command that reads them: an image that is removed is gone from the user's point of view until the session is reset.

- **What it hides**: a removed image is in no page (`library_list`, every sort), no count (`library_stats`), no position or id range (`library_position`, `library_ids`), no `library_get` (`null`: the front end treats it as an image that does not exist any more), no cluster (`cluster_members`, the size of a cluster), no `duplicate_groups` and no similarity order. `library_preview` of its id is `image_not_found`, and `cluster_create` skips it like an unknown id.
- **Storage**: in the index (schema version 3), keyed by the image **path** (`excluded_paths.path` is the primary key), so a rescan, the re-indexing of a changed file and even a file that goes and comes back (with a new id) stay hidden: a later scan never brings an image back. The row of the image stays in the index and the scan still maintains it (a row the scan does not see is deleted, which would leave nothing to bring back); every read leaves it out. A session reset deletes the index, so it forgets every removal with the rest of the session. Nothing else makes an image visible again.
- **Undo**: `library_remove` answers `{ removalId, removed }`. `library_restore({ removalId })` makes exactly that removal's images visible again, with the clusters they were in (same id, name and members). **Only the last removal can be undone**: removing again first makes the previous removal final, and restoring an older number, one already undone or one from before a reset is not an error, it answers `{ restored: 0 }`. The numbers come from an `AUTOINCREMENT` and are never reused.
- **Clusters**: a removed image leaves its cluster for every read (the size of the cluster, `cluster_members`, `clusterId` in the records). While the removal can be undone its membership is kept, so the undo gives the cluster back as it was, even when every image of it was removed (the cluster is then empty and no image shows it); when the removal becomes final (a new removal is made), the membership of its images is deleted and the clusters left with no image to show are deleted. Grouping the visible images of a cluster whose other members were removed is "the whole cluster": it comes back unchanged.
- **Commands** hold the read side of the query gate (`LibraryJob::read_access`) while their connection is open, like the cluster commands: a session reset waits for them (never the other way round), they never create or migrate anything (no index, or an older schema until a scan migrates it: `image_not_found` for `library_remove`, `restored: 0` for `library_restore`), and they use one short write transaction with a busy timeout of 5 seconds, so next to a scan they wait for its batch. After the change they bump the generation of the similarity cache, so the orders computed before are made again at the next page. `library_remove` takes at most 100 000 ids (repeated ids count once, unknown or already removed ones are skipped).
- **Cost**: the scan still decodes, hashes and makes thumbnails for the removed images that changed (it does not know about the removals); the previews and thumbnails stay under the session folder until a reset.

An `ImageRecord` has the fields of the index row (`id`, `path`, `size`, `width`, `height`, `format`, `dateTaken`, `cameraMake`, `cameraModel`, `orientation`, `thumbnail`, `dhash` as 16 hexadecimal digits, `error`, `scannedAt`) plus `thumbnailPath`: the absolute Windows path of the thumbnail file, or `null`. It is built from the session thumbnails folder and the stored name only when that name is exactly `<32 lower-case hex>.jpg`, so nothing outside the folder can be produced. It also has `modifiedMs`, the modification time of the file when it was indexed, in milliseconds since the Unix epoch (the index keeps nanoseconds, which do not fit a JavaScript number). An image that is in a cluster also has `clusterId` and `clusterName` (see Clusters).

`library_preview` returns the path of the preview, built like `thumbnailPath` (only for a name that is exactly `<32 lower-case hex>.jpg`, in the session `previews/` folder), to give to `previewUrl(path)`.

#### Moving images to the Recycle Bin

`library_delete({ ids })` is **the only action of the application that changes the user's files**, and the one exception to "the input and output folders are never modified": on an explicit user action it moves the files of the chosen images to the **Windows Recycle Bin** (the user restores them from Explorer). It is never a permanent delete, there is no code path that deletes a file for good, and the output folder is never touched. There is no undo in the application (the Recycle Bin is the undo) and no keyboard shortcut.

- **What is accepted**: only images the user can see. Unknown ids, images removed from the session and images already deleted are reported as `image_not_found`, per image. The path always comes from the index, never from the front end, and every image is checked **before** anything is moved: (1) its folder, once resolved by the file system (`..`, symbolic links and junctions followed, `\\?\` prefixes, case ignored), is inside one of the session's input folders (`outside_input_folders` otherwise, including a junction created later that leads out of them, a relative path, the output folder); (2) the entry itself, looked at without following links, is a regular file, not a symbolic link, a junction or a folder (`not_a_regular_file`; a cloud placeholder, such as a OneDrive file, is a regular file here as it is for the scan); (3) it exists (`file_not_found`); (4) no folder of its resolved path is named `$RECYCLE.BIN`, `RECYCLER` or `System Volume Information` (case ignored): a file already in the Recycle Bin is never handed to the shell again, whose behaviour on it is unknown (the scan does not index these folders either; this is the second line of defence). It is refused as `outside_input_folders`, and the rule looks at the whole resolved path, so an input folder that lies inside such a folder is refused too (the safe side). **Check and move are not atomic**: the shell crate resolves the parent folder again just before it moves the file, so a process that can write in that folder could swap a folder for a junction between the two. The outcome is still the Recycle Bin (never a permanent delete) and such a process already has the rights of the user, so the window is accepted. The file may have changed since the scan (its size or time differ from the row): it is moved all the same, the path being what the user chose.
- **Result**: `{ deleted, failed }`, both in the order of the ids given (repeated ids count once). `deleted` are the ids moved to the Recycle Bin: they are no longer in the library. If the index cannot be written after the files moved (a locked or damaged index), the call still answers with those ids in `deleted` (never an error: a retry would only say `file_not_found`); their rows stay, with their cluster and derived files, until the next scan finds the files gone, and the front end, which reads the library again after every call, treats the ids as deleted. An error is only returned when nothing was moved. Every id of `failed` is `{ id, code }` and that image is **left exactly as it was** (row, cluster, thumbnail, preview), whatever happened to the others: `image_not_found`, `file_not_found` (the file is not there, it stays until a scan sees it gone), `outside_input_folders`, `not_a_regular_file`, `permission_denied` (Windows refuses), `file_in_use` (another program has it open), `recycle_bin_unavailable` (the shell cannot put the file in the Recycle Bin, for example a network share or removable drive without one, or a file bigger than the bin: it is **not** deleted instead), `trash_failed` (anything else). At most 10 000 ids per call (`invalid_argument` for none or more: a larger selection is split by the caller, each file being a separate call to the shell). The call fails as a whole (`{ code, message }` like the others) only for `invalid_argument`, `no_session`, the index codes, or `delete_cancelled`.
- **What leaves with an image** (the file first, then the index, in one `BEGIN IMMEDIATE` transaction for the files that were moved): its row, its cluster membership (and a cluster left without an image is deleted), its row of excluded paths (so a file that comes back at that path, restored from the Recycle Bin for instance, is a plain new file at the next scan), its thumbnail and its preview (named from the rows read before the move, so a scan that deleted the row meanwhile leaves nothing behind). A cluster left without a visible image is deleted: as `cluster_create` does, this collects **every** cluster with no visible image, not only the ones of the deleted images. `library_restore` of an earlier removal never brings a deleted image back (it only counts the images it still finds). The similarity cache is bumped (generation, not epoch: other ids stay valid), so no cached order serves a deleted id. Everything is by path and idempotent.
- **Gate**: moving a file can take any time (disk, network share, antivirus) and cannot be interrupted, so the query gate is **never held while a file moves**. The call takes the read side only (1) to read the rows of the images and the reset cancel token (the one of the previews), and (3) to write the index and remove the derived files, and checks between the two that no reset began. Like a preview, a session reset therefore never waits for it, and neither do the queries behind that reset. A reset that begins meanwhile cancels the token: no further file is started (the check is between two files, never in the middle of one), nothing is written, the session folder is not recreated, and a call that ends after a reset and a new session writes nothing in the new one. The call answers `delete_cancelled`; the files already moved are in the Recycle Bin, which is right whatever happens to the session (a reset that gave up, `scan_cancel_timeout`, ends it the same way: the rows of the moved files are then deleted by the next scan).
- **Next to a scan**: nothing stops the scan (it only reads, and writes in short batches the 5 s busy timeout waits for). A scan that read a file just before it moved may still write its row afterwards: the image then shows until the next scan deletes the row like any vanished file, and deleting it again answers `file_not_found`.
- **Real backend**: `library::recycle_bin` (trait `Trash`, implemented by `RecycleBin` with the [`trash`](https://crates.io/crates/trash) crate, Windows `IFileOperation` with `FOF_ALLOWUNDO | FOF_WANTNUKEWARNING | FOF_NO_UI`: a file the shell would have to destroy instead of recycling is refused). Each call runs on its own short-lived thread (the crate initialises COM on the thread that calls it). The tests use a fake backend and never touch the real bin.

### Events

Emitted to the window with `app.emit`, payloads in camelCase:

| Event             | Payload                                                                                                                   | When                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `scan://progress` | `{ phase: "scanning" \| "indexing", done, total }` (`total` is `null` while scanning)                                     | at most about 10 per second; the first and the last report of a phase are always sent |
| `scan://finished` | the `Summary` (`found`, `new`, `updated`, `unchanged`, `removed`, `failed`, `cancelled`, `thumbnailsWritten`, `warnings`) | the job ended, also when it was cancelled (`cancelled: true`)                         |
| `scan://failed`   | `{ code, message }`                                                                                                       | the job failed as a whole                                                             |

`scan_status` always tells the truth (including the latest, unthrottled progress while running), so a window that was reloaded can resynchronise from it.

### Library error codes

| Code                      | Meaning                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scan_already_running`    | `scan_start` while a scan runs                                                                                                                                                                                                                                                                                                                                     |
| `scan_cancel_timeout`     | `session_reset` could not stop the running scan within 10 seconds: nothing was deleted                                                                                                                                                                                                                                                                             |
| `index_database`          | the index database could not be read or written                                                                                                                                                                                                                                                                                                                    |
| `index_schema_too_new`    | the index was written by a newer version                                                                                                                                                                                                                                                                                                                           |
| `invalid_argument`        | a parameter is out of range (`maxDistance`, `similarityDistance`, the ids or the name of a cluster, the ids of `library_remove` and `library_delete`, a non-positive `removalId`)                                                                                                                                                                                  |
| `image_not_found`         | `library_preview` for an id that is not in the index (or a session that was reset meanwhile, or an image that was removed from the session); `cluster_create` and `library_remove` when none of their ids is a visible image in the index; one image of the `failed` list of `library_delete` (an id that is unknown, removed from the session or already deleted) |
| `cluster_not_found`       | `cluster_rename`, `cluster_dissolve` or `cluster_members` for a cluster that does not exist (dissolved, or a session that was reset meanwhile)                                                                                                                                                                                                                     |
| `preview_cancelled`       | `library_preview` interrupted by a session reset (also one that ended after it)                                                                                                                                                                                                                                                                                    |
| `delete_cancelled`        | `library_delete` stopped because a session reset began meanwhile: no file was started after it and nothing was written, the files already moved are in the Recycle Bin                                                                                                                                                                                             |
| `file_not_found`          | `library_delete`, for one image: its file is not there (it stays in the library until a scan sees it gone)                                                                                                                                                                                                                                                         |
| `outside_input_folders`   | `library_delete`, for one image: its path, once resolved, is not inside an input folder of the session, or lies in `$RECYCLE.BIN`, `RECYCLER` or `System Volume Information` (nothing is touched)                                                                                                                                                                  |
| `not_a_regular_file`      | `library_delete`, for one image: the entry is a symbolic link, a junction or a folder, not a regular file (nothing is touched)                                                                                                                                                                                                                                     |
| `permission_denied`       | `library_delete`, for one image: Windows does not allow moving the file to the Recycle Bin                                                                                                                                                                                                                                                                         |
| `file_in_use`             | `library_delete`, for one image: another program has the file open                                                                                                                                                                                                                                                                                                 |
| `recycle_bin_unavailable` | `library_delete`, for one image: the shell cannot put the file in the Recycle Bin (network or removable drive without one, file bigger than the bin); it is not deleted instead                                                                                                                                                                                    |
| `trash_failed`            | `library_delete`, for one image: any other failure of the move to the Recycle Bin                                                                                                                                                                                                                                                                                  |
| `unsupported_format`      | `library_preview`: the content is not a supported image format (also an image error code)                                                                                                                                                                                                                                                                          |
| `too_large`               | `library_preview`: over the pixel limit, 100 megapixels (also an image error code)                                                                                                                                                                                                                                                                                 |
| `decode`                  | `library_preview`: damaged file, the decoder refused it (also an image error code)                                                                                                                                                                                                                                                                                 |
| `internal_error`          | something that should not happen (a panicking job in a debug build, a thread that did not start)                                                                                                                                                                                                                                                                   |
| `io`                      | i/o error on the application data (also in the table above)                                                                                                                                                                                                                                                                                                        |

`no_session` (and the other session reading errors) is also returned by `scan_start`, and by a `scan_start` that races with a reset.

### Image error codes

An image that could not be processed has its `error` recorded as `<code>: <message>`; the front end shows a message chosen from the code only (the message after the colon is for developers). A code the front end does not know gets a generic message.

| Code                 | Meaning                                        |
| -------------------- | ---------------------------------------------- |
| `io`                 | the file could not be read                     |
| `unsupported_format` | the content is not a supported image format    |
| `too_large`          | over the pixel limit (100 megapixels)          |
| `decode`             | damaged file, the decoder refused it           |
| `thumbnail`          | the thumbnail could not be rendered or written |

### Thumbnails, previews and the asset protocol

The thumbnails and the previews are served to the window by the asset protocol of Tauri (no base64 through the IPC): the front end turns `thumbnailPath` (or the path `library_preview` returned) into a URL with `convertFileSrc` (`thumbnailUrl(image)` and `previewUrl(path)` in `src/lib/library.ts`) and uses it as the `src` of an `<img>`.

- The protocol is enabled in `src-tauri/tauri.conf.json` (`app.security.assetProtocol`, cargo feature `protocol-asset` of `tauri`) with a scope limited to two folders of the session, `$APPLOCALDATA/session/thumbnails/*` and `$APPLOCALDATA/session/previews/*` (that is `%LOCALAPPDATA%/com.arvarus.skarzh/session/thumbnails` and `.../previews`; both are flat). Any other path is refused (403) by the protocol.
- The `fs` plugin is not used and no `fs` permission is granted to the window: the capabilities stay `core:default` and `dialog:allow-open`.
- The content security policy is restrictive (see `app.security.csp`): same-origin only, images from `self`, `asset:` and `http://asset.localhost`, IPC through `ipc:` and `http://ipc.localhost`, no object, no framing, scripts and style sheets only from the application itself (inline `style` attributes are allowed through `style-src-attr`). Tauri adds the hashes of the inline scripts of the built pages. The policy is only enforced by the packaged application: with `npm run tauri dev` the page is served by Vite and Tauri injects nothing (a `devCsp` setting has no effect there), so check a release build (`npm run tauri build -- --no-bundle`) when changing it. Images are loaded through `<img>` (the policy does not allow `fetch` of `asset:` URLs).

### Front-end wrappers

`src/lib/library.ts` (components never call `invoke`; the library screen uses them through `LibraryView`, `ScanState`, `ImagePages` and `ImagePreview`): `startScan`, `cancelScan`, `getScanStatus`, `getLibraryStats`, `listImages({ sort, offset, limit, similarityDistance })` (`similarityDistance` is only sent for the `similarity` sort), `getImage(id)`, `getPreview(id)` (the path of the preview), `getDuplicateGroups(maxDistance?)`, the cluster commands `createCluster(ids)`, `renameCluster(id, name)`, `dissolveCluster(id)` and `getClusterMembers(id)`, the event helpers `onScanProgress`, `onScanFinished` and `onScanFailed` (each resolves with the function that stops listening), `thumbnailUrl(image)` (`null` without thumbnail) and `previewUrl(path)`. Types: `ImageRecord`, `LibraryStats`, `ScanSummary`, `ScanProgress`, `ScanStatus`. Failures are thrown as `AppFailure` like in `src/lib/session.ts`, and every error code above has a message in `src/lib/errors.ts` (a test keeps the two in sync).

## User interface

Every launch starts from `session_status` (a full reload of the window does too), then shows one of these screens:

| Status       | Screen                                                                                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (reading)    | A short loading message. If `session_status` fails, an error with a **Try again** button.                                                                                                                           |
| `none`       | The **setup wizard** (first run, or after a reset).                                                                                                                                                                 |
| `existing`   | A summary of the previous session (input folders, output folder, path template, creation date, all from the `summary` of `session_status`: no other call) and two choices: **Continue session** or **New session**. |
| `unreadable` | An explanation that the previous session cannot be resumed (corrupted, or written by a newer version), with **New session** as the only choice.                                                                     |

- **Setup wizard**: add one or more input folders (native folder picker, several folders at once, duplicates ignored, each one removable), choose the output folder (it is created when missing), and edit the path template (suggested: `{year}/{month}/{filename}`). The template is checked as you type with `validate_path_template` / `preview_path_template`: the error of the current rule is shown, or a preview built from the sample photo. The tokens are listed and can be inserted at the caret. **Create session** is disabled until there is at least one input folder, an output folder and a valid template. A refusal by `session_create` (`input_not_found`, `nested_inputs`, `output_inside_input`...) is shown next to the field it is about, naming the folder(s) from the error `context` (`Input folder not found: C:\photos`).
- **New session** always asks for a confirmation that lists what is deleted (the settings, the thumbnails and previews caches, the computed hashes, the scan data) and states that the photos in the input and output folders are never touched. Cancelling keeps the session; confirming calls `session_reset` and opens the wizard.
- **Library**: after creating or continuing a session the window shows the library, see below.

### Library screen

On entering the screen skarzh asks the backend for the state of the scan. With no scan running it starts one by itself (on a session that was scanned before this is quick: unchanged photos are not read again); a scan that is already running is just followed. The header has:

- the **scan state**: while it runs, the step (looking for images, then reading them), a progress bar (indeterminate while the number of images is not known yet, then "done of total") and a **Cancel** button; when it ends, the counts (images found, new, unreadable, removed) with **Scan again**; a cancelled scan keeps what it found; a failed scan shows a message for the error (never the raw backend text) with **Try again**. Warnings (an input folder that does not exist any more, one that cannot be read...) are in a collapsible list.
- the **number of images** and a **Sort by** control: path, date taken (oldest first, undated last), **Similarity** or **Cluster** (the clusters first, then the images that are in none, see Clusters). Changing the order goes back to the first image. The choice is not remembered between launches.
- with **Similarity**, a **Similarity level** control appears next to it: **Strict** (Hamming distance 2 between the perceptual hashes: almost identical images only), **Standard** (5, the default: also a resized or recompressed copy) or **Wide** (10: also lightly edited or cropped copies, with some unrelated images grouped by mistake). The grid then shows the groups of near-duplicates one after the other, the largest group first, then the images that have no similar one (see "Similarity order" above); there is no visual marker between groups. Changing the level behaves like changing the sort (pages dropped, back to the first image, side panel closed). The level is kept until the screen is left, not between launches. The control is a labelled native `select`; the meaning of the current level is its tooltip and its accessible description. While a scan runs the order is refreshed with the grid (about once a second), so it can move under your eyes until the scan ends.
- the **session details** (folders, template, creation date) in a collapsible section.

Below, the **thumbnail grid**: square cells of 168 px (176 px with the gap) in as many columns as fit the window, resized with it. Only the rows on screen (plus two above and two below) exist in the page, so a library of thousands of images stays smooth; the scroll bar covers the whole library. The records are loaded on demand, 250 at a time, and a bounded number of pages is kept in memory; a cell whose record is not there yet shows a grey placeholder. An image that could not be processed shows a crossed-out picture; hover it (or focus it) to read why. The file name shows over a thumbnail on hover and when it has the keyboard focus. While a scan runs the number of images is refreshed about once a second and the grid grows as images are indexed, without redrawing the cells that are already showing. With no image at all (once the scan ended) the screen suggests checking the input folders.

Keyboard: the grid is one tab stop (`role="grid"`); once focused, the arrow keys move by one cell or one row, **Home** and **End** go to the first and last image, **Page Up** and **Page Down** move by a screenful. The cell with the focus is outlined and scrolled into view. A single click on a cell, or **Space** on the cell with the focus, selects it and opens the side panel (see below). **Enter** on the cell with the focus, or a **double click**, opens the image full screen (see below) and selects it too, so the panel is up behind it. While the panel is open the arrow keys (and Home, End, Page Up and Page Down) change the selection and the panel follows. Several images can be selected at once (see "Selecting several images" below).

| Key or gesture               | In the grid                                             | In the full screen view                   |
| ---------------------------- | ------------------------------------------------------- | ----------------------------------------- |
| Arrows, Home, End, Page keys | move the cursor (and the selection if a panel is open)  | (Left / Right only, see below)            |
| Space, single click          | selects only this image, opens the side panel           |                                           |
| Ctrl+click, Ctrl+Space       | adds the image to the selection, or removes it          |                                           |
| Shift+click, Shift+arrows    | select the range from the selected image to this one    |                                           |
| Ctrl+arrows                  | move the cursor without changing the selection          |                                           |
| Ctrl+A                       | selects every image of the library                      |                                           |
| Enter, double click          | opens the image full screen (and selects only that one) | (on a button: presses it)                 |
| Left / Right                 |                                                         | previous / next image                     |
| Delete                       | (nothing)                                               | asks to move the image to the Recycle Bin |
| Escape                       | closes the side panel and clears the selection          | closes the view, the panel stays          |

**Side panel**: opens on the right of the grid when an image is selected; the grid gets narrower (fewer columns) and keeps its place: the selected image, when it is on screen, otherwise the first image on screen, stays at the same height instead of jumping. Closing the panel does the same. It is a labelled `complementary` region with a close button and:

- the **large preview** (1600 px at most, from `library_preview`, orientation applied) in a fixed frame; while it loads the thumbnail is shown blurred and "Loading the preview…" is announced politely (`role="status"`). The preview of an image is only requested once the selection has rested on it for 120 ms, so holding an arrow key does not decode every image on the way. A failed preview shows a message chosen from the error code (never the raw text) with **Try again**; an image the scan could not process shows the message of its error and requests no preview.
- the **details** the index already holds: file name (heading), location (the folder), size (human readable and in bytes), dimensions in pixels, format, date taken (`formatDateTime`), camera (make and model), orientation, and the modification date the file had when it was indexed. What the index does not know shows "Not available".

**Escape** or the close button closes the panel (the close button, and Escape pressed inside the panel, give the focus back to the grid). Changing the sort order or the similarity level, or a library that shrinks under the selection, closes it (and the full screen view with it).

**The selection is an image, not a place in the grid.** While a scan runs the list changes under the selection: images are inserted before it (path and date orders) or the whole list is re-ordered (similarity order). The panel and the full screen view keep showing the same image, and the selection in the grid (outline, `aria-selected`) moves to its new cell. The refresh does not scroll the grid and does not move the keyboard cursor away from the image (the grid only scrolls to the selection after an action of yours: a click, a key, the full screen view moving on); the arrow keys always move to the neighbour of the selected image in the current order, wherever it is now. The position of the image is read from a page the grid has loaded **and that is up to date** (a page kept in memory after you scrolled away still holds the list as it was before the refresh, so it is not trusted for the position). After a refresh of the list, once the pages of the window have caught up, the front end asks the backend (`library_position`) only when no up to date page holds the image, one request at a time (what changed meanwhile is asked once it ends), and the panel keeps showing the image it knew meanwhile. If a rescan removed the image (the backend finds no such image any more), the selection is closed, and the full screen view with it. An image selected before its page was loaded (an `End` or a `Page Down` on the grid) is a position until that page arrives, and is tied to its image at the next refresh at the latest.

#### Selecting several images

The selection is a **set of images** (their ids). The first image you select, with a click or Space, is the **anchor**:

- **Ctrl+click** (or **Ctrl+Space** on the cell with the cursor) adds an image to the set, or removes it when it is in it; that image becomes the anchor. **Ctrl+arrows** (and Ctrl+Home, End, Page keys) move the cursor without changing the set, so that Ctrl+Space can build a selection from the keyboard.
- **Shift+click** (or **Shift+arrows**) selects every image between the anchor and the one you reach, in the current order, and replaces what was selected; the anchor stays, so the next Shift+click starts from it again. Without a selected image it is a plain click.
- **Ctrl+A** selects the whole library.
- A plain click, **Space**, an arrow key (while a selection exists), **Enter** and a double click go back to a selection of one image. Changing the sort order or the similarity level, or a library that becomes empty, clears the selection. **Escape** (or the button of the panel) clears all of it at once, after the full screen view if it is open.

The cells carry `aria-selected` (`true` for the selected ones, which are outlined, `false` for the others; the grid is `aria-multiselectable`); the cell with the keyboard cursor keeps its own ring. With two or more images selected the side panel is a **summary**: the number of images and their total size, and no preview (none is decoded). A polite live region of the grid announces the count when it changes. With one image everything works as described above.

The ranges and Ctrl+A do not need the records to be loaded: the front end asks the backend for the **ids and sizes** of a range of the current order (`library_ids`, at most 50 000 per call: a library of 120 000 images is selected in three calls; there is no other limit on the size of a selection). A range between two loaded images that are close to each other (up to 1000 images) is taken from the loaded records without asking. Since the set is made of ids it follows the images when the order changes (a scan inserting images, a re-ordered similarity list) and the selected cells move with them. An answer of the backend that cannot be trusted never becomes the selection: every block must have the number of images asked, no image may come twice, and the number of images of the library must not have changed during the read (a library that changes between two blocks shifts the second one); otherwise the read is repeated (three times at most) and, failing that, the selection is left exactly as it was. After a refresh that may have removed images (the end of a scan, a library that shrinks) and **with two images selected or more** (a single image is dropped by the lookup of its position), the front end reads the ids of the whole order once with the same checks, drops the ones the library no longer has and takes the new size of the others; when it cannot get a reliable answer it drops nothing and tries again at the next refresh of the library once it is quiet (the number of images unchanged). If the anchor itself vanished the other images stay selected, without an anchor: a Shift+click then acts as a plain click. When removing an image leaves one, that image becomes the selected one at once; while its position is looked up nothing is marked in the grid.

Two behaviours to know: Ctrl+click and Ctrl+Space act only on an image whose page is loaded **and up to date** (just after a refresh of the list the visible page may be outdated for a moment: the click does nothing), and the plain arrow keys always move from the **selected image** (the anchor), not from the cursor left by Ctrl+arrows; use Shift+arrows or Ctrl+arrows to move from the cursor.

#### Clusters in the grid and the side panel

The **Sort by** menu has a **Cluster** option (the clusters first, then the images that are in none; see Clusters). An image that is in a cluster has a small badge in the top left corner of its cell: the name of the cluster, or "Cluster 3" while it has none (the number is the id, never reused), with the title "In ...".

The side panel has a **Cluster** section under the details (single image) or under the summary (several images):

- **Create a cluster from this image / from these N images** groups the selection. The images stay selected; they move out of the cluster they were in. With a single image the section also shows its cluster. It is not offered when the selection already is exactly one cluster (a single image that is the only one of its cluster, the images of a cluster picked with Shift or Ctrl, a cluster just made or selected): the front end reads the cluster of the focused image once and compares it with the selection. With more than 100 000 images selected the button is disabled and says that a cluster holds at most 100 000 images. Creating does not scroll the grid: under the `cluster` sort the selected images jump to the top of the list, and the grid stays where it was until you act on the selection.
- An image in a cluster shows **In <name>** with **Select the cluster** (replaces the selection by every image of the cluster, which then is a plain selection of ids like any other: the later actions on the selection work on it), **Rename** (a field of at most 80 characters, empty means the automatic name, Enter or Save to confirm, Cancel or Escape to give up without closing the panel) and **Dissolve** (the images stay in the library; there is no confirmation, the images can be grouped again). When the selection is exactly one cluster (just made, or just selected), the summary shows the same section without "Select the cluster".
- One command runs at a time (the buttons wait); a failure leaves the selection and the clusters as they were and is shown in the section from its error code, never the text of the backend. After each command the loaded pages are read again (the badges and, under the `cluster` sort, the order change) and the position of the selected image is looked up like after a scan, so the selection stays on the same images. The buttons stay disabled until the record of the selected image has been read again, so a second click cannot act on the old state; a record that cannot be read again is read at the next refresh of the library (nothing is shown for it).
- **Keyboard and screen reader**: after Dissolve or Create (the button that was pressed goes away) the focus moves to the heading of the panel (the grid when the panel has none); renaming puts the focus in the field with its text selected, and Save, Cancel and Escape put it back on the Rename button. The hints of the field and of Dissolve are linked with `aria-describedby`, and a polite live region of the section says "Cluster created from N images.", "Cluster renamed." or "Cluster dissolved. The images stay in the library." (it is in the page before the message, so it is announced).

#### Removing images from the grid and the side panel

Both side panels (one image or several) end with a **Remove from the session** section under the cluster one, with a button "Remove this image from the session" / "Remove these N images from the session" and the hint "The files stay on disk. You can undo it right after." To remove a whole cluster, select it (**Select the cluster**) and remove the selection. The button is disabled while another command runs, and with more than 100 000 images selected (one removal takes at most that many) it says so.

- **Confirmation**: the button only opens a modal question (native `<dialog>`, `role="alertdialog"`, like the one of the session reset): it says how many images will disappear from the library, the clusters and the counts, that **the files stay on disk** (nothing is deleted or moved in the input and output folders) and that the removal can be undone right after. The focus starts on **Cancel**; **Escape** or Cancel closes the question only (the key is not seen by the screen, so the selection and the panel stay); **Remove from the session** does it. While it runs both buttons are disabled. The focus goes back to the button that opened the question.
- **After the removal** the images leave the selection, the grid, the count and the clusters. The selection follows the images: what was removed is no longer selected, so the panel closes (and the full screen view, which cannot stay on an image that is gone); an image that stays selected meanwhile (only possible through a late click while the backend worked) stays selected, at its new place. The focus goes to the grid (to the title when the library is empty), never to Undo: a held Enter would press it at once. The pages and the count are read again.
- **Undo**: a bar between the header and the grid (`role="status"`, always in the page so that it is announced) says "N images removed from the session." with **Undo** and **Dismiss**. Undo brings the last removal back, with its clusters; the restored images are not selected again. Only the last removal can be undone: removing again replaces the notice (the previous removal is final); changing the sort keeps it, as the ids do not change. After an undo the bar says "N images restored." (or "Nothing was restored: that removal can no longer be undone." when the backend answers `restored: 0`, which is not an error), and Dismiss closes it; the focus goes back to the grid. There is no list of removed images, and no way to undo once the bar is gone or the session was reset.
- **Failures**: a failed removal leaves the selection and the panel as they were, closes the question, gives the focus back to the button and shows "The images could not be removed" with the message of the error **code** (never the text of the backend) in the bar; a failed undo keeps the Undo button to try again. The failure goes away with the next action on the selection or Dismiss. When the images were already gone (`image_not_found`) the library is read again and the selection checked.
- **Known limits**: there is no keyboard shortcut for the removal or the undo (Ctrl+Z; the Delete key of the full screen view is about the Recycle Bin, not about this); a removal that empties the library shows the "no images" message of an empty library above the Undo bar.

#### Moving images to the Recycle Bin from the grid and the side panel

Both side panels (one image or several) end with a **Move to the Recycle Bin** section under the removal one, with a button "Move this image to the Recycle Bin" / "Move these N images to the Recycle Bin" and the hint "The files go to the Windows Recycle Bin, from where you can restore them." To move a whole cluster, select it (**Select the cluster**) and use the button on the selection. **This is the one action of skarzh that changes your files** (see [Moving images to the Recycle Bin](#moving-images-to-the-recycle-bin) for what the backend checks): test it on copies of your photos first.

- **Confirmation**: the button only opens a modal question (native `<dialog>`, `role="alertdialog"`): it says how many files will be moved to the Windows Recycle Bin, that the images then leave the library, the clusters and the counts, that **you can restore the files from the Recycle Bin in Windows Explorer** and that **skarzh cannot undo it** (there is no Undo for it in the application). The focus starts on **Cancel**; **Escape** or Cancel closes the question only (the selection and the panel stay); the red **Move to the Recycle Bin** button does it. While it runs the buttons are disabled; the buttons of the selection (clusters, removal, Undo) also wait, one command runs at a time. The focus goes back to the button that opened the question when nothing was moved.
- **After the move** the images whose file went to the Recycle Bin leave the selection, the grid, the count and the clusters, like a removal does: the panel closes (and the full screen view, which cannot stay on an image that is gone), the focus goes to the grid (to the title when the library is empty), and a bar under the header says "N images moved to the Recycle Bin." with **Dismiss**. There is no Undo in the application: restore the files from the Recycle Bin in Explorer, then scan again to have them back in the library.
- **Images that could not be moved** stay in the library, **untouched and still selected** (the panel shows them), and the bar lists the reasons with a count: another program has the file open, Windows refuses, the Recycle Bin is not available for that drive (the file is **not** deleted instead), the file is not in your input folders or is not a regular file, or the file is not where the library thinks it is (then the bar suggests scanning again). The reasons stay until you dismiss the bar or move other images; looking at the images that stayed does not clear them.
- **A call that fails as a whole** (for example a session reset began meanwhile, `delete_cancelled`) stops the run, leaves the selection as it is, shows the message of the error code and how many images were not handled; the files already moved are in the Recycle Bin and the library is read again.
- **Very large selections**: the backend takes at most 10 000 images per call (each file is a separate trip to the shell), so a bigger selection is **split into calls of at most 10 000, one after the other**: the hint under the button and the question say how many steps it takes, the question shows the progress ("10,000 of 25,000 images handled…") and offers **Stop after this step** (what was moved stays moved; the rest stays selected and is reported as left untouched). After each step the moved images leave the selection and the lists are read again, so an interrupted or failed run leaves a consistent state. A single call cannot be cancelled.
- **Known limits**: no keyboard shortcut (Delete) in the grid and the panels (the full screen view has one, which only asks) and no undo from the application; the Undo of an earlier removal stays available but restores fewer images when some of them went to the Recycle Bin since.

**Full screen view**: **Enter** on the cell with the focus, or a double click, opens a modal dialog (native `<dialog>`, `showModal()`) that covers the window on a dark background, in light and dark mode alike. It shows the file name, the position (`n / total`) and the preview fitted to the window (`object-fit: contain`: never cropped, scaled up or down to the window; the source is the 1600 px preview, so it is soft on a window much larger than that). While the preview loads, the thumbnail is shown blurred and "Loading the preview…" is announced politely; a failed preview shows a message chosen from the error code with **Try again**, and an image the scan could not process shows the message of its error with its thumbnail (when it has one), never the raw text.

- **Left** / **Right** (or the previous / next buttons on the sides of the image) go to the previous / next image in the order of the grid, with the current sort order; there is no wrap-around (at the first and the last image the button is dimmed and does nothing). An image in error is not skipped: it shows its error.
- The selection follows: the side panel behind shows the same image, the grid scrolls the image into view, and the keyboard cursor of the grid is on it when the view closes.
- The two neighbours are **preloaded**: once the preview of the current image is there, the backend is asked for the previews of the next and the previous image (never more than these two, never more than two requests at a time, failures ignored), so moving to them is quicker. Holding an arrow key decodes only the image it stops on (the same 120 ms pause as the panel), and nothing is preloaded until it does.
- **Escape** or the close button closes the view and gives the focus back to the grid; the side panel **stays open** (a second Escape closes it).
- **Delete** (or the trash button next to Close) asks whether to move the image shown to the Windows Recycle Bin. It only asks: nothing moves before you answer, and a held key never answers. The question is the one of the panel (the file goes to the Recycle Bin, you can restore it from Windows Explorer, skarzh cannot undo it); opened with the key, the focus starts on **Move to the Recycle Bin** so that **Enter** answers, **Escape** or Cancel closes only the question (the view, the selection and the panel stay). After the move the view shows the **next image** in the order (the previous one when it was the last) and says "1 image moved to the Recycle Bin."; when no image is left it closes and the keyboard goes back to the grid. If the file cannot be moved, the view stays on the same image and shows the reason, with **Dismiss**. There is no Delete shortcut in the grid or the side panels.

The native folder picker comes from `tauri-plugin-dialog`; the only permission granted to the window for it is `dialog:allow-open` (see `src-tauri/capabilities/default.json`).

### Languages

The interface is ready for several languages but only English is shipped. No user-facing text is written in a component: every string comes from a message catalogue through `t()` (plain message) or `tn()` (message with plural forms), from `#lib/i18n/index.ts`. Dates go through `formatDateTime()` (`Intl.DateTimeFormat`) and plurals through `Intl.PluralRules`. The raw `message` of a backend error is never displayed: `src/lib/errors.ts` maps each error `code` (all the codes listed above, a test checks it against this README) to a message key, and an unknown code falls back to a generic message. The codes that have a folder `context` also have a `.named` message with `{path}` / `{otherPath}` placeholders, used when the backend gave those keys (the plain message otherwise).

To add a language, for example French:

1. Create `src/lib/i18n/locales/fr.ts` exporting a `PartialCatalogue` (`import type { PartialCatalogue } from "../catalogue"`) with the same keys as `en.ts`. A key that does not exist in `en.ts` is a type error, and a message left out falls back to English. A message with plural forms is an object (`{ one: "...", other: "..." }`) using the categories of the language.
2. Register it in `src/lib/i18n/locales/index.ts` (`export const catalogues = { en, fr }`).
3. Switch to it with `setLocale("fr")` from `#lib/i18n/index.ts`. There is no language switcher and no detection of the system language yet.

When adding a message: add the key to `en.ts` first (it defines the `MessageKey` type), then use it. `{name}` placeholders are replaced by the parameters of the call; a placeholder without a parameter is left as written (the template tokens such as `{filename}` are plain text in the messages that mention them).

## Continuous integration and releases

GitHub Actions workflows (`.github/workflows/`):

- `ci.yml`: on every pull request and push to `main`, a single job on `windows-latest` that installs Node 24 and the stable Rust toolchain (with clippy and rustfmt) and runs `npm ci` then `npm run verify`.
- `licenses.yml` (`Licenses`): on every pull request and push to `main`, three independent jobs: `Cargo licences` (cargo-deny: licences, sources and bans of the Rust dependencies), `npm licences` (`npm run licenses:check`) and `Notices up to date` (`npm run notices:check`, on `windows-latest`). See [Licences](#licences).
- `pr-title.yml` and `commits.yml`: pull requests are squash-merged, so the PR title must follow [Conventional Commits](https://www.conventionalcommits.org) (`feat(scope): ...`, `fix: ...`, `chore: ...`), and so must every commit of the PR. Check a message locally with `echo "feat: add a thing" | npx commitlint`.
- `release-please.yml`: [release-please](https://github.com/googleapis/release-please) keeps a release pull request open on `main`, built from the Conventional Commits merged since the last release. It bumps the version in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` and `src-tauri/tauri.conf.json` and writes `CHANGELOG.md`. Merging that pull request creates the `vX.Y.Z` tag and the GitHub release; a second job (`installer`, on `windows-latest`) then checks out the tag, runs `npm run tauri build` and attaches the NSIS installer (`skarzh_<version>_x64-setup.exe`) to that release with `gh release upload --clobber`, using the built-in `GITHUB_TOKEN` (`contents: write` on that job only). It only runs when a release was created.

The release workflow needs a `RELEASE_PLEASE_TOKEN` repository secret (a fine-grained token on this repository with read and write access to Contents and Pull requests), so that the checks run on the release pull request.

## Project layout

- `src/`: Svelte front end. `routes/` holds the single page (the startup screens and the library screen), `lib/` the typed backend wrappers (`session.ts`, `library.ts`), the state classes (`session-flow.svelte.ts`, `wizard.svelte.ts`, `scan-state.svelte.ts`, `image-pages.svelte.ts`, `library-view.svelte.ts`), the grid layout maths (`virtual-grid.ts`), `errors.ts`, `library-messages.ts`, `i18n/` (catalogues and helpers) and `components/`; tests sit next to the code (`*.test.ts`), shared test helpers in `test/`.
- `src-tauri/`: Rust backend (`src/lib.rs` holds the session commands, `src/library_commands.rs` the scan and query commands and events, `src/session/` the session logic, `src/library/` the scan, EXIF, thumbnail, hash and index logic, `tauri.conf.json` the app configuration, `capabilities/` the permissions granted to the front end).
- `scripts/`: `check-npm-licenses.mjs` and `licenses/` (npm licence allow-list), `notices/` (generator of `THIRD_PARTY_NOTICES.md`).

## Licences

skarzh is released under the [MIT licence](LICENSE) and is distributed as a binary, so every third-party component it contains must carry a permissive licence. The notices required by those licences are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (generated, do not edit).

### How the licences are enforced

The `Licenses` workflow fails a pull request that introduces a dependency with a licence that is not on the allow-list (GPL, AGPL, LGPL, SSPL, proprietary, unlicensed and unknown licences are refused):

- **Rust**: [cargo-deny](https://github.com/EmbarkStudios/cargo-deny), configured in [`src-tauri/deny.toml`](src-tauri/deny.toml). It checks `licenses` (allow-list of permissive licences, plus MPL-2.0, a file-level copyleft licence accepted on purpose for a few crates), `sources` (crates.io only, no git dependency) and `bans` (duplicate versions only warn). Only the dependency graph of `x86_64-pc-windows-msvc` counts. Vulnerability scanning (`advisories`) is not part of it yet and will be a separate step.
- **npm**: `npm run licenses:check` ([`scripts/check-npm-licenses.mjs`](scripts/check-npm-licenses.mjs)) lists every installed package, production and dev (the front end is bundled by Vite, so a devDependency can end up in the shipped build), with [license-checker-rseidelsohn](https://github.com/RSeidelsohn/license-checker-rseidelsohn) and checks each SPDX expression against [`scripts/licenses/npm-allowlist.json`](scripts/licenses/npm-allowlist.json): `A OR B` passes when one side is allowed, `A AND B` only when both are. The few exceptions are listed in the same file with their reason.
- **Notices**: `npm run notices:check` regenerates the notices in memory and fails when they differ from the committed `THIRD_PARTY_NOTICES.md`.

Run the checks locally after changing a dependency (`cargo-deny` and `cargo-about` are Rust tools to install once, with the versions used by CI):

```sh
npm run licenses:check
cargo install cargo-deny --locked --version 0.22.2
cargo deny --manifest-path src-tauri/Cargo.toml --config src-tauri/deny.toml check licenses sources bans
cargo install cargo-about --locked --version 0.9.3
npm run notices        # regenerate THIRD_PARTY_NOTICES.md, then commit it
npm run notices:check  # what CI runs
```

### Third-party notices

`npm run notices` ([`scripts/notices/`](scripts/notices/)) writes `THIRD_PARTY_NOTICES.md` with the name, version, SPDX licence and licence text of what is shipped:

- the npm packages whose code is rendered in the production client bundle, found by running the real Vite build with a plugin that records the modules of the client chunks (svelte, SvelteKit and its `devalue`, `@tauri-apps/api`, the dialog plugin; ESLint, Vitest and the other tooling are not shipped);
- the Rust crates compiled for Windows, from [cargo-about](https://github.com/EmbarkStudios/cargo-about) (configuration [`src-tauri/about.toml`](src-tauri/about.toml), template [`src-tauri/about.hbs`](src-tauri/about.hbs)), without build-only and test-only dependencies. The sources must be in the cargo cache: the script runs `cargo fetch` first, then cargo-about offline.

The file is deterministic (sorted, no date, no path, LF endings). Commit it together with any dependency change that alters it.

### Adding an allowed licence

A new licence is a conscious decision, never a way to make a check pass. Check that it is compatible with distributing an MIT licensed binary, then:

1. Rust: add it to `allow` in `src-tauri/deny.toml` and to `accepted` in `src-tauri/about.toml` (keep both lists identical), with a comment explaining why. Prefer a dependency with a permissive licence.
2. npm: add it to `allow` in `scripts/licenses/npm-allowlist.json` with its `reason`. For one package only, prefer an entry in `exceptions` (exact licence string, major version) over widening the list.
3. Run `npm run notices` and commit the updated file.
