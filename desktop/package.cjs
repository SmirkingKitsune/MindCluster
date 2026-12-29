// Use the exact distribution installed by the lockfile. The renderer and its
// dependencies are already bundled, so the app never ships node_modules.
// MC_ARCH=x64 or arm64 packages for another processor than this machine's.
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const electron = require("electron");
const arch = process.env.MC_ARCH || process.arch;
// The processor's number in the header of a Linux program.
const machine = { x64: 62, arm64: 183 }[arch];
if (!machine) throw new Error("MC_ARCH must be x64 or arm64, not " + arch);
const build =
  process.env.MC_BUILD_DIR ||
  path.resolve(
    __dirname,
    arch === process.arch ? "../build" : "../build/" + arch,
  );
const dest = path.resolve(__dirname, "out", "MindCluster-linux-" + arch);
const resources = path.join(dest, "resources");
const app = path.join(resources, "app");
function check(file) {
  if (fs.readFileSync(file).readUInt16LE(18) !== machine)
    throw new Error(file + " wasn't built for " + arch);
}
// The folder with Electron for the chosen processor. The installed copy is for this
// machine's, so another one is downloaded once, from the same release, and must have
// the checksum the electron package lists for it.
async function runtime() {
  if (arch === process.arch) return path.dirname(electron);
  const from = createRequire(require.resolve("electron/package.json"));
  const { version } = from("./package.json");
  const cache = path.resolve(__dirname, "../build/electron");
  const folder = path.join(cache, version + "-" + arch);
  const zip = await from("@electron/get").downloadArtifact({
    version,
    artifactName: "electron",
    platform: "linux",
    arch,
    checksums: from("./checksums.json"),
    cacheRoot: cache,
  });
  fs.rmSync(folder, { recursive: true, force: true });
  await from("@electron-internal/extract-zip").extract(zip, { dir: folder });
  return folder;
}
async function main() {
  check(path.join(build, "mindclusterd"));
  const source = await runtime();
  check(path.join(source, "electron"));
  // Start clean. An installed sandbox helper is root-owned and cannot be overwritten.
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(source, dest, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  for (const file of [
    "index.html",
    "package.json",
    "preload.cjs",
    "main.cjs",
    "service.cjs",
    "tray.cjs",
    "engine.cjs",
    "update.cjs",
    "dist/app.js",
    "dist/app.css",
    "assets/branding/MindCluster-256.png",
    "assets/branding/MindCluster-32.png",
  ])
    fs.cpSync(path.join(__dirname, file), path.join(app, file), {
      recursive: true,
    });
  fs.renameSync(path.join(dest, "electron"), path.join(dest, "MindCluster"));
  // Run as root after extracting. It checks the installation, the sandbox
  // helper below and, where AppArmor controls user namespaces, installs a
  // profile that lets the app use them.
  const install = path.join(dest, "install.sh");
  fs.copyFileSync(path.join(__dirname, "install.sh"), install);
  fs.chmodSync(install, 0o755);
  execFileSync("cmake", ["--install", build, "--prefix", resources], {
    stdio: "inherit",
  });
  // Chromium's sandbox helper must be setuid root where unprivileged user
  // namespaces are restricted, as on Ubuntu 24.04. Record that ownership in the
  // archive so extracting it as root produces a working installation.
  const sandbox = path.join(dest, "chrome-sandbox");
  fs.chmodSync(sandbox, 0o4755);
  execFileSync("tar", [
    "--owner=root:0",
    "--group=root:0",
    "-czf",
    dest + ".tar.gz",
    "-C",
    path.dirname(dest),
    path.basename(dest),
  ]);
  fs.chmodSync(sandbox, 0o755);
  console.log(dest + ".tar.gz");
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
