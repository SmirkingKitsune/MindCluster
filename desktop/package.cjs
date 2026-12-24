// Use the exact distribution installed by the lockfile. The renderer and its
// dependencies are already bundled, so the app never ships node_modules.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const electron = require("electron");
const dest = path.resolve(
  __dirname,
  "out",
  "MindCluster-linux-" + process.arch,
);
const resources = path.join(dest, "resources");
const app = path.join(resources, "app");
// Start clean. An installed sandbox helper is root-owned and cannot be overwritten.
fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(path.dirname(electron), dest, { recursive: true });
fs.mkdirSync(app, { recursive: true });
for (const file of [
  "index.html",
  "package.json",
  "preload.cjs",
  "main.cjs",
  "service.cjs",
  "tray.cjs",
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
execFileSync(
  "cmake",
  [
    "--install",
    process.env.MC_BUILD_DIR || path.resolve(__dirname, "../build"),
    "--prefix",
    resources,
  ],
  { stdio: "inherit" },
);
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
