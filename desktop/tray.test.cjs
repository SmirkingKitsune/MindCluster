// The top-bar icon's menu, marks and login entry, with no desktop. Run: node tray.test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mc-tray-"));
process.env.XDG_CONFIG_HOME = path.join(scratch, "config");
const tray = require("./tray.cjs");

// Models count only on online peers. Distributed members and stopped models don't.
const status = {
  peers: {
    here: {
      online: true,
      workers: {
        a: { state: "ready" },
        b: { state: "ready" },
        c: { state: "starting" },
        d: { state: "failed" },
        e: { state: "member" },
        f: { state: "stopped" },
      },
    },
    away: { online: false, workers: { g: { state: "failed" } } },
    empty: { online: true },
  },
};
assert.deepEqual(tray.summary(status), { ready: 2, starting: 1, failed: 1 });
assert.deepEqual(tray.summary(null), { ready: 0, starting: 0, failed: 0 });

assert.deepEqual(tray.describe(false, tray.summary(null)), {
  line: "Daemon not connected",
  mark: "down",
});
assert.deepEqual(tray.describe(true, tray.summary(status)), {
  line: "Daemon running · 2 models ready, 1 starting, 1 failed",
  mark: "failed",
});
assert.deepEqual(tray.describe(true, { ready: 1, starting: 0, failed: 0 }), {
  line: "Daemon running · 1 model ready",
  mark: "ok",
});
assert.equal(
  tray.describe(true, { ready: 0, starting: 0, failed: 0 }).line,
  "Daemon running · no models ready",
);

// The menu opens the window first. It offers to start the daemon only when it's down.
const act = { open() {}, start() {}, quit() {} };
const labels = (up) =>
  tray.template({ up, line: "status" }, act).map((item) => item.label ?? "—");
assert.deepEqual(labels(true), [
  "status",
  "—",
  "Open MindCluster",
  "—",
  "Quit MindCluster",
]);
assert.deepEqual(labels(false), [
  "status",
  "—",
  "Open MindCluster",
  "Start daemon",
  "—",
  "Quit MindCluster",
]);
const menu = tray.template({ up: false, line: "status" }, act);
assert.equal(menu[0].enabled, false);
assert.equal(menu[2].click, act.open);
assert.equal(menu[3].click, act.start);
assert.equal(menu[5].click, act.quit);

// Marks, on a 32 px icon that is opaque orange, premultiplied BGRA.
const size = 32;
const icon = Buffer.alloc(size * size * 4);
for (let i = 0; i < icon.length; i += 4) icon.set([0x30, 0xa0, 0xf0, 0xff], i);
const pixel = (buffer, x, y) => [
  ...buffer.subarray((y * size + x) * 4, (y * size + x) * 4 + 4),
];
assert.deepEqual(tray.paint(icon, size, "ok"), icon);
// Down: grey and half transparent, still premultiplied.
const faded = pixel(tray.paint(icon, size, "down"), 5, 5);
assert.equal(faded[3], 128);
assert.ok(faded[0] === faded[1] && faded[1] === faded[2] && faded[0] <= 128);
// Failed: a red dot in the bottom right corner, cut out from the icon, and the
// rest untouched.
const failed = tray.paint(icon, size, "failed");
assert.deepEqual(pixel(failed, 25, 25), [0x4d, 0x48, 0xe5, 0xff]);
assert.deepEqual(pixel(failed, 2, 2), pixel(icon, 2, 2));
assert.deepEqual(pixel(failed, 16, 16), pixel(icon, 16, 16));
// The dot's centre is at 24.96 with radius 7.04. (16, 25) is 8.48 from it, in
// the cut-out ring between the dot and the icon.
assert.equal(pixel(failed, 16, 25)[3], 0);
assert.equal(icon[3], 0xff, "paint changed its input");

// Window preferences default to closing into the top bar.
const prefs = path.join(scratch, "app/top-bar.json");
assert.deepEqual(tray.readPrefs(prefs), { close: true });
tray.writePrefs(prefs, { close: false, hinted: true });
assert.deepEqual(tray.readPrefs(prefs), { close: false, hinted: true });

// The login entry starts the app with its window closed.
const standard = path.join(os.homedir(), ".local/share/mindcluster");
const app = ["/opt/MindCluster-linux-arm64/MindCluster"];
const brand = "/opt/MindCluster-linux-arm64/resources/app/assets/x.png";
assert.equal(
  tray.loginPath(standard),
  path.join(scratch, "config/autostart/mindcluster.desktop"),
);
let text = tray.loginText(app, brand, standard);
assert.ok(text.startsWith("# Written by MindCluster Desktop.\n"));
assert.ok(text.includes(`\nExec=${app[0]} --hidden\n`), text);
assert.ok(text.includes(`\nIcon=${brand}\n`));
assert.ok(text.includes("\n[Desktop Entry]\nType=Application\n"));
assert.equal(tray.programOf(text), app[0]);
// Another data folder: its own entry, which names the folder. A development
// build starts Electron with the app's folder. Paths with spaces are quoted.
const dev = path.join(scratch, "dev data");
const electron = [
  "/home/u/My Code/node_modules/.pnpm/electron@44.10.2/node_modules/electron/dist/electron",
  "/home/u/My Code/desktop",
];
assert.match(
  tray.loginPath(dev),
  /\/autostart\/mindcluster-[0-9a-f]{8}\.desktop$/,
);
text = tray.loginText(electron, brand, dev);
assert.ok(
  text.includes(
    `\nExec=env "MINDCLUSTER_HOME=${dev}" "${electron[0]}" "${electron[1]}" --hidden\n`,
  ),
  text,
);
assert.equal(tray.programOf(text), electron[0]);
for (const bad of [
  ["/opt/100%/MindCluster"],
  ['/opt/"a"/MindCluster'],
  ["MindCluster"],
])
  assert.throws(() => tray.loginText(bad, brand, standard), /literally/);

// Turning it on and off, and repairing an entry whose program moved.
const real = fs.realpathSync(process.execPath);
assert.deepEqual(tray.login(dev), { on: false, ours: false });
tray.setLogin(dev, true, ["/gone/MindCluster"], brand);
assert.equal(tray.login(dev).on, true);
assert.equal(tray.login(dev).ours, true);
tray.repairLogin(dev, [real], brand);
assert.equal(tray.programOf(tray.login(dev).text), real);
// A program that exists stays, even if another build asks.
tray.repairLogin(dev, ["/other/MindCluster"], brand);
assert.equal(tray.programOf(tray.login(dev).text), real);
tray.setLogin(dev, false);
assert.equal(fs.existsSync(tray.loginPath(dev)), false);
// An entry someone else wrote is left alone.
fs.writeFileSync(tray.loginPath(dev), "[Desktop Entry]\nExec=/x\n");
assert.deepEqual(
  { on: tray.login(dev).on, ours: tray.login(dev).ours },
  { on: true, ours: false },
);
assert.throws(() => tray.setLogin(dev, false), /outside the app/);
assert.ok(fs.existsSync(tray.loginPath(dev)));

fs.rmSync(scratch, { recursive: true });
console.log("tray ok");
