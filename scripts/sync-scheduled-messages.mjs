import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

const [mode, packageDir, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  (mode !== "--check" && mode !== "--sync") ||
  (mode === "--sync" && !packageDir)
) {
  throw new Error(
    "Use --sync <committed package directory> or --check [package directory].",
  );
}
const destination = new URL(
  "../src/bundled/scheduled-messages/",
  import.meta.url,
);
const provenanceFile = new URL("provenance.json", destination);
const files = ["manifest.json", "plugin.js"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function source(dir) {
  const git = (...args) => execFileSync("git", ["-C", dir, ...args]);
  const root = git("rev-parse", "--show-toplevel").toString().trim();
  const commit = git("rev-parse", "HEAD").toString().trim();
  const path = relative(root, resolve(dir));
  const bytes = await Promise.all(
    files.map(async (name) => {
      const working = await readFile(resolve(dir, name));
      const committed = git("show", `${commit}:${path}/${name}`);
      if (!working.equals(committed))
        throw new Error(`${name} differs from the committed package build.`);
      return working;
    }),
  );
  return { bytes, commit };
}

const supplied = packageDir ? await source(packageDir) : undefined;
if (mode === "--sync") {
  const { bytes, commit } = supplied;
  await Promise.all(
    files.map((name, i) => writeFile(new URL(name, destination), bytes[i])),
  );
  await writeFile(
    provenanceFile,
    `${JSON.stringify({ commit, manifestSha256: sha256(bytes[0]), pluginSha256: sha256(bytes[1]) }, null, 2)}\n`,
  );
}

const provenance = JSON.parse(await readFile(provenanceFile, "utf8"));
const bundled = await Promise.all(
  files.map((name) => readFile(new URL(name, destination))),
);
if (
  !/^[a-f0-9]{40}$/.test(provenance.commit) ||
  sha256(bundled[0]) !== provenance.manifestSha256 ||
  sha256(bundled[1]) !== provenance.pluginSha256 ||
  (supplied &&
    (supplied.commit !== provenance.commit ||
      !bundled.every((bytes, i) => bytes.equals(supplied.bytes[i]))))
) {
  throw new Error(
    "The Scheduled messages artifacts do not match their package provenance.",
  );
}
console.log(`Verified Scheduled messages bundle from ${provenance.commit}`);
