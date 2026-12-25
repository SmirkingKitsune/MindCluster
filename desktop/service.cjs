// Start at boot: the daemon as a systemd user service. It starts when the
// computer boots, or when the user logs in if lingering is off, and keeps
// running when the window closes. The app writes one unit for each data folder
// and only changes or removes units it wrote. A unit of the same name that
// someone else wrote is started and restarted, never changed.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const MARK = "# Written by MindCluster Desktop.";
// systemd reads specifiers, quotes and escapes in a unit's paths. Accept only
// paths it reads literally, as install.sh does.
const LITERAL = /^\/[-A-Za-z0-9._+/ ]*$/;
// What the service copies from the app's environment when Start at boot is
// turned on, so that installs, downloads and workers find what they found when
// the app started the daemon.
const KEPT =
  /^(PATH|LD_LIBRARY_PATH|(HF|HUGGING_FACE|NCCL|GLOO|CUDA|UV|PIP)_\w+|(https?|no|all)_proxy)$/i;

const defaultHome = () => path.join(os.homedir(), ".local/share/mindcluster");
// The default data folder's service is mindclusterd.service. Another folder,
// such as a development one, gets a name of its own, so the two never clash.
function unitName(home) {
  home = path.resolve(home);
  if (home === defaultHome()) return "mindclusterd.service";
  const tag = crypto.createHash("sha256").update(home).digest("hex");
  return `mindclusterd-${tag.slice(0, 8)}.service`;
}
function unitPath(home) {
  const config =
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(config, "systemd/user", unitName(home));
}
const envPath = (home) => path.join(path.resolve(home), "service.env");
const logPath = (home) => path.join(path.resolve(home), "desktop-daemon.log");

function unitText(exe, home) {
  home = path.resolve(home);
  for (const file of [exe, home])
    if (!LITERAL.test(file))
      throw Error(
        `A systemd service can't name ${file} literally. Move it to a path of letters, digits, spaces and . _ + - characters.`,
      );
  const config = path.join(home, "desktop.json");
  const args = [exe, "--data", home];
  if (fs.existsSync(config)) args.push("--config", config);
  return [
    MARK,
    "# Turn off Start at boot in MindCluster's Settings to remove it.",
    "[Unit]",
    `Description=MindCluster daemon for ${home}`,
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=${args.map((arg) => `"${arg}"`).join(" ")}`,
    `EnvironmentFile=-${envPath(home)}`,
    // Workers run in scopes of their own, so stopping or restarting the
    // service leaves deployed models running.
    "Environment=MC_SYSTEMD_SCOPE=user",
    `StandardError=append:${logPath(home)}`,
    // A worker that couldn't get a scope stays in the service's group. Stop
    // only the daemon, as stopping a daemon the app started does.
    "KillMode=process",
    "Restart=on-failure",
    "RestartSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}
// The program a unit runs.
const programOf = (text) => text.match(/^ExecStart="([^"]*)"/m)?.[1];

function envText(env) {
  const lines = [
    "# The daemon's environment when it runs as a systemd service. Restart the",
    "# service after changing it. MindCluster Desktop copied these from its own",
    "# environment when Start at boot was turned on.",
  ];
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    // systemd would read quotes, escapes or $ in a value. Leave those out.
    if (KEPT.test(name) && value && !/["\\$`\n]/.test(value))
      lines.push(`${name}="${value}"`);
  }
  return lines.join("\n") + "\n";
}

function systemctl(...args) {
  return new Promise((resolve, reject) =>
    execFile(
      "systemctl",
      ["--user", ...args],
      { timeout: 150000 },
      (error, stdout, stderr) =>
        error ? reject(Error(stderr.trim() || error.message)) : resolve(stdout),
    ),
  );
}
async function properties(home) {
  const out = await systemctl(
    "show",
    unitName(home),
    "--property=LoadState,ActiveState,SubState,UnitFileState,FragmentPath",
  );
  const props = {};
  for (const line of out.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) props[line.slice(0, at)] = line.slice(at + 1);
  }
  return props;
}
// Whether this app wrote the unit, so it may change or remove it.
function ours(home) {
  try {
    return fs.readFileSync(unitPath(home), "utf8").startsWith(MARK);
  } catch {
    return false;
  }
}
// Whether `pid` is the daemon this data folder's user service runs.
function inService(cgroup, home, uid = process.getuid()) {
  const unit = "/" + unitName(home);
  return cgroup
    .split("\n")
    .map((line) => line.split(":").slice(2).join(":"))
    .some(
      (group) =>
        group.includes(`/user@${uid}.service/`) && group.endsWith(unit),
    );
}
function supervises(home, pid) {
  try {
    return inService(fs.readFileSync(`/proc/${pid}/cgroup`, "utf8"), home);
  } catch {
    return false;
  }
}
function linger() {
  return new Promise((resolve) =>
    execFile(
      "loginctl",
      ["show-user", String(process.getuid()), "--property=Linger", "--value"],
      { timeout: 5000 },
      (error, stdout) => resolve(!error && stdout.trim() === "yes"),
    ),
  );
}
// What Settings shows. `available` is false without a systemd user manager.
async function status(home) {
  const unit = unitName(home);
  let props;
  try {
    props = await properties(home);
  } catch {
    return { available: false, unit };
  }
  return {
    available: true,
    unit,
    path: props.FragmentPath || unitPath(home),
    env: envPath(home),
    installed: props.LoadState === "loaded",
    ours: ours(home),
    enabled: props.UnitFileState === "enabled",
    active: props.ActiveState,
    sub: props.SubState,
    linger: await linger(),
  };
}
// Writes the unit if it is missing, or if the app wrote it and it has changed,
// for example once desktop.json exists. With `replace` false, `exe` replaces
// the unit's program only if that program is gone, so an installed app and a
// development build that share a data folder don't take turns rewriting it.
async function write(exe, home, replace = true) {
  const file = unitPath(home);
  let old = null;
  try {
    old = fs.readFileSync(file, "utf8");
  } catch {}
  if (old !== null && !old.startsWith(MARK)) return false;
  const current = old && programOf(old);
  const program = !replace && current && fs.existsSync(current) ? current : exe;
  const text = unitText(program, home);
  if (text === old) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", text, { mode: 0o644 });
  fs.renameSync(file + ".tmp", file);
  await systemctl("daemon-reload");
  return true;
}
// Writes the unit and enables it. Starting it is the caller's job, once any
// daemon the app started has stopped.
async function enable(exe, home, env) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(envPath(home), envText(env), { mode: 0o600, flag: "wx" });
  } catch (error) {
    // Keep the file the user may have edited.
    if (error.code !== "EEXIST") throw error;
  }
  await write(exe, home, true);
  await systemctl("enable", unitName(home));
}
// Stops the service and removes the unit. Workers keep running in their scopes.
// service.env stays, with any changes the user made to it.
async function disable(home) {
  await systemctl("disable", "--now", unitName(home));
  if (ours(home)) fs.rmSync(unitPath(home));
  await systemctl("daemon-reload");
}
async function start(home) {
  // A service that failed too often refuses to start until this is reset.
  await systemctl("reset-failed", unitName(home)).catch(() => {});
  await systemctl("start", unitName(home));
}
const restart = (home) => systemctl("restart", unitName(home));
// Whether the daemon should be started through the service rather than by the app.
async function enabled(home) {
  try {
    return (await properties(home)).UnitFileState === "enabled";
  } catch {
    return false;
  }
}
// Whether the service has stopped, or is waiting to try again after a failure.
async function down(home) {
  const props = await properties(home);
  return (
    ["failed", "inactive"].includes(props.ActiveState) ||
    props.SubState === "auto-restart"
  );
}

module.exports = {
  unitName,
  unitPath,
  unitText,
  envText,
  programOf,
  inService,
  supervises,
  ours,
  status,
  write,
  enable,
  disable,
  start,
  restart,
  enabled,
  down,
};
