const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  ipcMain,
  nativeImage,
  net,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const service = require("./service.cjs");
const tray = require("./tray.cjs");
const engine = require("./engine.cjs");
const updates = require("./update.cjs");
const home =
  process.env.MINDCLUSTER_HOME ||
  path.join(os.homedir(), ".local/share/mindcluster");
const read = (name) => fs.readFileSync(path.join(home, name), "utf8").trim();
// Another data folder, such as a development one, gets its own app settings
// and its own running app, apart from the default folder's.
if (path.resolve(home) !== path.join(os.homedir(), ".local/share/mindcluster"))
  app.setPath(
    "userData",
    app.getPath("userData") +
      "-" +
      crypto
        .createHash("sha256")
        .update(path.resolve(home))
        .digest("hex")
        .slice(0, 8),
  );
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
  "users",
  "endpoints",
  "engine",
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
  "chat-delete",
  "memory",
  "edit",
  "forget",
]);
// The Audio studio's fields for the gateway's speech and transcription routes.
// Anything else in a payload stays behind.
const SPEECH = [
  "model",
  "input",
  "voice",
  "language",
  "instructions",
  "speed",
  "seed",
  "response_format",
];
const TRANSCRIBE = ["model", "language", "prompt", "response_format"];
// The Image studio's fields for the gateway's image routes. Images always come
// back as base64, which the gateway requires.
const IMAGE = [
  "model",
  "prompt",
  "negative_prompt",
  "n",
  "width",
  "height",
  "seed",
  "guidance_scale",
  "true_cfg_scale",
  "num_inference_steps",
];
const IMAGE_EDIT = [
  "model",
  "prompt",
  "negative_prompt",
  "n",
  "size",
  "seed",
  "guidance_scale",
  "true_cfg_scale",
  "num_inference_steps",
];
// Requests that wait for a sleeping replica to load.
const WAKES = new Set(["chat", "speech", "transcribe", "image", "image-edit"]);
// How long those wait, in ms. A large model's first start can take over ten minutes.
const LOADS = 15 * 60 * 1000;
// Requests that can take longer than Node's fetch waits for a reply.
const SLOW = new Set(["transfer", "speech", "image", "image-edit"]);
// The pieces of a chat stream the window shows, and what it calls them.
const PIECES = {
  "response.output_text.delta": "text",
  "response.reasoning_text.delta": "think",
  "response.reasoning_summary_text.delta": "think",
  "response.function_call_arguments.delta": "args",
};
// What an image's first bytes say it is.
const imageType = (bytes) =>
  bytes[0] === 0xff && bytes[1] === 0xd8
    ? "image/jpeg"
    : bytes.subarray(8, 12).toString() === "WEBP"
      ? "image/webp"
      : "image/png";
const given = (payload, fields) =>
  fields.filter((key) => payload[key] !== undefined && payload[key] !== "");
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
// Settings → Updates. A development build checks against its checkout's build.
const updater = updates.updater({
  script: app.isPackaged
    ? path.join(process.resourcesPath, "share/mindcluster/scripts/update.py")
    : path.join(__dirname, "../build/mindcluster-resources/scripts/update.py"),
  packaged: app.isPackaged,
  running: app.getVersion(),
  folder: app.isPackaged
    ? path.dirname(process.resourcesPath)
    : path.resolve(__dirname, ".."),
  // The version on disk, which an update changes under the running app.
  installed: () => {
    try {
      const file = app.isPackaged
        ? path.join(process.resourcesPath, "app/package.json")
        : path.join(__dirname, "package.json");
      return JSON.parse(fs.readFileSync(file, "utf8")).version;
    } catch {
      return app.getVersion();
    }
  },
});
let child,
  win,
  failure = "",
  booting = Promise.resolve(),
  // Whether the daemon was last started through its systemd user service.
  viaService = false;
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
// The reason the daemon gave for its last failed start, from its log.
function lastFailure() {
  try {
    const fd = fs.openSync(daemonLog, "r");
    try {
      const end = fs.fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(4000, end));
      fs.readSync(fd, tail, 0, tail.length, end - tail.length);
      return (
        tail
          .toString()
          .match(/Startup failed: (.*)/g)
          ?.at(-1)
          ?.slice(16) || ""
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}
// Starts the daemon unless it is already running: through its systemd user
// service if Start at boot is on, otherwise as a child the app detaches.
async function launch() {
  if (child || (await healthy())) return;
  failure = "";
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  viaService = await service.enabled(home);
  if (viaService) {
    try {
      // Repair a unit whose program has moved, for example after reinstalling.
      if (service.ours(home)) await service.write(exe, home, false);
      await service.start(home);
    } catch (error) {
      // systemd couldn't run the program, so the log has nothing new.
      failure = error.message;
    }
    return;
  }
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
    failure ||= lastFailure();
    if (child === proc) child = null;
  });
}
// Resolves once the daemon answers, or reports why it could not start.
async function start() {
  await launch();
  for (let i = 0; i < 50; i++) {
    if (await healthy()) return {};
    if (viaService) {
      if (failure || (await service.down(home))) {
        failure ||= lastFailure() || "The service stopped while starting.";
        throw Error(failure);
      }
    } else if (!child)
      throw Error(failure || "The daemon stopped while starting.");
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
// `from` is the machine of the cluster that sends the files, if one does.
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
    let from;
    for (const folder of [stage, ...parts]) {
      try {
        const record = path.join(folder, "download.json");
        const saved = JSON.parse(fs.readFileSync(record, "utf8"));
        const size = saved.bytes;
        if (!Number.isFinite(size)) continue;
        total += size;
        changed = Math.max(changed, fs.statSync(record).mtimeMs);
        const weights = path.join(folder, "weights");
        const info = fs.statSync(weights, { throwIfNoEntry: false });
        if (!info) continue;
        changed = Math.max(changed, info.mtimeMs);
        const got = measure(weights);
        bytes += got;
        if (got < size) from = saved.from ?? from;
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
    sizes[alias] = { bytes, ...(total && { total }), ...(from && { from }) };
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
    managed: !!child || (await settable()),
    command: [exe, ...daemonArgs()].map(quote).join(" "),
  };
}
// Whether the app may change the running daemon's settings and restart it:
// it started the daemon, or the daemon runs from a service the app wrote.
async function settable(info) {
  info ??= await desktopProcess().catch(() => null);
  return (
    !!info?.managed ||
    (!!info && service.ours(home) && service.supervises(home, info.pid))
  );
}
// Resolves once process `pid` has exited.
async function exited(pid) {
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
        return;
    } catch (error) {
      if (error.code === "ESRCH" || error.code === "ENOENT") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("The daemon is still finishing its current work.");
}
// Turns Start at boot on: hands the running daemon over to a systemd user
// service. Deployed models keep running through the switch.
async function startAtBoot() {
  const unit = await service.status(home);
  if (!unit.available)
    throw Error(
      "Start at boot needs systemd’s user service manager, which isn’t running here.",
    );
  if (unit.installed && !unit.ours)
    throw Error(
      `${unit.path} already defines this service. Enable it there, or remove it first.`,
    );
  const up = await healthy();
  const info = up ? await desktopProcess().catch(() => null) : null;
  const supervised = !!info && service.supervises(home, info.pid);
  if (up && !info?.managed && !supervised)
    throw Error(
      "A daemon the app didn’t start is using this data folder. Stop it, then turn on Start at boot.",
    );
  await service.enable(exe, home, process.env);
  try {
    if (info?.managed) {
      await desktopProcess(true);
      await exited(info.pid);
      child = null;
    }
    await boot();
  } catch (error) {
    // If the service couldn't run the daemon, go back to the daemon the app
    // starts. A daemon that is only slow to answer stays with the service.
    if (await service.down(home).catch(() => true)) {
      await service.disable(home).catch(() => {});
      await boot().catch(() => {});
    }
    throw error;
  }
  return service.status(home);
}
// Turns Start at boot off: stops the service and removes its unit, then starts
// the daemon from the app again. Deployed models keep running.
async function stopAtBoot() {
  const unit = await service.status(home);
  if (!unit.installed) return unit;
  if (!unit.ours)
    throw Error(
      `This service was set up outside the app, in ${unit.path}. Turn it off there.`,
    );
  await service.disable(home);
  await boot();
  return service.status(home);
}
// Restarts the daemon, where the app may, and then the app, so both run the
// version installed now. Deployed models keep running.
async function restart() {
  const info = await desktopProcess().catch(() => null);
  if (info?.managed) {
    await desktopProcess(true);
    await exited(info.pid);
    child = null;
  } else if (info && service.supervises(home, info.pid)) {
    await service.restart(home);
  }
  quitting = true;
  app.relaunch({
    args: process.argv.slice(1).filter((arg) => arg !== "--hidden"),
  });
  app.quit();
  return {};
}
async function invoke({ sender }, method, payload = {}) {
  if (sender !== win?.webContents) throw Error("Unknown sender");
  if (method === "daemon") return daemon();
  if (method === "update") {
    if (payload.action === "check") return updater.check();
    if (payload.action === "install") return updater.install();
    if (payload.action === "restart") return restart();
    // Whether restart() can restart the daemon: the app started it, or a
    // systemd service runs it.
    const info = await desktopProcess().catch(() => null);
    const managed =
      !!info?.managed || (!!info && service.supervises(home, info.pid));
    return { ...updater.status(), managed };
  }
  if (method === "start") return boot();
  if (method === "progress") return progress();
  if (method === "service") {
    if (payload.enable === undefined) return service.status(home);
    return payload.enable ? startAtBoot() : stopAtBoot();
  }
  if (method === "topbar") return topBarSettings(payload);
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
    if (!(await settable(daemonInfo)))
      throw Error(
        "This daemon runs independently. Change its JSON configuration and restart the service.",
      );
    const saved = fs.existsSync(configPath)
      ? JSON.parse(fs.readFileSync(configPath, "utf8"))
      : {};
    if ("api_address" in payload) {
      // An address of this machine that applications elsewhere can use, or none.
      const { api_address } = payload;
      if (
        api_address !== "" &&
        !addresses().some(({ address }) => address === api_address)
      )
        throw Error("Choose one of this machine’s addresses.");
      if (api_address) saved.api_address = api_address;
      else delete saved.api_address;
    } else {
      const { peer_bind, advertise, extract, releases } = payload;
      if (
        !["127.0.0.1", "0.0.0.0"].includes(peer_bind) ||
        !/^https:\/\/[a-z0-9.-]+:[0-9]+$/i.test(advertise)
      )
        throw Error("Use an HTTPS address with a port.");
      Object.assign(saved, { peer_bind, advertise, extract: !!extract });
      // How often to look for a newer SGLang, kept if it was changed by hand.
      if (!releases) saved.engine_check_ms = 0;
      else if (!saved.engine_check_ms) delete saved.engine_check_ms;
    }
    fs.writeFileSync(configPath, JSON.stringify(saved), { mode: 0o600 });
    if (!daemonInfo.managed) {
      // The service the app wrote runs the daemon. Point it at desktop.json.
      await service.write(exe, home, true);
      await service.restart(home);
      return boot();
    }
    await desktopProcess(true);
    await exited(daemonInfo.pid);
    return boot();
  }
  if (method === "status") return status();
  if (method === "addresses") return addresses();
  if (method === "probe") return probe(payload);
  return request(sender, method, payload);
}
// This machine's own addresses on its networks, with the network's name. Container
// bridges reach nothing outside this machine.
function addresses() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !/^(docker|br-|veth|virbr)/.test(name))
    .flatMap(([name, list]) =>
      (list ?? [])
        .filter(
          ({ family, internal, address }) =>
            family === "IPv4" && !internal && !address.startsWith("169.254."),
        )
        .map(({ address }) => ({ name, address })),
    );
}
// What a test sends to each kind of address: the smallest real request.
const PROBES = {
  openai: "/v1/chat/completions",
  anthropic: "/v1/messages",
};
// Sends a small request the way another application would, to the address it would use,
// and says which machine answered. The app's key goes only to its own daemon: the window
// chooses between the daemon's addresses, and can't give one.
async function probe({ style, network, endpoint, model }) {
  if (!Object.hasOwn(PROBES, style)) throw Error("Unknown kind of request");
  if (endpoint && !/^[a-z0-9-]{1,48}$/.test(endpoint))
    throw Error("Unknown endpoint");
  let base = read("endpoint");
  if (network) {
    const outside = (await status()).options?.network;
    if (!outside?.listening)
      throw Error("This machine isn’t serving a network address");
    base = `http://${outside.address}:${outside.port}`;
  }
  const url = base + (endpoint ? "/e/" + endpoint : "") + PROBES[style];
  const key = read("app.key");
  const started = Date.now();
  const reply = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(120000),
    headers: {
      "Content-Type": "application/json",
      ...(style === "anthropic"
        ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
        : { Authorization: "Bearer " + key }),
    },
    body: JSON.stringify({
      model: String(model),
      max_tokens: 16,
      messages: [{ role: "user", content: "Say hello." }],
    }),
  });
  const body = await reply.json().catch(() => ({}));
  return {
    url,
    ok: reply.ok,
    status: reply.status,
    ms: Date.now() - started,
    machine: reply.headers.get("x-mindcluster-node") ?? "",
    error: reply.ok
      ? ""
      : body.error?.message || `Request failed with HTTP ${reply.status}`,
  };
}
// One status request at a time, shared by the window and the top bar, so a
// slow daemon isn't sent a backlog. The top bar shows every result.
let statusing = null;
function status() {
  statusing ??= request(null, "status", {})
    .then(
      (result) => {
        showStatus(result);
        return result;
      },
      (error) => {
        showStatus(null);
        throw error;
      },
    )
    .finally(() => (statusing = null));
  return statusing;
}
// Sends one of the window's operations to the daemon.
async function request(sender, method, payload) {
  await booting;
  const admin = allowed.has(method);
  let route = admin ? "/admin/" + method : "";
  const user = payload.user || "desktop";
  let data = payload;
  const conversation = /^conv_[a-f0-9]+$/.test(payload.id) ? payload.id : "";
  if (method === "conversation") {
    route = "/v1/conversations";
    data = {
      metadata: { label: String(payload.label).slice(0, 100) },
      memory_scope: payload.memory_scope,
    };
  }
  // A chat's name and pin. They sync with it.
  if (method === "chat-metadata" && conversation) {
    route = "/v1/conversations/" + conversation;
    const { label, ...rest } = payload.metadata;
    data = { metadata: { ...rest, label: String(label).slice(0, 100) } };
  }
  // The latest items first, or the ones before the item `after`.
  if (method === "items" && conversation) {
    route = `/v1/conversations/${conversation}/items?order=desc&limit=100`;
    if (/^\w+$/.test(payload.after ?? "")) route += "&after=" + payload.after;
    data = null;
  }
  // An image from a saved chat.
  if (method === "file" && /^file_[a-f0-9]{64}$/.test(payload.id)) {
    route = `/v1/files/${payload.id}/content`;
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
    for (const key of given(payload, ["reasoning", "tools", "instructions"]))
      data[key] = payload[key];
  }
  if (method === "models") {
    route = "/v1/models";
    data = null;
  }
  if (method === "speech") {
    route = "/v1/audio/speech";
    data = Object.fromEntries(
      given(payload, SPEECH).map((key) => [key, payload[key]]),
    );
  }
  if (method === "image") {
    route = "/v1/images/generations";
    data = Object.fromEntries(
      given(payload, IMAGE).map((key) => [key, payload[key]]),
    );
    data.response_format = "b64_json";
  }
  // Transcription takes the recording as a multipart upload, and an edit its
  // images.
  let form = null;
  if (method === "image-edit") {
    const files = Array.isArray(payload.files) ? payload.files : [];
    if (
      !files.length ||
      files.length > 10 ||
      !files.every(
        (f) => f?.data instanceof Uint8Array && typeof f.name === "string",
      )
    )
      throw Error("Choose an image to edit");
    route = "/v1/images/edits";
    form = new FormData();
    for (const key of given(payload, IMAGE_EDIT))
      form.append(key, String(payload[key]));
    form.append("response_format", "b64_json");
    for (const file of files)
      form.append(
        "image",
        new Blob([file.data], { type: file.type || "image/png" }),
        path.basename(file.name).slice(0, 200) || "image.png",
      );
  }
  if (method === "transcribe") {
    const { file } = payload;
    if (!(file?.data instanceof Uint8Array) || typeof file.name !== "string")
      throw Error("Choose an audio file");
    route = "/v1/audio/transcriptions";
    form = new FormData();
    for (const key of given(payload, TRANSCRIBE))
      form.append(key, String(payload[key]));
    form.append(
      "file",
      new Blob([file.data], { type: file.type || "application/octet-stream" }),
      path.basename(file.name).slice(0, 200) || "audio",
    );
  }
  if (!route) throw Error("Unknown command");
  const stop = method === "chat" ? new AbortController() : null;
  if (stop) streams.set(payload.stream, stop);
  try {
    const started = Date.now();
    // Node's fetch gives up after five minutes without a reply, which copying
    // weights from another peer, or composing a song, can exceed. Chromium's has
    // no such limit.
    const request =
      SLOW.has(method) || (method === "cards" && payload.action === "download")
        ? net.fetch
        : fetch;
    const url = read("endpoint") + route;
    const options = {
      method: data || form ? "POST" : "GET",
      body: form ?? (data ? JSON.stringify(data) : undefined),
      signal:
        stop?.signal ??
        (method === "status" ? AbortSignal.timeout(5000) : undefined),
      headers: {
        Authorization: "Bearer " + read(admin ? "admin.key" : "app.key"),
        // Fetch sets a multipart form's type itself, with its boundary.
        ...(form ? {} : { "Content-Type": "application/json" }),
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
      const reply = await result.json().catch(() => ({}));
      const { error } = reply;
      if (
        !WAKES.has(method) ||
        error?.code !== "model_loading" ||
        Date.now() - started >= LOADS
      )
        throw Error(
          error?.message ||
            // A worker's own refusal, such as SGLang Diffusion's, passed through.
            (typeof reply.detail === "string" && reply.detail) ||
            `Request failed with HTTP ${result.status}`,
        );
      // No inference or conversation turn has been committed while a replica loads.
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    // Speech comes back as the worker's audio, in its own format.
    if (method === "speech")
      return {
        audio: new Uint8Array(await result.arrayBuffer()),
        type: result.headers.get("content-type") || "audio/wav",
      };
    if (method === "file")
      return {
        data: new Uint8Array(await result.arrayBuffer()),
        type: result.headers.get("content-type"),
      };
    // Images come back as base64. The window gets their bytes.
    if (method === "image" || method === "image-edit") {
      const reply = await result.json();
      return {
        images: (reply.data ?? []).map((image) => {
          const bytes = Buffer.from(String(image.b64_json ?? ""), "base64");
          return { data: new Uint8Array(bytes), type: imageType(bytes) };
        }),
      };
    }
    if (method !== "chat") return result.json();
    const decoder = new TextDecoder();
    let buffer = "",
      final = null;
    // How long after the request each output item began, by its index. One begins when
    // the last ends, though its text can come later, as the daemon counts it too.
    const begun = {};
    try {
      for await (const chunk of result.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const e = JSON.parse(line.slice(5));
          const kind = PIECES[e.type];
          const index = e.output_index ?? 0;
          if (kind) {
            begun[index] ??= Date.now() - started;
            sender.send("token", payload.stream, e.delta, kind, index);
          }
          if (
            e.type === "response.output_item.added" &&
            e.item?.type === "function_call"
          ) {
            begun[index] ??= Date.now() - started;
            sender.send("token", payload.stream, e.item.name, "call", index);
          }
          if (e.type === "response.output_item.done") {
            begun[index] ??= Date.now() - started;
            begun[index + 1] ??= Date.now() - started;
            sender.send("token", payload.stream, "", "end", index);
          }
          if (
            e.type === "response.completed" ||
            e.type === "response.incomplete"
          )
            final = e.response;
          if (e.type === "error" || e.type === "response.failed")
            throw Error(
              e.message || e.response?.error?.message || "Inference failed",
            );
        }
      }
    } catch (error) {
      if (stop.signal.aborted) return { stopped: true };
      throw error;
    }
    if (!final) throw Error("Incomplete response");
    return {
      output: final.output ?? [],
      usage: final.usage,
      cut: final.status === "incomplete",
      begun,
      ms: Date.now() - started,
    };
  } finally {
    if (stop) streams.delete(payload.stream);
  }
}
// The top bar's icon, where the desktop shows one, and the status its menu shows.
let topBar = null,
  shown = "",
  quitting = false;
const prefsFile = path.join(app.getPath("userData"), "top-bar.json");
const brand = (name) => path.join(__dirname, "assets/branding", name);
// What starts this app: its program, and for a development build its folder.
const command = app.isPackaged
  ? [process.execPath]
  : [process.execPath, app.getAppPath()];
let plain;
function icon(mark) {
  plain ??= nativeImage.createFromPath(brand("MindCluster-32.png"));
  if (mark === "ok") return plain;
  const { width, height } = plain.getSize();
  return nativeImage.createFromBitmap(
    tray.paint(plain.toBitmap(), width, mark),
    { width, height },
  );
}
function menu(up, line) {
  topBar.setContextMenu(
    Menu.buildFromTemplate(
      tray.template(
        { up, line },
        {
          open,
          start: () =>
            boot()
              .catch(() => {})
              .then(status)
              .catch(() => {}),
          quit: () => app.quit(),
        },
      ),
    ),
  );
}
// Updates the icon and its menu from the daemon's status, or null when the
// daemon didn't answer.
function showStatus(result) {
  announce(result);
  const now = tray.describe(!!result, tray.summary(result));
  if (!topBar || now.line === shown) return;
  shown = now.line;
  topBar.setImage(icon(now.mark));
  menu(!!result, now.line);
}
// Says once that a newer SGLang can be installed, or was released.
let notice = null;
function announce(result) {
  if (!result || !Notification.isSupported()) return;
  const prefs = tray.readPrefs(prefsFile);
  const told = Array.isArray(prefs.told) ? prefs.told : [];
  const news = engine.news(result, told);
  if (!news) return;
  tray.writePrefs(prefsFile, { ...prefs, told: [...told, news.key] });
  notice = new Notification({
    title: news.title,
    body: news.body,
    icon: brand("MindCluster-256.png"),
  });
  notice.on("click", open);
  notice.show();
}
// Asks for the status every 5 seconds after the last answer. While the window
// polls too, the two share requests.
function watch() {
  status()
    .catch(() => {})
    .finally(() => setTimeout(watch, 5000));
}
async function showTopBar() {
  if (!(await tray.hosted())) return;
  try {
    topBar = new Tray(icon("ok"));
  } catch {
    return;
  }
  topBar.setToolTip("MindCluster");
  topBar.on("click", open);
  menu(true, "Connecting to the daemon");
  watch();
}
// The first time the window hides, say where the app went.
function hint() {
  const prefs = tray.readPrefs(prefsFile);
  if (prefs.hinted || !Notification.isSupported()) return;
  new Notification({
    title: "MindCluster is still running",
    body: "Open it again, or quit it, from its icon in the top bar.",
    icon: brand("MindCluster-256.png"),
  }).show();
  tray.writePrefs(prefsFile, { ...prefs, hinted: true });
}
// Settings' Top bar section. A setting in `payload` changes it.
function topBarSettings(payload) {
  if (payload.close !== undefined)
    tray.writePrefs(prefsFile, {
      ...tray.readPrefs(prefsFile),
      close: !!payload.close,
    });
  if (payload.login !== undefined)
    tray.setLogin(home, !!payload.login, command, brand("MindCluster-256.png"));
  const login = tray.login(home);
  return {
    hosted: !!topBar,
    close: tray.readPrefs(prefsFile).close,
    login: login.on,
    outside: login.on && !login.ours,
    path: tray.loginPath(home),
  };
}
function open() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function createWindow() {
  win = new BrowserWindow({
    title: "MindCluster",
    icon: brand("MindCluster-256.png"),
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
      spellcheck: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  // With the icon in the top bar, closing the window hides it. The app and
  // the daemon keep running, and the icon's menu opens the window again.
  win.on("close", (event) => {
    if (quitting || !topBar || !tray.readPrefs(prefsFile).close) return;
    event.preventDefault();
    win.hide();
    hint();
  });
  win.on("closed", () => (win = null));
  return win.loadFile("index.html");
}
// One app for each data folder: opening it again shows the running one's
// window.
const first = app.requestSingleInstanceLock();
if (!first) app.exit(0);
app.on("second-instance", (_event, argv) => {
  if (!argv.includes("--hidden")) open();
});
// Electron grants a page every permission unless told otherwise. The app's
// window may record from the microphone, for Transcribe, and write the
// clipboard, for Copy. Nothing else asks: no camera, screen, location,
// notifications or devices. The window can't navigate away, so its main frame
// is always the app's own page.
function permitted(contents, permission, details, media) {
  if (!win || contents !== win.webContents || details.isMainFrame === false)
    return false;
  if (!String(details.requestingUrl ?? contents.getURL()).startsWith("file:"))
    return false;
  if (permission === "clipboard-sanitized-write") return true;
  return (
    permission === "media" &&
    media.length > 0 &&
    media.every((kind) => kind === "audio")
  );
}
// Electron downloads spell-check dictionaries from Google as soon as a session
// starts. The app talks only to its daemon, so spell checking stays off.
app.on("session-created", (created) => {
  created.setSpellCheckerEnabled(false);
  created.setSpellCheckerLanguages([]);
  created.setPermissionRequestHandler((contents, permission, done, details) =>
    done(permitted(contents, permission, details, details.mediaTypes ?? [])),
  );
  created.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permitted(contents, permission, details, [details.mediaType]),
  );
  created.setDevicePermissionHandler(() => false);
});
if (first)
  app.whenReady().then(async () => {
    await launch();
    boot().catch(() => {});
    ipcMain.handle("operator", invoke);
    try {
      tray.repairLogin(home, command, brand("MindCluster-256.png"));
    } catch {}
    await showTopBar();
    // At login the app starts in the top bar with its window closed.
    if (!(topBar && process.argv.includes("--hidden"))) await createWindow();
  });
app.on("before-quit", () => (quitting = true));
app.on("window-all-closed", () => app.quit());
