const { app, BrowserWindow, ipcMain, net } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const home =
  process.env.MINDCLUSTER_HOME ||
  path.join(os.homedir(), ".local/share/mindcluster");
const read = (name) => fs.readFileSync(path.join(home, name), "utf8").trim();
const allowed = new Set([
  "status",
  "plan",
  "profiles",
  "cards",
  "aliases",
  "agents",
  "intelligence",
  "huggingface",
  "invite",
  "pair",
  "unpair",
  "applications",
  "issue",
  "limits",
  "revoke",
  "worker",
  "worker-details",
  "worker-benchmark",
  "group",
  "transfer",
  "history",
  "branch",
  "memory",
  "edit",
  "forget",
]);
const configPath = path.join(home, "desktop.json");
const exe = app.isPackaged
  ? path.join(process.resourcesPath, "bin", "mindclusterd")
  : path.join(__dirname, "..", "build", "mindclusterd");
const daemonArgs = () => [
  "--data",
  home,
  ...(fs.existsSync(configPath) ? ["--config", configPath] : []),
  "--desktop-managed",
];
const daemonLog = path.join(home, "desktop-daemon.log");
let child,
  win,
  failure = "",
  booting = Promise.resolve();
// Chat streams in progress, by the id the window gave each one.
const streams = new Map();
async function healthy() {
  try {
    return (
      await fetch(read("endpoint") + "/health", {
        signal: AbortSignal.timeout(1000),
      })
    ).ok;
  } catch {
    return false;
  }
}
async function launch() {
  if (child || (await healthy())) return;
  failure = "";
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const output = fs.openSync(daemonLog, "a", 0o600);
  let proc;
  try {
    proc = spawn(exe, daemonArgs(), {
      detached: true,
      stdio: ["ignore", "ignore", output],
    });
  } finally {
    fs.closeSync(output);
  }
  child = proc;
  proc.unref();
  proc.on("error", (error) => {
    failure = error.message;
    if (child === proc) child = null;
  });
  proc.on("exit", () => {
    try {
      const fd = fs.openSync(daemonLog, "r");
      try {
        const end = fs.fstatSync(fd).size;
        const tail = Buffer.alloc(Math.min(4000, end));
        fs.readSync(fd, tail, 0, tail.length, end - tail.length);
        failure ||=
          tail
            .toString()
            .match(/Startup failed: (.*)/g)
            ?.at(-1)
            ?.slice(16) || "";
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
    if (child === proc) child = null;
  });
}
// Resolves once the daemon answers, or reports why it could not start.
async function start() {
  await launch();
  for (let i = 0; i < 50; i++) {
    if (await healthy()) return {};
    if (!child) throw Error(failure || "The daemon stopped while starting.");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("The daemon is running but has not answered yet.");
}
// Starts the daemon and holds the window's requests until it answers, so a
// daemon that is still opening its ports doesn't refuse them. A daemon that
// takes longer than ten seconds gets the requests anyway.
function boot() {
  const up = start();
  booting = Promise.race([
    up.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 10000)),
  ]);
  return up;
}
// Bytes downloaded so far for each model the local daemon is deploying, with
// the total it expects when the download recorded one. The daemon reports no
// progress, so this measures its staging folder, which scripts/worker.py names
// <alias>-<16 hex digits>. Each checkpoint it downloads there, the model in
// weights/ and a draft or adapter in parts/<name>/weights/, has a
// download.json with its size. Parts linked from the cache have none and are
// left out. A folder from before those records counts just the model's weights.
function progress() {
  const sizes = {};
  const seen = {};
  const staging = path.join(home, "staging");
  let names = [];
  try {
    names = fs.readdirSync(staging);
  } catch {
    return sizes;
  }
  const measure = (weights) => {
    let bytes = 0;
    for (const file of fs.readdirSync(weights, { recursive: true })) {
      const info = fs.statSync(path.join(weights, file), {
        throwIfNoEntry: false,
      });
      if (info?.isFile()) bytes += info.size;
    }
    return bytes;
  };
  for (const name of names) {
    const alias = name.match(/^(.+)-[0-9a-f]{16}$/)?.[1];
    if (!alias) continue;
    const stage = path.join(staging, name);
    let parts = [];
    try {
      parts = fs
        .readdirSync(path.join(stage, "parts"))
        // A part set aside when its revision changed.
        .filter((part) => !/-partial-\d+$/.test(part))
        .map((part) => path.join(stage, "parts", part));
    } catch {}
    let bytes = 0;
    let total = 0;
    let changed = 0;
    for (const folder of [stage, ...parts]) {
      try {
        const record = path.join(folder, "download.json");
        const size = JSON.parse(fs.readFileSync(record, "utf8")).bytes;
        if (!Number.isFinite(size)) continue;
        total += size;
        changed = Math.max(changed, fs.statSync(record).mtimeMs);
        const weights = path.join(folder, "weights");
        const info = fs.statSync(weights, { throwIfNoEntry: false });
        if (!info) continue;
        changed = Math.max(changed, info.mtimeMs);
        bytes += measure(weights);
      } catch {}
    }
    if (!changed)
      try {
        const weights = path.join(stage, "weights");
        changed = fs.statSync(weights).mtimeMs;
        bytes = measure(weights);
      } catch {
        continue;
      }
    // An older download of another revision can sit beside the current one.
    if (changed < (seen[alias] ?? 0)) continue;
    seen[alias] = changed;
    sizes[alias] = total ? { bytes, total } : { bytes };
  }
  return sizes;
}
async function desktopProcess(stop = false) {
  const result = await fetch(read("endpoint") + "/admin/desktop-process", {
    method: "POST",
    signal: AbortSignal.timeout(1500),
    headers: {
      Authorization: "Bearer " + read("admin.key"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ stop }),
  });
  if (!result.ok) throw Error("Unable to manage the daemon process.");
  return result.json();
}
async function daemon() {
  let endpoint = "http://127.0.0.1:9091";
  try {
    endpoint = read("endpoint");
  } catch {}
  const quote = (s) =>
    /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'";
  return {
    endpoint,
    failure,
    managed:
      !!child ||
      (await desktopProcess()
        .then((p) => p.managed)
        .catch(() => false)),
    command: [exe, ...daemonArgs()].map(quote).join(" "),
  };
}
async function invoke({ sender }, method, payload = {}) {
  if (sender !== win.webContents) throw Error("Unknown sender");
  if (method === "daemon") return daemon();
  if (method === "start") return boot();
  if (method === "progress") return progress();
  if (method === "cancel") {
    streams.get(payload.stream)?.abort();
    return {};
  }
  if (method === "window") {
    if (payload.action === "minimize") win.minimize();
    if (payload.action === "close") win.close();
    if (payload.action === "maximize")
      win.isMaximized() ? win.unmaximize() : win.maximize();
    return {};
  }
  if (method === "configure") {
    const daemonInfo = await desktopProcess().catch(() => null);
    if (!daemonInfo?.managed)
      throw Error(
        "This daemon runs independently. Change its JSON configuration and restart the service.",
      );
    const { peer_bind, advertise, extract } = payload;
    if (
      !["127.0.0.1", "0.0.0.0"].includes(peer_bind) ||
      !/^https:\/\/[a-z0-9.-]+:[0-9]+$/i.test(advertise)
    )
      throw Error("Use an HTTPS address with a port.");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        ...(fs.existsSync(configPath)
          ? JSON.parse(fs.readFileSync(configPath, "utf8"))
          : {}),
        peer_bind,
        advertise,
        extract: !!extract,
      }),
      { mode: 0o600 },
    );
    const pid = daemonInfo.pid;
    await desktopProcess(true);
    for (let attempt = 0; attempt < 150; ++attempt) {
      try {
        process.kill(pid, 0);
        if (
          fs
            .readFileSync(`/proc/${pid}/stat`, "utf8")
            .split(") ")
            .at(-1)
            .startsWith("Z ")
        )
          return boot();
      } catch (error) {
        if (error.code === "ESRCH" || error.code === "ENOENT") return boot();
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw Error("The daemon is still finishing its current work.");
  }
  await booting;
  const admin = allowed.has(method);
  let route = admin ? "/admin/" + method : "";
  const user = payload.user || "desktop";
  let data = payload;
  if (method === "conversation") {
    route = "/v1/conversations";
    data = {
      metadata: { label: String(payload.label).slice(0, 100) },
      memory_scope: payload.memory_scope,
    };
  }
  if (method === "items" && /^conv_[a-f0-9]+$/.test(payload.id)) {
    route = "/v1/conversations/" + payload.id + "/items?order=desc&limit=100";
    data = null;
  }
  if (method === "chat") {
    if (
      typeof payload.stream !== "string" ||
      !/^[\w-]{1,64}$/.test(payload.stream) ||
      streams.has(payload.stream)
    )
      throw Error("Each chat needs a stream id that isn't in use");
    route = "/v1/responses";
    data = {
      model: payload.model,
      input: payload.input,
      stream: true,
      store: !!payload.id,
    };
    if (payload.id) data.conversation = payload.id;
  }
  if (!route) throw Error("Unknown command");
  const stop = method === "chat" ? new AbortController() : null;
  if (stop) streams.set(payload.stream, stop);
  try {
    const started = Date.now();
    // Node's fetch gives up after five minutes without a reply, which copying
    // weights from another peer can exceed. Chromium's has no such limit.
    const request =
      method === "transfer" ||
      (method === "cards" && payload.action === "download")
        ? net.fetch
        : fetch;
    const url = read("endpoint") + route;
    const options = {
      method: data ? "POST" : "GET",
      body: data ? JSON.stringify(data) : undefined,
      signal:
        stop?.signal ??
        (method === "status" ? AbortSignal.timeout(5000) : undefined),
      headers: {
        Authorization: "Bearer " + read(admin ? "admin.key" : "app.key"),
        "Content-Type": "application/json",
        "X-MindCluster-User": user,
      },
    };
    let result;
    for (;;) {
      result = await request(url, options).catch((error) => {
        if (stop?.signal.aborted) return null;
        throw error;
      });
      if (!result) return { stopped: true };
      if (result.ok) break;
      const { error } = await result.json();
      if (
        method !== "chat" ||
        error?.code !== "model_loading" ||
        Date.now() - started >= 90000
      )
        throw Error(error?.message || "Request failed");
      // No inference or conversation turn has been committed while a replica loads.
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (method !== "chat") return result.json();
    const decoder = new TextDecoder();
    let buffer = "",
      first = 0,
      final = null;
    try {
      for await (const chunk of result.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const e = JSON.parse(line.slice(5));
          if (e.type === "response.output_text.delta") {
            first ||= Date.now();
            sender.send("token", payload.stream, e.delta);
          }
          if (
            e.type === "response.completed" ||
            e.type === "response.incomplete"
          )
            final = e.response;
          if (e.type === "error" || e.type === "response.failed")
            throw Error(e.message || "Inference failed");
        }
      }
    } catch (error) {
      if (stop.signal.aborted) return { stopped: true };
      throw error;
    }
    if (!final) throw Error("Incomplete response");
    return {
      item_id:
        final.status === "completed"
          ? final.output?.findLast(
              (item) => item.type === "message" && item.role === "assistant",
            )?.id
          : undefined,
      usage: final.usage,
      cut: final.status === "incomplete",
      first_ms: first ? first - started : 0,
      output_ms: first ? Date.now() - first : 0,
    };
  } finally {
    if (stop) streams.delete(payload.stream);
  }
}
app.whenReady().then(async () => {
  await launch();
  boot().catch(() => {});
  ipcMain.handle("operator", invoke);
  win = new BrowserWindow({
    title: "MindCluster",
    width: 1330,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: "#f5f5f1",
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  await win.loadFile("index.html");
});
app.on("window-all-closed", () => app.quit());
