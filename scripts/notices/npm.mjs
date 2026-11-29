// npm part of THIRD_PARTY_NOTICES.md: the packages whose code ends up in the front end bundle.
//
// Which packages are shipped is not guessed from package.json (svelte and SvelteKit are
// devDependencies, yet their runtime is in the bundle, while ESLint, Vitest... are not): the real
// production build runs with the project's Vite configuration plus a plugin
// (collect.vite.config.js) that records every node_modules file rendered into the client chunks.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { createBuilder } from "vite";

const here = dirname(fileURLToPath(import.meta.url));

// Code vendored inside a shipped package (not a package of its own in node_modules): the licence text
// is the header comment of the vendored file.
const VENDORED = [
  {
    inside: "@tauri-apps/api",
    folder: "external/tslib/",
    name: "tslib",
    license: "0BSD",
    repository: "https://github.com/microsoft/tslib",
    file: "external/tslib/tslib.es6.js",
  },
];

/** Normalises the line endings and trims trailing whitespace of a licence text. */
export function cleanText(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/** A code fence longer than any run of backticks in the text. */
function fenced(text) {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

async function shippedModuleIds(root) {
  delete globalThis.__skarzhShippedModules;
  process.chdir(root); // SvelteKit resolves its files from the working directory
  // The SvelteKit adapter prints its progress with console.log, whatever the Vite log level.
  const { log } = console;
  console.log = () => {};
  try {
    // SvelteKit 3 builds the client and the server as Vite environments: build them all, as `vite build` does.
    const builder = await createBuilder({
      root,
      configFile: join(here, "collect.vite.config.js"),
      logLevel: "silent",
    });
    await builder.buildApp();
  } finally {
    console.log = log;
  }
  const ids = globalThis.__skarzhShippedModules;
  if (!ids || ids.size === 0)
    throw new Error("the build did not report any module");
  return [...ids].map((id) =>
    id.split("?")[0].replaceAll(String.fromCharCode(92), "/"),
  );
}

/** `{ name, directory }` of the package a node_modules file belongs to, or null for project files. */
function packageOf(id) {
  const marker = "/node_modules/";
  const at = id.lastIndexOf(marker);
  if (at === -1) return null;
  const parts = id.slice(at + marker.length).split("/");
  const name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  return { name, directory: id.slice(0, at + marker.length) + name };
}

function repositoryOf(manifest) {
  const repository =
    typeof manifest.repository === "string"
      ? manifest.repository
      : manifest.repository?.url;
  return repository?.replace(/^git\+/, "").replace(/\.git$/, "");
}

/** The licence files of a package: LICENSE*, LICENCE*, COPYING*, NOTICE* (not the SPDX metadata). */
function licenseFiles(directory) {
  return readdirSync(directory)
    .filter(
      (file) =>
        /^(licen[cs]e|copying|notice)([-_.].*)?$/i.test(file) &&
        !/\.spdx$/i.test(file),
    )
    .filter((file) => statSync(join(directory, file)).isFile())
    .sort();
}

/** Licence text of the packages that ship none in their npm tarball (see clarifications/). */
function clarifiedText(name) {
  const file = join(
    here,
    "clarifications",
    `${name.replace(/^@/, "").replace("/", "-")}.LICENSE-MIT.txt`,
  );
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/**
 * Builds the front end and describes the packages bundled in it.
 * @param {string} root repository root
 * @returns {Promise<{ markdown: string, packages: number }>}
 */
export async function npmNotices(root) {
  const ids = await shippedModuleIds(root);
  const found = new Map(); // name -> directory
  const vendored = new Map();
  for (const id of ids) {
    const owner = packageOf(id);
    if (!owner) continue;
    found.set(owner.name, owner.directory);
    for (const item of VENDORED) {
      if (
        owner.name === item.inside &&
        id.includes(`/${item.inside}/${item.folder}`)
      )
        vendored.set(item.name, item);
    }
  }

  /** @type {{ name: string, version: string, license: string, repository?: string, note?: string, texts: { file: string, text: string }[] }[]} */
  const components = [];
  for (const [name, directory] of found) {
    const manifest = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8"),
    );
    const texts = licenseFiles(directory).map((file) => ({
      file,
      text: cleanText(readFileSync(join(directory, file), "utf8")),
    }));
    let note;
    if (texts.length === 0) {
      const text = clarifiedText(name);
      if (!text)
        throw new Error(
          `${name} ships no licence text: add one to scripts/notices/clarifications/`,
        );
      texts.push({
        file: "LICENSE-MIT (upstream repository)",
        text: cleanText(text),
      });
      note =
        "The npm package only contains LICENSE.spdx; the MIT text is the one of the upstream repository.";
    }
    components.push({
      name,
      version: manifest.version,
      license: manifest.license,
      repository: repositoryOf(manifest),
      note,
      texts,
    });
    for (const item of vendored.values()) {
      if (item.inside !== name) continue;
      const source = readFileSync(join(directory, item.file), "utf8");
      const header = source
        .replace(/\r\n?/g, "\n")
        .match(/^\/\*+\n([\s\S]*?)\n\*+ ?\*\//);
      if (!header) throw new Error(`no licence header in ${item.file}`);
      components.push({
        name: item.name,
        version: `(bundled in ${name} ${manifest.version})`,
        license: item.license,
        repository: item.repository,
        texts: [{ file: item.file, text: cleanText(header[1]) }],
      });
    }
  }
  components.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const rows = components.map(
    (c) => `| ${c.name} | ${c.version} | ${c.license} |`,
  );
  const sections = components.map((c) => {
    const lines = [`### ${c.name} ${c.version}`, "", `- Licence: ${c.license}`];
    if (c.repository) lines.push(`- Repository: ${c.repository}`);
    if (c.note) lines.push("", c.note);
    for (const { file, text } of c.texts)
      lines.push("", `\`${file}\`:`, "", fenced(text));
    return lines.join("\n");
  });
  const markdown = [
    "| Package | Version | Licence |",
    "| --- | --- | --- |",
    ...rows,
    "",
    sections.join("\n\n"),
  ].join("\n");
  return { markdown, packages: components.length };
}
