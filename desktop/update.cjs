// Settings → Updates. The app asks GitHub for a newer build only when the person
// checks, through scripts/update.py. It downloads the build as this account,
// then installs it as root through pkexec, which shows the desktop's own
// password dialog. Only that last step runs as root. It makes no network
// requests, and checks the release's signature and the build again itself.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// What pkexec exits with when it runs nothing.
const DISMISSED = 126; // the person closed the password dialog
const REFUSED = 127; // not authorized, or no dialog could be shown
const BUSY = new Set(["checking", "downloading", "authorizing", "installing"]);

// Runs update.py and hands each line it writes to `line`. Resolves with its
// result, or rejects with the reason it gave. `status` on the error is the exit
// status, and `reported` whether update.py itself said what went wrong.
function run(spawner, command, args, line = () => {}) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawner(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let buffer = "",
      stderr = "",
      result,
      failure;
    const read = (text) => {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message?.result !== undefined) result = message.result;
      else if (message?.error) failure = String(message.error);
      else if (message) line(message);
    };
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach(read);
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    proc.on("error", reject);
    proc.on("close", (status) => {
      read(buffer);
      if (status === 0 && result !== undefined) return resolve(result);
      const error = Error(
        failure ||
          stderr.trim().split("\n").at(-1) ||
          `${path.basename(command)} exited with status ${status}`,
      );
      error.status = status;
      error.reported = !!failure;
      reject(error);
    });
  });
}

// `script` is update.py. `installed` reads the version on disk, which differs
// from `running`, this app's, once an update is installed. `folder` is the
// installation, and `packaged` false for a development build, which only checks.
function updater({
  script,
  installed,
  running,
  packaged,
  folder,
  spawner = spawn,
  python = "python3",
  pkexec = "pkexec",
  // The interpreter root runs update.py with, which only root can change.
  rootPython = "/usr/bin/python3",
}) {
  let state = { phase: "idle" };
  const status = () => ({
    ...state,
    installed: installed(),
    running,
    packaged,
    folder,
    platform: `linux-${process.arch}`,
    // What to run in a terminal where the app can't ask for root.
    command: `sudo ${path.join(folder, "resources/bin/mindcluster")} update --yes`,
  });
  async function check() {
    if (BUSY.has(state.phase)) return status();
    const { found } = state;
    state = { phase: "checking", found };
    try {
      const next = await run(spawner, python, [script, "--check", "--json"]);
      state = { phase: "idle", found: next, checked: Date.now() };
    } catch (error) {
      state = { phase: "idle", error: error.message };
    }
    return status();
  }
  async function download(latest) {
    const args = [script, "download", "--tag", latest.tag, "--json"];
    return run(spawner, python, args, (message) => {
      if (Number.isFinite(message.downloaded))
        state = {
          ...state,
          downloaded: message.downloaded,
          total: message.total || state.total,
        };
    });
  }
  // Downloads and installs the build the last check found. Resolves at once:
  // the window follows along through status().
  function install() {
    const { found } = state;
    const latest = found?.newer ? found.latest : null;
    if (BUSY.has(state.phase)) return status();
    if (!packaged)
      throw Error(
        "This is a development build. Update the checkout and build it again.",
      );
    if (!latest) throw Error("Check for updates first.");
    state = {
      phase: "downloading",
      found,
      downloaded: 0,
      total: latest.size || 0,
    };
    (async () => {
      try {
        const got = await download(latest);
        const args = [script, "apply", "--tag", latest.tag];
        args.push("--archive", got.archive, "--json");
        state = {
          ...state,
          phase: found.needs_root ? "authorizing" : "installing",
        };
        const step = (message) => {
          if (message.step)
            state = { ...state, phase: "installing", step: message.step };
        };
        if (found.needs_root)
          await run(spawner, pkexec, [rootPython, ...args], step);
        else await run(spawner, python, args, step);
        fs.rmSync(path.dirname(got.archive), { recursive: true, force: true });
        state = { phase: "installed", version: latest.version };
      } catch (error) {
        if (error.status === DISMISSED && !error.reported)
          state = {
            phase: "idle",
            found,
            error:
              "The update wasn’t installed, because the password dialog was closed.",
          };
        else if (
          state.phase === "authorizing" &&
          (error.code === "ENOENT" ||
            (error.status === REFUSED && !error.reported))
        )
          state = { phase: "manual", found };
        else state = { phase: "idle", found, error: error.message };
      }
    })();
    return status();
  }
  return { status, check, install };
}

module.exports = { run, updater, BUSY };
