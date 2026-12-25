// The systemd user unit Start at boot writes, with no systemd. Run: node service.test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mc-service-"));
process.env.XDG_CONFIG_HOME = path.join(scratch, "config");
const service = require("./service.cjs");

// The default data folder's service has the plain name. Others get their own.
const standard = path.join(os.homedir(), ".local/share/mindcluster");
assert.equal(service.unitName(standard), "mindclusterd.service");
assert.equal(service.unitName(standard + "/"), "mindclusterd.service");
const home = path.join(scratch, "dev data");
fs.mkdirSync(home);
const name = service.unitName(home);
assert.match(name, /^mindclusterd-[0-9a-f]{8}\.service$/);
assert.notEqual(name, service.unitName(path.join(scratch, "other")));
assert.equal(
  service.unitPath(home),
  path.join(scratch, "config/systemd/user", name),
);

// Without desktop.json the daemon runs with its defaults. Paths are quoted.
const exe = "/opt/MindCluster-linux-arm64/resources/bin/mindclusterd";
let text = service.unitText(exe, home);
assert.ok(text.startsWith("# Written by MindCluster Desktop.\n"));
assert.ok(text.includes(`\nExecStart="${exe}" "--data" "${home}"\n`), text);
assert.ok(text.includes(`\nEnvironmentFile=-${home}/service.env\n`));
assert.ok(text.includes(`\nStandardError=append:${home}/desktop-daemon.log\n`));
for (const line of [
  "Type=exec",
  "Environment=MC_SYSTEMD_SCOPE=user",
  "KillMode=process",
  "Restart=on-failure",
  "WantedBy=default.target",
])
  assert.ok(text.includes("\n" + line + "\n"), line);
assert.equal(service.programOf(text), exe);
// Once Settings has saved desktop.json, the daemon reads it.
fs.writeFileSync(path.join(home, "desktop.json"), "{}");
text = service.unitText(exe, home);
assert.ok(
  text.includes(
    `\nExecStart="${exe}" "--data" "${home}" "--config" "${home}/desktop.json"\n`,
  ),
);
// A path systemd would read specifiers, quotes or escapes in is refused.
for (const bad of ["/opt/50%/mindclusterd", '/opt/"x"/mindclusterd', "rel/x"])
  assert.throws(() => service.unitText(bad, home), /literally/);
assert.throws(() => service.unitText(exe, "/data/$HOME"), /literally/);

// The service's environment keeps what installs, downloads and workers use,
// and nothing systemd would misread.
const env = service.envText({
  PATH: "/home/u/.local/bin:/usr/bin",
  HF_TOKEN: "hf_abc",
  NCCL_SOCKET_IFNAME: "=eth0",
  GLOO_SOCKET_IFNAME: "eth0",
  CUDA_HOME: "/usr/local/cuda",
  https_proxy: "http://proxy:3128",
  UV_INDEX_URL: "https://pypi.example/simple",
  MINDCLUSTER_HOME: "/data",
  MC_HEADLESS: "1",
  DISPLAY: ":0",
  HF_ODD: 'a"b',
  HF_DOLLAR: "$x",
  HF_EMPTY: "",
});
const kept = env.split("\n").filter((line) => line && !line.startsWith("#"));
assert.deepEqual(kept, [
  'CUDA_HOME="/usr/local/cuda"',
  'GLOO_SOCKET_IFNAME="eth0"',
  'HF_TOKEN="hf_abc"',
  'NCCL_SOCKET_IFNAME="=eth0"',
  'PATH="/home/u/.local/bin:/usr/bin"',
  'UV_INDEX_URL="https://pypi.example/simple"',
  'https_proxy="http://proxy:3128"',
]);

// Only the daemon in this data folder's user service counts as supervised.
const v2 = `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${name}\n`;
assert.equal(service.inService(v2, home, 1000), true);
assert.equal(service.inService(v2, home, 1001), false);
assert.equal(service.inService(v2, path.join(scratch, "other"), 1000), false);
assert.equal(
  service.inService(
    "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-mindcluster-1.scope\n",
    home,
    1000,
  ),
  false,
);
assert.equal(
  service.inService(`0::/system.slice/${name}\n`, home, 1000),
  false,
);
// cgroup v1 names the systemd hierarchy.
assert.equal(
  service.inService(
    `12:cpu:/\n1:name=systemd:/user.slice/user-1000.slice/user@1000.service/app.slice/${name}\n`,
    home,
    1000,
  ),
  true,
);

// The app changes only units it wrote.
assert.equal(service.ours(home), false);
fs.mkdirSync(path.dirname(service.unitPath(home)), { recursive: true });
fs.writeFileSync(service.unitPath(home), "[Service]\nExecStart=/x\n");
assert.equal(service.ours(home), false);
fs.writeFileSync(service.unitPath(home), text);
assert.equal(service.ours(home), true);

fs.rmSync(scratch, { recursive: true });
console.log("service ok");
