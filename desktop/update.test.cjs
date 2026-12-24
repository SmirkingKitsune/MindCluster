// Settings → Updates in the main process, with update.py and pkexec played by
// stand-ins. Run: node update.test.cjs
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { run, updater } = require("./update.cjs");

// A child process that writes `lines`, split mid-line, and exits with `status`.
function child(lines, status = 0, stderr = "") {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  setImmediate(() => {
    const text = lines.map((line) => JSON.stringify(line) + "\n").join("");
    const half = Math.floor(text.length / 2);
    proc.stdout.write(text.slice(0, half));
    proc.stdout.end(text.slice(half));
    proc.stderr.end(stderr);
    setImmediate(() => proc.emit("close", status));
  });
  return proc;
}
// Plays each command's part in turn, recording what was run.
function stage(...parts) {
  const ran = [];
  const spawner = (command, args) => {
    ran.push([command, ...args]);
    const part = parts.shift();
    if (part instanceof Error) throw part;
    return child(...part);
  };
  return { ran, spawner };
}
const until = async (test) => {
  for (let i = 0; i < 200 && !test(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(test());
};

async function main() {
  // Lines split across chunks still parse, and the result resolves.
  const seen = [];
  const { spawner } = stage([[{ step: "one" }, { result: { ok: 1 } }]]);
  assert.deepEqual(await run(spawner, "python3", [], (m) => seen.push(m)), {
    ok: 1,
  });
  assert.deepEqual(seen, [{ step: "one" }]);
  // update.py's own error, or else stderr, explains a failure.
  let failing = stage([[{ error: "No build" }], 1]);
  await assert.rejects(run(failing.spawner, "python3", []), (error) => {
    assert.equal(error.message, "No build");
    assert.equal(error.status, 1);
    assert.equal(error.reported, true);
    return true;
  });
  failing = stage([[], 127, "Error executing command as another user\n"]);
  await assert.rejects(run(failing.spawner, "pkexec", []), (error) => {
    assert.equal(error.message, "Error executing command as another user");
    assert.equal(error.reported, false);
    return true;
  });

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mc-update-"));
  const download = path.join(scratch, "v1.2.0");
  fs.mkdirSync(download);
  const archive = path.join(download, "MindCluster-linux-arm64.tar.gz");
  fs.writeFileSync(archive, "");
  const latest = { version: "1.2.0", tag: "v1.2.0", size: 100 };
  const found = { newer: true, needs_root: true, latest };
  let onDisk = "1.0.0";
  const make = (spawner, packaged = true) =>
    updater({
      script: "/opt/MC/resources/share/mindcluster/scripts/update.py",
      installed: () => onDisk,
      running: "1.0.0",
      packaged,
      folder: "/opt/MC",
      spawner,
    });

  // A check asks update.py and keeps what it found.
  let play = stage([[{ result: found }]]);
  let u = make(play.spawner);
  assert.equal(u.status().phase, "idle");
  assert.equal(
    u.status().command,
    "sudo /opt/MC/resources/bin/mindcluster update --yes",
  );
  let now = await u.check();
  assert.deepEqual(play.ran, [
    [
      "python3",
      "/opt/MC/resources/share/mindcluster/scripts/update.py",
      "--check",
      "--json",
    ],
  ]);
  assert.equal(now.phase, "idle");
  assert.deepEqual(now.found, found);
  assert.equal(now.installed, "1.0.0");
  assert.equal(now.running, "1.0.0");

  // Install downloads as this account, then applies through pkexec with root's
  // own interpreter, and removes the download.
  const sha = "a".repeat(64);
  play = stage(
    [[{ check: "first" }, { result: found }]],
    [
      [
        { downloaded: 40, total: 100 },
        { downloaded: 100, total: 100 },
        { result: { archive, sha256: sha } },
      ],
    ],
    [
      [
        { step: "Unpacking MindCluster 1.2.0" },
        { result: { installed: "1.2.0" } },
      ],
    ],
  );
  u = make(play.spawner);
  await u.check();
  now = u.install();
  assert.equal(now.phase, "downloading");
  await until(() => u.status().phase === "installed");
  onDisk = "1.2.0";
  now = u.status();
  assert.equal(now.version, "1.2.0");
  assert.equal(now.installed, "1.2.0");
  assert.equal(now.running, "1.0.0");
  assert.deepEqual(play.ran.slice(1), [
    [
      "python3",
      "/opt/MC/resources/share/mindcluster/scripts/update.py",
      "download",
      "--tag",
      "v1.2.0",
      "--json",
    ],
    [
      "pkexec",
      "/usr/bin/python3",
      "/opt/MC/resources/share/mindcluster/scripts/update.py",
      "apply",
      "--tag",
      "v1.2.0",
      "--archive",
      archive,
      "--json",
    ],
  ]);
  assert.equal(fs.existsSync(download), false);
  onDisk = "1.0.0";

  // Closing the password dialog leaves things as they were, and says so.
  const downloaded = [[{ result: { archive, sha256: sha } }]];
  play = stage([[{ result: found }]], downloaded, [[], 126]);
  u = make(play.spawner);
  await u.check();
  u.install();
  await until(() => u.status().phase === "idle");
  assert.match(u.status().error, /password dialog was closed/);
  assert.deepEqual(u.status().found, found);
  // With no dialog to show, or no pkexec, Settings shows the command instead.
  for (const refusal of [
    [[], 127],
    Object.assign(Error("spawn"), { code: "ENOENT" }),
  ]) {
    play = stage([[{ result: found }]], downloaded, refusal);
    u = make(play.spawner);
    await u.check();
    u.install();
    await until(() => u.status().phase === "manual");
  }
  // A failure update.py reports while installing is shown as it is.
  play = stage([[{ result: found }]], downloaded, [
    [{ step: "Running install.sh" }, { error: "install.sh failed" }],
    1,
  ]);
  u = make(play.spawner);
  await u.check();
  u.install();
  await until(() => u.status().phase === "idle");
  assert.equal(u.status().error, "install.sh failed");
  // An installation this account owns installs without pkexec.
  play = stage([[{ result: { ...found, needs_root: false } }]], downloaded, [
    [{ result: { installed: "1.2.0" } }],
  ]);
  u = make(play.spawner);
  await u.check();
  u.install();
  await until(() => u.status().phase === "installed");
  assert.equal(play.ran[2][0], "python3");
  // A development build only checks, and nothing installs before a check.
  play = stage([[{ result: found }]]);
  u = make(play.spawner, false);
  await u.check();
  assert.throws(() => u.install(), /development build/);
  assert.throws(() => make(stage().spawner).install(), /Check for updates/);
  fs.rmSync(scratch, { recursive: true, force: true });
  console.log("update ok");
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
