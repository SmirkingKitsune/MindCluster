// Models, a model's page, Deploy, Add a model and Cluster end to end: its own daemon,
// the app, and a stand-in in the app's main process that answers for the library and
// for other machines. Needs the daemon built in ../build. No model is loaded.
// Run: node test-models.cjs (set MC_HEADLESS=1 on a host without a display)
const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const GB = 1e9;
const GIB = 1024 ** 3;
const sha = (letter) => letter.repeat(40);
const card = (id, name, family, extra) => ({
  id,
  name,
  family,
  repo: "org/" + id,
  revision: sha("a"),
  quantization: "auto",
  implementation: "auto",
  adapters: [],
  default_adapter: "",
  max_rank: 0,
  ...extra,
});
const part = (role, gb) => ({ role, bytes: gb * GB, files: 1 });

const cards = [
  card("writer", "Writer 27B", "llm"),
  card("giant", "Giant 400B", "llm"),
  card("wide", "Wide 150B", "llm"),
  card("quiet", "Quiet 24B", "llm", {
    repo: "org/quiet-GGUF",
    quantization: "gguf",
    gguf: "quiet-Q4_K_M.gguf",
    tokenizer: { repo: "org/quiet", revision: sha("b") },
  }),
  card("voice", "Voice 4B", "tts"),
  card("listener", "Listener", "asr"),
  card("painter", "Painter", "diffusion-media"),
  card("finder", "Finder", "embedding"),
  card("sprint", "Sprint draft", "draft", { algorithm: "EAGLE3" }),
];
const layouts = {
  writer: [part("main", 53.8), part("vision", 0.9), part("draft", 1.2)],
  giant: [part("main", 230)],
  wide: [part("main", 150)],
  quiet: [part("main", 14.3)],
  voice: [part("main", 9), part("speech", 1.6), part("codec", 0.4)],
  listener: [part("main", 3.4), part("hearing", 0.7)],
  painter: [part("text", 7), part("main", 41), part("vae", 0.3)],
  finder: [part("main", 8)],
};
const gguf = Object.fromEntries(
  [
    ["Q2_K", 8.9],
    ["Q4_K_M", 14.3],
    ["Q8_0", 25.1],
    ["F16", 47.2],
  ].map(([quality, gb]) => [`quiet-${quality}.gguf`, gb * GB]),
);
const hub = {
  revision: sha("c"),
  task: "text-generation",
  gated: false,
  bytes: 0,
  gguf: Object.keys(gguf),
  gguf_bytes: gguf,
  gguf_projectors: [{ file: "mmproj-F16.gguf", bytes: 0.9 * GB }],
  gguf_parts: {},
  gguf_drafts: [],
  tags: ["gguf", "base_model:org/quiet"],
  downloads: 1200,
};

const spark = (free, extra) => ({
  online: true,
  last_seen: Date.now(),
  metrics: { requests: 40, tokens_per_second: 12, ttft_ms: 180 },
  workers: {},
  hardware: {
    unified: true,
    ram_mib: 124000,
    available_mib: free,
    rdma_ports: ["a"],
    native: { cuda: "13.0" },
    gpus: [{ index: 0, name: "NVIDIA GB10", sm: 121 }],
  },
  ...extra,
});
const ME = "aaaa111122223333";
const BENCH = "bbbb111122223333";
const TOWER = "cccc111122223333";

/** Answers the window in place of the daemon. Runs in the main process. */
function standIn({ ipcMain }, fixture) {
  const { cards, layouts, gguf, hub, peers, me } = fixture;
  const GIB = 1024 ** 3;
  const world = (globalThis.world = {
    peers,
    asked: [],
    progress: {},
    jobs: [],
    // The models each machine other than this one has downloaded.
    stored: {},
    // A plan's error, or a launch's.
    broken: "",
  });
  const own = (c) =>
    c.gguf
      ? (gguf[c.gguf] ?? 1e9)
      : (layouts[c.id] ?? []).reduce((n, p) => n + p.bytes, 0);
  const resolve = (c) => ({
    ...c,
    parts: Object.fromEntries(
      [...c.adapters, c.draft]
        .filter(Boolean)
        .map((id) => [id, cards.find((o) => o.id === id)]),
    ),
  });
  const download = (id, bytes, revision) => ({
    key: "key-" + id,
    repo: "org/" + id,
    revision,
    bytes,
    selection: {
      repo: "org/" + id,
      revision,
      gguf: null,
      tokenizer: false,
      // Voice models bring code and config files of their own.
      extra: ["voice", "listener"].includes(id),
    },
  });
  const downloads = [
    ...["writer", "voice", "listener"].map((id) =>
      download(id, own({ id }), "a".repeat(40)),
    ),
    download("forgotten", 7e9, "d".repeat(40)),
  ];
  const catalog = () => ({
    cards,
    families: {
      llm: "Text generation models",
      tts: "Text-to-speech models",
      asr: "Speech recognition models",
      "diffusion-media": "Image and video models",
      embedding: "Embedding models",
      draft: "Draft models",
      lora: "LoRA adapters",
    },
    cache: Object.fromEntries(
      cards.map((c) => [c.id, ["writer", "voice", "listener"].includes(c.id)]),
    ),
    cached_bytes: Object.fromEntries(
      ["writer", "voice", "listener"].map((id) => [id, own({ id })]),
    ),
    downloads,
    layouts: Object.fromEntries(
      Object.entries(layouts).map(([id, parts]) => [
        id,
        { parts, measured: true },
      ]),
    ),
    examples: [],
    authenticated: true,
  });
  const plan = (q) => {
    const c = q.card;
    const loaded = own(c);
    const staged = c.family === "tts";
    const settings =
      c.family === "llm"
        ? {
            preset: q.preset,
            context_length: q.context_length ?? 8192,
            concurrency: q.concurrency ?? 4,
          }
        : {
            preset: q.preset,
            ...(q.concurrency ? { concurrency: q.concurrency } : {}),
          };
    const kv = (settings.concurrency ?? 16) * 0.5 * GIB;
    const required = Math.round(loaded * 1.15 + kv + 16 * GIB);
    const candidates = Object.entries(world.peers)
      .filter(([, n]) => n.online)
      .flatMap(([node, n]) =>
        n.hardware.gpus.map((g) => {
          const held = Object.entries(n.workers)
            .filter(
              ([id, w]) =>
                !["failed", "stopped"].includes(w.state) &&
                w.gpus.includes(g.index) &&
                id !== q.alias,
            )
            .map(([id]) => id);
          const available =
            (n.hardware.unified ? n.hardware.available_mib : g.free_mib) *
            1024 ** 2;
          const errors = held.length ? [`In use by ${held[0]}.`] : [];
          const short =
            !held.length && n.hardware.unified && required > available
              ? "This model’s files take more memory than this machine has."
              : "";
          if (!n.hardware.unified && loaded > available)
            errors.push("Available memory cannot fit the target checkpoint.");
          return {
            node,
            gpus: [g.index],
            held_by: held,
            errors,
            warnings: [],
            short,
            fits: errors.length || short ? "no" : "yes",
            available,
            memory_pool: n.hardware.unified ? "shared memory" : "per GPU",
            weights: loaded,
            adapters: 0,
            draft: 0,
            kv,
            required,
            minimum: loaded,
            loaded,
            complete: true,
            download: loaded,
            remaining:
              (node === me && ["writer", "voice"].includes(c.id)) ||
              world.stored[node]?.includes(c.id)
                ? 0
                : loaded,
            ...(c.id === "voice" && node === me
              ? { measured: 41 * GIB, startup_ms: 150000 }
              : {}),
          };
        }),
      );
    // A model split over machines with the same GPU takes an equal share of each.
    const share = (members, gpus) => {
      const kinds = new Set(
        members.map((id) => world.peers[id].hardware.gpus[0].name),
      );
      const each = members.map((id) => {
        const n = world.peers[id];
        const held = Object.entries(n.workers)
          .filter(([, w]) => !["failed", "stopped"].includes(w.state))
          .map(([name]) => `In use by ${name}.`);
        const available = n.hardware.available_mib * 1024 ** 2;
        return { id, held, available };
      });
      const some = members.length;
      const need = Math.round((loaded * 1.15 + kv) / some + 16 * GIB);
      const free = Math.min(...each.map((e) => e.available));
      const errors = each.flatMap((e) => e.held);
      if (kinds.size > 1)
        errors.push("Choose machines with the same kind of GPU.");
      const fetches = Object.fromEntries(
        members.map((id) => [
          id,
          world.stored[id]?.includes(c.id) ? 0 : loaded,
        ]),
      );
      return {
        node: members[0],
        members,
        gpus,
        held_by: [],
        errors,
        warnings: [],
        short: need > free ? "Its share of this model needs more memory." : "",
        fits: errors.length || need > free ? "no" : "yes",
        available: free,
        memory_pool: "shared memory",
        weights: loaded / some,
        adapters: 0,
        draft: 0,
        kv: kv / some,
        required: need,
        minimum: loaded / some,
        loaded: loaded / some,
        complete: true,
        download: loaded,
        fetches,
        remaining: Math.max(...Object.values(fetches)),
      };
    };
    const twins = Object.entries(world.peers)
      .filter(([, n]) => n.online && n.hardware.unified)
      .map(([id]) => id);
    if (twins.length > 1 && c.family === "llm")
      candidates.push(share(twins, [0]));
    const good = candidates
      .filter((x) => x.fits === "yes")
      // One machine is suggested before several.
      .sort((a, b) => !!a.members - !!b.members || b.available - a.available);
    return {
      card: c,
      settings,
      budget: candidates[0],
      candidates,
      recommendation: good[0] ?? null,
      selected: q.members
        ? share(q.members, q.gpus)
        : (candidates.find(
            (x) =>
              !x.members &&
              x.node === q.node &&
              x.gpus.join() === (q.gpus ?? []).join(),
          ) ?? null),
      usual_requests: staged ? 16 : 0,
    };
  };
  const history = ({ node, minutes }) => ({
    points: Array.from({ length: minutes * 4 }, (_, i) => ({
      at: Date.now() - (minutes * 4 - i) * 15000,
      gpus: [],
      unified: true,
      ram_mib: 124000,
      available_mib: 60000,
      active: i % 3,
      requests_per_second: 0.5,
      tokens_per_second: 20 + (i % 7),
      ttft_ms: 180,
      models: Object.fromEntries(
        Object.keys(world.peers[node]?.workers ?? {}).map((id) => [
          id,
          {
            requests_per_second: 0.5,
            tokens_per_second: 20 + (i % 7),
            failed_requests: 0,
            ttft_ms: 180,
          },
        ]),
      ),
    })),
  });
  const real = ipcMain._invokeHandlers.get("operator");
  ipcMain.removeHandler("operator");
  ipcMain.handle("operator", async (event, method, data = {}) => {
    if (!["status", "progress"].includes(method))
      world.asked.push({ method, ...data });
    if (method === "status")
      // The daemon's own answer, with other machines in it.
      return {
        ...(await real(event, method, data)),
        id: me,
        coordinator: me,
        peers: world.peers,
      };
    if (method === "progress") return world.progress;
    if (method === "plan") {
      if (world.broken) throw Error(world.broken);
      return plan(data);
    }
    if (method === "huggingface")
      return data.query
        ? {
            results: [
              {
                repo: "org/quiet-GGUF",
                task: "text-generation",
                downloads: 1200,
                tags: ["gguf"],
              },
            ],
          }
        : hub;
    if (method === "intelligence")
      return data.action === "history" ? history(data) : { records: [] };
    if (method === "worker" && data.action === "deploy") {
      world.peers[data.node].workers[data.id] = {
        ...data,
        state: "provisioning",
        active: 0,
        capacity: 4,
        managed: true,
      };
      return {};
    }
    if (method === "group") {
      const group = "group_" + world.asked.length;
      data.members.forEach((node, rank) => {
        const own = world.peers[node].workers;
        own[data.id] =
          data.action === "deploy"
            ? {
                ...data,
                rank,
                nodes: data.members.length,
                group_id: group,
                state: "provisioning",
                active: 0,
                capacity: 4,
                managed: true,
              }
            : { ...own[data.id], state: "stopped" };
      });
      return { id: group, members: data.members, state: "provisioning" };
    }
    if (method === "cards") {
      const at = cards.findIndex((c) => c.id === data.id);
      if (data.action === "downloads")
        return {
          jobs: world.jobs,
          total: 2e12,
          free: 9e11,
          active: "",
          cached: 9e10,
        };
      if (data.action === "resolve") return resolve(cards[at]);
      if (data.action === "layout")
        return data.card.gguf
          ? {
              parts: [{ role: "main", bytes: own(data.card), files: 1 }],
              measured: false,
              unloaded: [
                { file: "mmproj-F16.gguf", role: "vision", bytes: 0.9e9 },
              ],
            }
          : { parts: [], measured: false };
      if (data.action === "layouts") return { layouts: {} };
      if (data.action === "save") {
        if (at < 0) cards.push({ adapters: [], ...data.card });
        else cards[at] = data.card;
        // Another GGUF file is read afresh.
        if (data.card.gguf) delete layouts[data.id];
      }
      return catalog();
    }
    if (/^worker-/.test(method)) return {};
    if (method === "engine") {
      if (data.action !== "install") return [];
      if (world.broken) throw Error(world.broken);
      world.peers[data.node].engine.job = {
        version: data.version,
        state: "installing",
        started_at: Date.now() - 240000,
      };
      return {};
    }
    return real(event, method, data);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mc-models-"));
  fs.chmodSync(home, 0o700);
  const port = await freePort();
  const config = path.join(home, "desktop.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      port,
      peer_port: await freePort(),
      peer_bind: "127.0.0.1",
      fake: true,
    }),
  );
  const daemon = spawn(
    path.join(__dirname, "../build/mindclusterd"),
    ["--data", home, "--config", config],
    { env: { ...process.env, MINDCLUSTER_HOME: home }, stdio: "ignore" },
  );
  let app, settings;
  try {
    for (let i = 0; ; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (up) break;
      assert(i < 100, "The daemon didn't start");
      await sleep(100);
    }
    const flags = process.env.MC_HEADLESS ? ["--ozone-platform=headless"] : [];
    app = await electron.launch({
      ...(process.env.MC_EXECUTABLE
        ? { executablePath: process.env.MC_EXECUTABLE, args: flags }
        : { args: [__dirname, ...flags] }),
      env: { ...process.env, MINDCLUSTER_HOME: home },
    });
    settings = await app.evaluate(({ app }) => app.getPath("userData"));
    const p = await app.firstWindow();
    p.setDefaultTimeout(8000);
    const errors = [];
    p.on("pageerror", (e) => {
      console.error(e);
      errors.push(e);
    });
    await p.getByRole("heading", { name: "Studios", exact: true }).waitFor();
    await app.evaluate(standIn, {
      cards,
      layouts,
      gguf,
      hub,
      me: ME,
      peers: {
        [ME]: spark(110000, { local: true }),
      },
    });
    const world = (change, value) =>
      app.evaluate(
        (_, [change, value]) =>
          new Function("world", "value", change)(globalThis.world, value),
        [change, value],
      );
    const asked = (method, action) =>
      app.evaluate(
        (_, [method, action]) =>
          globalThis.world.asked.filter(
            (a) => a.method === method && (!action || a.action === action),
          ),
        [method, action],
      );
    const until = async (check, what) => {
      for (let i = 0; i < 80; i++) {
        if (await check()) return;
        await p.waitForTimeout(50);
      }
      assert.fail(what);
    };
    const nav = (name) =>
      p
        .getByRole("navigation", { name: "Main", exact: true })
        .getByRole("button", { name: new RegExp("^" + name) })
        .click();
    const button = (name) => p.getByRole("button", { name, exact: true });
    const flow = p.locator(".flow");
    const block = (name) => flow.getByRole("button", { name });
    const verdict = p.locator(".verdict");
    const says = (text) => verdict.filter({ hasText: text }).waitFor();
    // Pictures to look at, when a folder for them is given: both themes, at the window's
    // usual and smallest sizes.
    const shoot = async (name) => {
      const shots = process.env.MC_SHOTS;
      if (!shots) return;
      const theme = (value) =>
        p.evaluate((value) => {
          const { dataset } = document.documentElement;
          const before = dataset.theme;
          dataset.theme = value;
          return before;
        }, value);
      const before = await theme("light");
      for (const value of ["light", "dark"])
        for (const [width, height] of [
          [1330, 860],
          [980, 680],
        ]) {
          await theme(value);
          await p.setViewportSize({ width, height });
          await sleep(150);
          await p.screenshot({
            path: path.join(shots, `${name}-${value}-${width}.png`),
          });
        }
      await theme(before);
      await p.setViewportSize({ width: 1330, height: 860 });
    };
    const tile = (name) =>
      p.locator(".tile").getByRole("button", { name, exact: true });
    const tiles = () => p.locator(".tile .tile-open").allTextContents();

    // One machine. Models come grouped by type, built-in ones too.
    await nav("Models");
    await p.getByRole("region", { name: "Speech and sound" }).waitFor();
    assert.deepEqual(
      (
        await p
          .getByRole("region", { name: "Speech and sound" })
          .locator(".tile-open")
          .allTextContents()
      ).sort(),
      ["Listener", "Voice 4B"],
    );
    const all = (await tiles()).length;
    assert(all > cards.length, "Built-in models have no tiles");
    await p.getByRole("searchbox", { name: "Search models" }).fill("paint");
    await until(async () => (await tiles()).join() === "Painter", "Search");
    await p.getByRole("searchbox", { name: "Search models" }).fill("");
    await p
      .getByRole("combobox", { name: "Type", exact: true })
      .selectOption("search");
    await until(async () => (await tiles()).join() === "Finder", "Type filter");
    await p
      .getByRole("combobox", { name: "Type", exact: true })
      .selectOption("");
    await until(async () => (await tiles()).length === all, "All types");
    // Disk space by type, and the files no model uses.
    const disk = p.getByRole("region", { name: "Disk", exact: true });
    await disk.getByText("Downloaded files", { exact: false }).click();
    await disk.getByText("Only files no model uses").click();
    assert.equal(await disk.locator("tbody tr").count(), 1);
    await disk
      .getByRole("button", { name: /^Remove org\/forgotten/ })
      .waitFor();

    // A GGUF model shows what SGLang leaves out, and another quality is one click.
    await button("Quiet 24B").click();
    await p.getByRole("heading", { name: "Files", exact: true }).waitFor();
    await block(/^Model Q4_K_M/).click();
    const quality = p.getByRole("group", { name: "GGUF file" });
    await quality.getByRole("radio", { name: /^Q8_0/ }).check();
    await until(
      async () =>
        (await asked("cards", "save")).at(-1)?.card.gguf === "quiet-Q8_0.gguf",
      "The GGUF file wasn’t saved",
    );
    await block(/^Model Q8_0 25\.1 GB/).waitFor();
    await block(/^mmproj F16.*Not loaded/).click();
    await p
      .getByText("SGLang doesn’t load mmproj files", { exact: false })
      .waitFor();

    // A draft attaches from the model, and its picture shows it.
    await nav("Models");
    await button("Writer 27B").click();
    await block(/^Vision encoder/).waitFor();
    await block(/^Draft layers/).waitFor();
    await block("Add a draft model").click();
    await p
      .getByRole("combobox", { name: "Speculative draft", exact: true })
      .selectOption("card:sprint");
    await block(/^EAGLE-3 draft/).waitFor();
    await p
      .getByRole("combobox", { name: "Speculative draft", exact: true })
      .selectOption("");
    await block("Add a draft model").waitFor();

    // Deploy: whether it fits is checked by itself, again after each change, and what
    // was checked is what is deployed.
    await nav("Models");
    await button("Voice 4B").click();
    const deploy = p
      .getByRole("region", { name: "Deployments" })
      .getByRole("button", { name: "Deploy", exact: true });
    await deploy.click();
    await p.getByRole("heading", { name: "Deploy Voice 4B" }).waitFor();
    await says("Fits on aaaa1111, GPU 0");
    await says("Everything is downloaded. The last start took 3 minutes.");
    await p.getByText("Needs 41 GiB, measured on this machine").waitFor();
    await p.getByText("This model’s own limit is 16.").waitFor();
    const plans = (await asked("plan")).length;
    await button("One fewer").click();
    await until(
      async () => (await asked("plan")).at(-1).concurrency === 15,
      "Fewer requests at once weren’t checked",
    );
    assert((await asked("plan")).length > plans);
    await says("Fits on aaaa1111");
    await p
      .locator(".deploy-acts")
      .getByRole("button", { name: "Deploy" })
      .click();
    const [sent] = await asked("worker", "deploy");
    assert.deepEqual(sent.tuning, { preset: "latency", concurrency: 15 });
    assert.equal(sent.sglang_version, "0.3.0");
    assert.deepEqual(sent.card.parts, {});
    assert.deepEqual([sent.node, sent.gpus, sent.id], [ME, [0], "voice"]);
    await says("Provisioning on aaaa1111, GPU 0");
    // Its progress spins, except for someone who asked for less motion.
    const spinning = () =>
      p.evaluate(
        () =>
          document
            .getAnimations()
            .filter((a) => a.effect.getTiming().iterations === Infinity).length,
      );
    assert((await spinning()) > 0);
    await p.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await spinning(), 0);
    await p.emulateMedia({ reducedMotion: null });
    // The name and GPU stay what was sent, though the machine has a voice now.
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "voice",
    );
    await world(`world.peers["${ME}"].workers.voice.state = "starting"`);
    await p.locator(".step.now", { hasText: "Load" }).waitFor();
    await flow.getByText("Loading", { exact: true }).waitFor();
    // A launch that fails says why, and can be tried again with other settings.
    await world(
      `Object.assign(world.peers["${ME}"].workers.voice, { state: "failed", error: "Not enough memory" })`,
    );
    await p.waitForTimeout(2000);
    await says("It didn’t start on aaaa1111");
    await says("Not enough memory.");
    await button("Deploy again").click();
    await says("Provisioning on aaaa1111, GPU 0");
    await world(
      `Object.assign(world.peers["${ME}"].workers.voice, { state: "ready", chat_capable: true, card: value })`,
      { ...cards.find((c) => c.id === "voice"), parts: {} },
    );
    await says("voice is ready on aaaa1111");
    await button("Try it").waitFor();
    await button("View deployment").click();
    await p
      .getByRole("figure", { name: /^Speed/ })
      .or(p.locator(".chart"))
      .first()
      .waitFor();
    assert.equal(await p.locator(".chart").count(), 3);
    await button("Show as table").click();
    await p.getByRole("table").first().waitFor();

    // One unloaded for another model loads again when it's used, unless it's kept off.
    const voice = (change) =>
      world(`Object.assign(world.peers["${ME}"].workers.voice, value)`, change);
    await voice({ state: "stopped", wakeable: true });
    await p.getByText("Loads when a request names it.").waitFor();
    await button("Keep off").click();
    await until(
      async () => (await asked("worker", "stop")).at(-1)?.id === "voice",
      "Keep off asks for nothing",
    );
    await voice({ wakeable: false, stopped_on: BENCH });
    await p.getByText("Requests don’t load this copy either").waitFor();
    await voice({ stopped_by_hand: true, stopped_on: ME });
    await p.getByText("Requests don’t load it until someone starts").waitFor();
    assert.equal(await button("Keep off").count(), 0);
    // Its scaling policy still starts it.
    await voice({ wakeable: true });
    await p.getByText("Its scaling policy starts it").waitFor();
    assert.equal(await button("Keep off").count(), 0);
    await voice({ state: "ready", wakeable: false, stopped_by_hand: false });

    // With its only GPU taken, nothing else can deploy.
    await nav("Models");
    await p
      .getByRole("region", { name: "Running now" })
      .getByRole("button", { name: "Voice 4B" })
      .waitFor();
    await button("Writer 27B").click();
    await deploy.click();
    await says("No GPU is free");
    const go = p
      .locator(".deploy-acts")
      .getByRole("button", { name: "Deploy" });
    assert(await go.isDisabled());

    // Three machines, one of them away.
    await world(`Object.assign(world.peers, value)`, {
      [BENCH]: spark(112000, { reply_ms: 0.8 }),
      [TOWER]: {
        ...spark(0, { reply_ms: 3.2 }),
        hardware: {
          ram_mib: 64000,
          available_mib: 50000,
          native: { cuda: "13.0" },
          gpus: [0, 1].map((index) => ({
            index,
            name: "NVIDIA GeForce RTX 5090",
            total_mib: 32607,
            free_mib: 31800,
          })),
        },
      },
    });
    const gpu = (peer, index = 0) =>
      p
        .getByRole("region", { name: "Peer " + peer.slice(0, 8) })
        .getByRole("button", { name: new RegExp("^GPU " + index) });
    await gpu(BENCH).waitFor();
    assert(await gpu(ME).isDisabled());
    await gpu(ME).getByText("In use by voice").waitFor();
    await p.getByText("RDMA", { exact: true }).waitFor();
    await p.getByText("0.8 ms", { exact: true }).waitFor();
    // Nothing was picked, so it takes the machine that fits. The keyboard can change it.
    const picked = async (on) => {
      await until(
        async () => (await gpu(BENCH).getAttribute("aria-pressed")) === on,
        `The GPU's pressed state isn't ${on}`,
      );
    };
    await picked("true");
    await gpu(BENCH).focus();
    await p.keyboard.press("Space");
    await picked("false");
    await says("Choose a free GPU");
    assert(await go.isDisabled());
    await p.keyboard.press("Space");
    await picked("true");
    await says("Fits on bbbb1111, GPU 0");
    await says("Downloads 55.9 GB first.");
    await gpu(TOWER)
      .getByText(/^Too small/)
      .waitFor();
    await gpu(TOWER).click();
    await says("It can’t run on cccc1111, GPU 0");
    assert(await go.isDisabled());
    await button("Use bbbb1111, GPU 0").click();
    await says("Fits on bbbb1111, GPU 0");
    await go.click();
    await until(
      async () => (await asked("worker", "deploy")).at(-1).node === BENCH,
      "It deployed somewhere else",
    );
    await button("Keep going in the background").click();
    await p.getByRole("heading", { name: "Deployments" }).waitFor();

    // A download says which machine its files come from.
    await world(
      `world.jobs = [{ key: "one", card_id: "other", name: "Lent 8B", repo: "org/lent", state: "downloading", error: "", bytes: 3e9, total: 9e9, from: "${BENCH}" }]`,
    );
    await nav("Models");
    await p.getByText("3.0 GB of 9.0 GB from bbbb1111").waitFor();
    await world(`world.jobs = []`);

    // A model bigger than every machine, and settings the daemon refuses.
    await world(`delete world.peers["${BENCH}"].workers.writer`);
    await nav("Models");
    await button("Giant 400B").click();
    await deploy.click();
    await says("Not enough memory on bbbb1111, GPU 0");
    assert(await go.isDisabled());
    await world(
      `world.broken = "Checkpoint supports up to 4096 context tokens"`,
    );
    await p.getByRole("combobox", { name: "Goal" }).selectOption("memory");
    await says("It can’t be deployed yet");
    await says("Checkpoint supports up to 4096 context tokens");
    await world(`world.broken = ""`);
    await button("Check again").click();
    await says("Not enough memory");

    // A model too big for one machine is split between two with the same GPU, without
    // being asked. It can be put on one, or on other machines, from the map.
    await world(
      `delete world.peers["${ME}"].workers.voice; world.stored["${BENCH}"] = ["wide"]`,
    );
    await nav("Models");
    await tile("Voice 4B").click();
    await deploy.click();
    await says("Fits on ");
    const across = p.getByRole("checkbox", { name: /^Split the model across/ });
    assert.equal(await across.count(), 0, "A voice model offers to be split");
    await nav("Models");
    await tile("Wide 150B").click();
    await deploy.click();
    await says("Fits across aaaa1111 and bbbb1111");
    await says("aaaa1111 downloads 150.0 GB first.");
    // The other machine has it. One with an older version can't send it.
    const lent = "bbbb1111 has the files, so they come from there unless";
    assert(!(await verdict.innerText()).includes(lent));
    await world(
      `world.peers["${BENCH}"].lends = { port: 9092, bind: "0.0.0.0" }`,
    );
    await says(lent);
    assert(await across.isChecked());
    await p.getByRole("heading", { name: "Memory on each machine" }).waitFor();
    await gpu(ME)
      .getByText(/^Its share fits/)
      .waitFor();
    await gpu(TOWER).getByText("A different GPU").waitFor();
    assert(await gpu(TOWER).isDisabled());
    await shoot("split");
    await across.uncheck();
    await says("Not enough memory on aaaa1111, GPU 0");
    await button("Split across aaaa1111 and bbbb1111").click();
    await says("Fits across aaaa1111 and bbbb1111");
    await gpu(BENCH).click();
    await says("Not enough memory on aaaa1111, GPU 0");
    assert(!(await across.isChecked()));
    await across.check();
    await says("Fits across aaaa1111 and bbbb1111");
    await picked("true");
    await p.getByText("More settings").click();
    await p.getByLabel("Pipeline stages").fill("2");
    await until(async () => {
      const { members, gpus, pp } = (await asked("plan")).at(-1);
      return (
        members?.join() === [ME, BENCH].join() && gpus[0] === 0 && pp === 2
      );
    }, "The split wasn’t checked as it was set");
    await p.getByLabel("Pipeline stages").fill("1");
    await p.getByLabel("Meeting address on aaaa1111").fill("nowhere");
    await says("Change the meeting address");
    await p.getByLabel("Meeting address on aaaa1111").fill("");
    await says("Fits across aaaa1111 and bbbb1111");
    await go.click();
    await says("Provisioning on aaaa1111 and bbbb1111");
    const [split] = await asked("group", "deploy");
    assert.deepEqual(
      [split.members, split.gpus, split.pp, split.id, split.card.id],
      [[ME, BENCH], [0], 1, "wide", "wide"],
    );
    assert(!("rendezvous" in split) && !("node" in split));
    // One machine waits for the other, then both load.
    const state = (node, changes) =>
      world(
        `Object.assign(world.peers["${node}"].workers.wide, value)`,
        changes,
      );
    await state(BENCH, { state: "waiting" });
    await says("Waiting for aaaa1111");
    await says("bbbb1111 is ready to load.");
    await shoot("split-waiting");
    await state(ME, { state: "updating" });
    await state(BENCH, { state: "updating" });
    await says("Loading on aaaa1111 and bbbb1111");
    await p.locator(".step.now", { hasText: "Load" }).waitFor();
    // The machine that failed is named, not the one that stopped with it.
    const because = "The part on bbbb1111 didn’t start. No space left";
    await state(BENCH, { state: "failed", error: "No space left" });
    await state(ME, { state: "failed", error: because });
    await p.waitForTimeout(2000);
    await says("It didn’t start on bbbb1111");
    await says("No space left. Change the settings or deploy again.");
    await button("Back").click();
    const notices = p.locator(".fail", { hasText: "It didn’t start on" });
    await notices.waitFor();
    assert.equal(await notices.count(), 1);
    // One model failed, though both of its machines say so.
    await p.getByText("1 failed", { exact: true }).waitFor();
    await notices.scrollIntoViewIfNeeded();
    await shoot("split-failed");
    // Deploying again opens the same split.
    await button("Deploy again").click();
    await p.getByRole("heading", { name: "Change wide" }).waitFor();
    await says("Fits across aaaa1111 and bbbb1111");
    await go.click();
    await says("Provisioning on aaaa1111 and bbbb1111");
    // It can be stopped while its machines get ready.
    await nav("Models");
    const row = p.locator(".live", { hasText: "Wide 150B" });
    await row
      .getByText("Provisioning on aaaa1111 and bbbb1111, GPU 0 on each")
      .waitFor();
    await row.getByRole("button", { name: "Stop" }).click();
    await until(
      async () => (await asked("group", "stop")).length === 1,
      "The split wasn’t stopped",
    );
    await tile("Wide 150B").click();
    await button("Deploy again").click();
    await go.click();
    await state(BENCH, { state: "member" });
    await state(ME, { state: "ready", chat_capable: true });
    await says("wide is ready on aaaa1111 and bbbb1111");
    await button("View deployment").click();
    const rows = p.locator(".deployment");
    await rows.getByText("aaaa1111 and bbbb1111", { exact: true }).waitFor();
    assert.equal(await rows.count(), 1);
    await shoot("split-ready");
    // One that fails after it was running stopped. The part that only followed it isn’t
    // blamed.
    await state(BENCH, { state: "failed", ran: true, error: "SGLang exited" });
    await state(ME, {
      state: "failed",
      ran: true,
      error: "The part on bbbb1111 stopped.",
    });
    const fell = p.locator(".fail", { hasText: "It stopped on bbbb1111" });
    await fell.waitFor();
    assert.equal(await fell.count(), 1);
    await fell.getByText("SGLang exited").waitFor();
    assert.equal(await p.getByText("It stopped on aaaa1111").count(), 0);
    await nav("Models");
    await p
      .locator(".tile", { hasText: "Wide 150B" })
      .getByText("Stopped unexpectedly")
      .waitFor();
    // Its first load isn’t an update.
    await state(ME, { state: "updating", ran: false, error: "" });
    await state(BENCH, { state: "updating", ran: false, error: "" });
    await nav("Cluster");
    await p.getByText("Loading", { exact: true }).first().waitFor();
    assert.equal(await p.getByText("Updating", { exact: true }).count(), 0);
    await world(
      `for (const n of Object.values(world.peers)) delete n.workers.wide`,
    );
    // A built-in model splits the same way, once its revision is a commit.
    await nav("Models");
    await tile("GPT-OSS 120B").click();
    await deploy.click();
    await says("Fits on ");
    await across.check();
    await says("Splitting a model needs an exact revision");
    assert(await go.isDisabled());
    await p.locator("summary", { hasText: "More settings" }).click();
    await p.getByLabel("Model revision").fill(sha("e"));
    await says("Fits across aaaa1111 and bbbb1111");
    await says("Each machine downloads 65.5 GB first.");
    await go.click();
    await says("Provisioning on aaaa1111 and bbbb1111");
    const builtin = (await asked("group", "deploy")).at(-1);
    assert.deepEqual(
      [builtin.members, builtin.profile, builtin.revision, builtin.card],
      [[ME, BENCH], "gpt-oss", sha("e"), undefined],
    );
    await world(
      `for (const n of Object.values(world.peers)) delete n.workers["gpt-oss"]`,
    );

    // Cluster: the same map. A free GPU leads to Models, which keeps it in mind.
    await world(`world.peers["${TOWER}"].online = false`);
    await nav("Cluster");
    await p
      .getByText("Two of three peers are online", { exact: false })
      .waitFor();
    await p.getByText("Saved changes sync when this peer returns.").waitFor();
    await until(
      async () => (await p.locator(".figures .spark path").count()) === 4,
      "The figures have no lines",
    );
    // SGLang: what each machine has, and a button that updates it from here. A machine
    // that doesn’t say runs an older MindCluster.
    const sglang = p.getByRole("region", { name: "SGLang", exact: true });
    assert.equal(await sglang.count(), 0);
    const engine = (extra) => ({
      version: "1.0.0",
      installed: [{ engine: "sglang", version: "1.0.0" }],
      releases: ["1.0.0", "1.0.1"],
      update: "1.0.1",
      unsupported: null,
      latest: "1.0.1",
      published: "2026-12-19",
      checked_at: Date.now() - 3 * 3600000,
      job: null,
      checking: false,
      ...extra,
    });
    const has = (id, value) =>
      world(`world.peers["${id}"].engine = value`, value);
    const updated = engine({
      version: "1.0.1",
      installed: [
        { engine: "sglang", version: "1.0.1" },
        { engine: "sglang", version: "1.0.0" },
      ],
      update: null,
    });
    const badge = p.getByRole("navigation").getByText("SGLang update");
    await has(ME, engine());
    await has(BENCH, engine());
    await sglang.getByText("checked 3 h ago", { exact: false }).waitFor();
    await badge.waitFor();
    const machine = (name) =>
      sglang.getByRole("row", { name: "SGLang on " + name, exact: true });
    await machine("aaaa1111").getByText("1.0.1 is available").waitFor();
    await machine("cccc1111").getByText("Offline", { exact: false }).waitFor();
    await sglang.scrollIntoViewIfNeeded();
    await shoot("engine-update");
    await button("Update SGLang on bbbb1111").click();
    await machine("bbbb1111")
      .getByText("Installing 1.0.1, 4 min so far")
      .waitFor();
    const request = (await asked("engine", "install")).at(-1);
    assert.deepEqual([request.node, request.version], [BENCH, "1.0.1"]);
    assert.equal(await button("Update SGLang on bbbb1111").count(), 0);
    await has(
      BENCH,
      engine({
        job: { version: "1.0.1", state: "failed", error: "No space left." },
      }),
    );
    await machine("bbbb1111")
      .getByText("1.0.1 wasn’t installed. No space left.")
      .waitFor();
    assert.equal(
      await button("Update SGLang on bbbb1111").textContent(),
      "Try again",
    );
    // Both at once. One that refuses says why.
    await world(`world.broken = "This machine is already installing SGLang"`);
    await button("Update 2 machines").click();
    await sglang
      .getByText("aaaa1111: This machine is already installing SGLang")
      .waitFor();
    await world(`world.broken = ""`);
    await button("Update 2 machines").click();
    await machine("aaaa1111")
      .getByText("Installing 1.0.1", { exact: false })
      .waitFor();
    await until(async () => (await badge.count()) === 0, "The badge stays");
    // Once a machine has it, new deployments there use it, and a model that runs the
    // old one can be deployed again with the new one.
    await world(
      `world.peers["${ME}"].workers.writer = {
        ...value, state: "ready", managed: true, runtime: "native", port: 30000,
        profile: "card", sglang_version: "1.0.0", gpus: [0], active: 0, capacity: 4,
      }`,
      { card: { ...cards[0], parts: {} } },
    );
    await has(ME, { ...updated, unsupported: "1.0.2", latest: "1.0.2" });
    await has(BENCH, engine());
    await machine("aaaa1111")
      .getByText("The newest this MindCluster")
      .waitFor();
    await sglang
      .getByText("SGLang 1.0.2 was released on 19 Dec 2026", { exact: false })
      .waitFor();
    await shoot("engine-behind");
    await button("Deploy writer with SGLang 1.0.1").click();
    await p.getByText("SGLang 1.0.1, port 30000").waitFor();
    // Changing the settings of one that failed starts from what it was tried with, not
    // from what a new deployment there would get.
    await world(
      `Object.assign(world.peers["${ME}"].workers.writer, {
        state: "failed", error: "SGLang exited", capacity: 3,
        tuning: { preset: "latency", context_length: 6144, concurrency: 3 },
      })`,
    );
    await nav("Models");
    await tile("Writer 27B").click();
    // One that runs has this button too, so wait for the failure to show.
    await p.getByText("SGLang exited").first().waitFor();
    await button("Change settings").first().click();
    await p.getByText("SGLang 1.0.0, port 30000").waitFor();
    await p.locator("summary", { hasText: "More settings" }).click();
    assert.equal(await p.getByLabel("SGLang version").inputValue(), "1.0.0");
    assert.equal(await p.getByLabel("Context length").inputValue(), "6144");
    assert.equal(await p.locator("#requests").inputValue(), "3");
    // Elsewhere, Deploy starts with the version that machine has, and says when it
    // would install another first.
    await nav("Models");
    await tile("Finder").click();
    await deploy.click();
    await says("Fits on bbbb1111, GPU 0");
    await p.locator("summary", { hasText: "More settings" }).click();
    const release = p.getByLabel("SGLang version");
    assert.equal(await release.inputValue(), "1.0.0");
    await release.fill("1.0.1");
    await p
      .getByText("bbbb1111 will install it first", { exact: false })
      .waitFor();
    await world(
      `for (const n of Object.values(world.peers)) {
        delete n.workers.writer;
        delete n.engine;
      }`,
    );
    await nav("Cluster");
    await button("Deploy a model to GPU 0 on bbbb1111").click();
    await p.getByText("Pick a model to deploy on bbbb1111, GPU 0.").waitFor();
    await p.locator(".tile", { hasText: "Finder" }).hover();
    await button("Deploy Finder").click();
    await says("Fits on bbbb1111, GPU 0");

    // Add a model: the same picture picks the file, with the largest that fits marked.
    await nav("Models");
    await button("Add a model").click();
    await p.getByLabel("Search Hugging Face").fill("quiet");
    await p.keyboard.press("Enter");
    await p.getByRole("button", { name: /^org\/quiet-GGUF/ }).click();
    await quality.getByRole("radio", { name: /^Q8_0 ?Best fit/ }).waitFor();
    await quality.getByRole("radio", { name: /^Q2_K/ }).check();
    await p.getByLabel("Name in your library").fill("Quiet again");
    await says(/^Fits on bbbb1111, GPU 0 with \d+ GiB, an estimate/);
    await button("Add and get 8.9 GB").click();
    await p.getByRole("heading", { name: "Files", exact: true }).waitFor();
    const { card: saved } = (await asked("cards", "save")).at(-1);
    assert.equal(saved.name, "Quiet again");
    assert.equal(saved.gguf, "quiet-Q2_K.gguf");
    assert.equal(saved.revision, sha("c"));
    assert.deepEqual(saved.tokenizer, {
      repo: "org/quiet",
      revision: sha("c"),
    });
    assert.equal((await asked("cards", "start-download")).at(-1).id, saved.id);

    assert.deepEqual(errors, []);
    console.log("Models and Deploy acceptance passed");
  } finally {
    await app?.close();
    daemon.kill("SIGTERM");
    await new Promise((resolve) =>
      daemon.exitCode === null ? daemon.on("exit", resolve) : resolve(),
    );
    fs.rmSync(home, { recursive: true, force: true });
    // Only the settings folder this data folder got, never the default one.
    if (settings && /-[0-9a-f]{8}$/.test(settings))
      fs.rmSync(settings, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
