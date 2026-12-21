// The MindCluster icon in the desktop's top bar, its menu, and the login entry
// that starts the app there with its window closed.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const MARK = "# Written by MindCluster Desktop.";
// A desktop entry reads quotes, $, %, \ and other shell characters in Exec.
// Accept only paths it reads literally, as install.sh does, and @, which
// appears in a development build's path to Electron under pnpm.
const LITERAL = /^\/[-A-Za-z0-9._+/ @]*$/;

// Linux desktops show tray icons through the StatusNotifierItem protocol, which
// a watcher on the session bus hosts. Without one, as on GNOME without the
// AppIndicator extension, the icon never appears, so closing the window must
// quit the app rather than hide it.
function hosted() {
  const run = (file, args, yes) =>
    new Promise((resolve) =>
      execFile(file, args, { timeout: 5000 }, (error, stdout) =>
        resolve(
          error
            ? error.code === "ENOENT"
              ? null
              : false
            : stdout.trim() === yes,
        ),
      ),
    );
  const name = "org.kde.StatusNotifierWatcher";
  return run(
    "busctl",
    [
      "--user",
      "call",
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "NameHasOwner",
      "s",
      name,
    ],
    "b true",
  ).then(
    (found) =>
      found ??
      run(
        "gdbus",
        [
          "call",
          "--session",
          "--dest",
          "org.freedesktop.DBus",
          "--object-path",
          "/org/freedesktop/DBus",
          "--method",
          "org.freedesktop.DBus.NameHasOwner",
          name,
        ],
        "(true,)",
      ).then((again) => !!again),
  );
}

// Models on online peers, by state, from the daemon's status.
function summary(status) {
  const counts = { ready: 0, starting: 0, failed: 0 };
  for (const peer of Object.values(status?.peers ?? {})) {
    if (!peer.online) continue;
    for (const worker of Object.values(peer.workers ?? {}))
      if (Object.hasOwn(counts, worker.state)) counts[worker.state]++;
  }
  return counts;
}
// The menu's status line and the icon's mark.
function describe(up, counts) {
  if (!up) return { line: "Daemon not connected", mark: "down" };
  const parts = [
    counts.ready
      ? `${counts.ready} ${counts.ready === 1 ? "model" : "models"} ready`
      : "no models ready",
  ];
  if (counts.starting) parts.push(`${counts.starting} starting`);
  if (counts.failed) parts.push(`${counts.failed} failed`);
  return {
    line: "Daemon running · " + parts.join(", "),
    mark: counts.failed ? "failed" : "ok",
  };
}
// The tray menu. Clicking the icon opens it on most desktops, so opening the
// window comes first.
function template({ up, line }, act) {
  return [
    { label: line, enabled: false },
    { type: "separator" },
    { label: "Open MindCluster", click: act.open },
    ...(up ? [] : [{ label: "Start daemon", click: act.start }]),
    { type: "separator" },
    { label: "Quit MindCluster", click: act.quit },
  ];
}

// Marks the icon's pixels, premultiplied BGRA as Electron's toBitmap() gives
// them: faded to grey when the daemon isn't connected, and with a red dot,
// cut out from the icon, when a model has failed.
function paint(pixels, size, mark) {
  const out = Buffer.from(pixels);
  if (mark === "down")
    for (let i = 0; i < out.length; i += 4) {
      const gray = 0.114 * out[i] + 0.587 * out[i + 1] + 0.299 * out[i + 2];
      out[i] = out[i + 1] = out[i + 2] = Math.round(gray / 2);
      out[i + 3] = Math.round(out[i + 3] / 2);
    }
  if (mark === "failed") {
    const radius = size * 0.22;
    const gap = size * 0.07;
    const centre = size - radius;
    const red = [0x4d, 0x48, 0xe5, 0xff];
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x + 0.5 - centre, y + 0.5 - centre);
        const cut = Math.min(1, Math.max(0, radius + gap + 0.5 - d));
        const dot = Math.min(1, Math.max(0, radius + 0.5 - d));
        if (!cut) continue;
        const at = (y * size + x) * 4;
        for (let c = 0; c < 4; c++)
          out[at + c] = Math.round(
            red[c] * dot + out[at + c] * (1 - cut) * (1 - dot),
          );
      }
  }
  return out;
}

// The window's behaviour, kept in the app's own settings folder.
function readPrefs(file) {
  try {
    return { close: true, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    return { close: true };
  }
}
function writePrefs(file, prefs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(prefs));
}

const defaultHome = () => path.join(os.homedir(), ".local/share/mindcluster");
// The default data folder's entry is mindcluster.desktop. Another folder, such
// as a development one, gets a name of its own.
function loginPath(home) {
  home = path.resolve(home);
  const config =
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const tag =
    home === defaultHome()
      ? ""
      : "-" +
        crypto.createHash("sha256").update(home).digest("hex").slice(0, 8);
  return path.join(config, "autostart", `mindcluster${tag}.desktop`);
}
// `command` starts the app: its program, and for a development build the app's
// folder too.
function loginText(command, icon, home) {
  home = path.resolve(home);
  for (const file of [...command, icon, home])
    if (!LITERAL.test(file))
      throw Error(
        `A login entry can't name ${file} literally. Move it to a path of letters, digits, spaces and . _ + - characters.`,
      );
  const args = [
    ...(home === defaultHome() ? [] : ["env", `MINDCLUSTER_HOME=${home}`]),
    ...command,
    "--hidden",
  ];
  return [
    MARK,
    "# Turn off Show in the top bar when you log in, in MindCluster's Settings, to remove it.",
    "[Desktop Entry]",
    "Type=Application",
    "Name=MindCluster",
    "Comment=Show MindCluster in the top bar",
    `Exec=${args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ")}`,
    `Icon=${icon}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}
// The program a login entry starts.
function programOf(text) {
  const exec = text.match(/^Exec=(.*)$/m)?.[1] ?? "";
  for (const [, quoted, plain] of exec.matchAll(/"([^"]*)"|(\S+)/g)) {
    const arg = quoted ?? plain;
    if (arg.startsWith("/")) return arg;
  }
}
function login(home) {
  try {
    const text = fs.readFileSync(loginPath(home), "utf8");
    return { on: true, ours: text.startsWith(MARK), text };
  } catch {
    return { on: false, ours: false };
  }
}
function setLogin(home, on, command, icon) {
  const file = loginPath(home);
  const now = login(home);
  if (now.on && !now.ours)
    throw Error(`${file} was set up outside the app. Change it there.`);
  if (!on) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, loginText(command, icon, home), { mode: 0o644 });
}
// Points the app's login entry at `command` if the program it names is gone,
// for example after the app moved. An installed app and a development build
// that share a data folder don't take turns rewriting it.
function repairLogin(home, command, icon) {
  const now = login(home);
  const program = now.ours && programOf(now.text);
  if (program && !fs.existsSync(program)) setLogin(home, true, command, icon);
}

module.exports = {
  hosted,
  summary,
  describe,
  template,
  paint,
  readPrefs,
  writePrefs,
  loginPath,
  loginText,
  programOf,
  login,
  setLogin,
  repairLogin,
};
