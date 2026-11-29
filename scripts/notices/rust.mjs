// Rust part of THIRD_PARTY_NOTICES.md: the crates compiled into the Windows executable, with their
// licence texts, produced by cargo-about (configuration: src-tauri/about.toml, template:
// src-tauri/about.hbs).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

// Exact version expected: another version could word the licence groups differently and make the
// freshness check fail. Keep in sync with the install step of .github/workflows/licenses.yml.
export const CARGO_ABOUT_VERSION = "0.9.3";

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  });
}

/**
 * @param {string} root repository root
 * @returns {{ markdown: string, crates: number }} the licence groups (Markdown) and the number of
 *   distinct crate versions listed
 */
export function rustNotices(root) {
  let version;
  try {
    version = run("cargo", ["about", "--version"]).trim();
  } catch {
    throw new Error(
      `cargo-about is required: cargo install cargo-about --locked --version ${CARGO_ABOUT_VERSION}`,
    );
  }
  if (version !== `cargo-about ${CARGO_ABOUT_VERSION}`) {
    throw new Error(
      `${version} is installed but ${CARGO_ABOUT_VERSION} is expected: ` +
        `cargo install cargo-about --locked --version ${CARGO_ABOUT_VERSION}`,
    );
  }

  const manifest = join(root, "src-tauri", "Cargo.toml");
  // cargo-about runs offline (so that it never fetches licence texts from the network, which would not
  // be reproducible). Its `cargo metadata` resolves the WHOLE lockfile, every platform included, and
  // needs the sources of all those crates in the cargo cache even though the other platforms are filtered
  // out afterwards: so fetch without `--target` (a cold cache, as on CI, would fail otherwise).
  run("cargo", ["fetch", "--locked", "--manifest-path", manifest], {
    stdio: "inherit",
  });

  // `-o` rather than stdout: cargo-about refuses to write to a redirected stdout under PowerShell.
  const directory = mkdtempSync(join(tmpdir(), "skarzh-notices-"));
  try {
    const output = join(directory, "rust.md");
    run(
      "cargo",
      [
        "about",
        "generate",
        "--manifest-path",
        manifest,
        "--config",
        join(root, "src-tauri", "about.toml"),
        "--locked",
        "--offline",
        "--fail",
        "--output-file",
        output,
        join(root, "src-tauri", "about.hbs"),
      ],
      { stdio: "inherit", cwd: root, env: { ...process.env, NO_COLOR: "1" } },
    );
    const markdown = readFileSync(output, "utf8");
    const crates = new Set(markdown.match(/^- \S+ \d+\.\d+\.\d+\S* \(.*\)$/gm));
    return { markdown, crates: crates.size };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
