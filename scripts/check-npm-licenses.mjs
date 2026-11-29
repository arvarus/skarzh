// Fails when an installed npm package (production and dev) has a licence that is not accepted.
//
//   npm run licenses:check [-- <directory to check, default: the repository>]
//
// Packages are collected by license-checker-rseidelsohn, but the decision is made here with
// spdx-satisfies: the tool's own `--onlyAllow` matches substrings, so "MIT AND GPL-3.0-only" would pass
// an allow-list containing "MIT". The accepted licences and the (few) exceptions live, with their
// reasons, in scripts/licenses/npm-allowlist.json.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { init } from "license-checker-rseidelsohn";
import satisfies from "spdx-satisfies";

const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
const allowlist = JSON.parse(
  readFileSync(
    new URL("./licenses/npm-allowlist.json", import.meta.url),
    "utf8",
  ),
);
const allowed = allowlist.allow.map((entry) => entry.license);

/** The licence of a package as an SPDX expression ("MIT*" and "UNKNOWN" are not valid ones). */
function expressionOf(licenses) {
  if (Array.isArray(licenses))
    return licenses.map((l) => `(${l})`).join(" OR ");
  return String(licenses);
}

/** Why the licence is refused, or null when it is accepted. */
function refusal(expression) {
  if (expression.includes("*"))
    return "licence guessed from a file, not declared";
  try {
    return satisfies(expression, allowed) ? null : "licence not allowed";
  } catch {
    return "not a valid SPDX expression (UNLICENSED, UNKNOWN, custom text...)";
  }
}

function collect() {
  return new Promise((resolve, reject) => {
    init({ start: root, excludePrivatePackages: true }, (error, packages) =>
      error ? reject(error) : resolve(packages),
    );
  });
}

const packages = await collect();
const usedExceptions = new Set();
const violations = [];
const seenLicences = new Set();

for (const [id, info] of Object.entries(packages)) {
  const at = id.lastIndexOf("@");
  const name = id.slice(0, at);
  const version = id.slice(at + 1);
  const expression = expressionOf(info.licenses);
  seenLicences.add(expression);
  const reason = refusal(expression);
  if (reason === null) continue;
  const exception = allowlist.exceptions.find(
    (e) =>
      e.package === name &&
      e.license === expression &&
      version.split(".")[0] === e.major,
  );
  if (exception) usedExceptions.add(exception);
  else violations.push(`  ${id}: ${expression} (${reason})`);
}

// Keep the allow-list minimal: warn about entries nothing uses any more.
const tokens = new Set([...seenLicences].flatMap((l) => l.split(/[\s()]+/)));
for (const { license } of allowlist.allow) {
  if (!tokens.has(license))
    console.warn(`warning: allowed licence "${license}" is not used any more`);
}
for (const exception of allowlist.exceptions) {
  if (!usedExceptions.has(exception)) {
    console.warn(
      `warning: exception for ${exception.package}@${exception.major} is not used any more`,
    );
  }
}

if (violations.length > 0) {
  console.error(
    `${violations.length} package(s) with a licence that is not accepted:`,
  );
  console.error(violations.join("\n"));
  console.error(
    "Replace the dependency, or decide consciously to accept the licence in scripts/licenses/npm-allowlist.json.",
  );
  process.exit(1);
}
console.log(
  `npm licences ok: ${Object.keys(packages).length} packages checked, ${usedExceptions.size} exception(s).`,
);
