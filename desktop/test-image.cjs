// The Image studio end to end: its own daemon with stand-in image workers and
// the app. Needs the daemon built in ../build.
// Run: node test-image.cjs (set MC_HEADLESS=1 on a host without a display)
const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

// A PNG of one colour with a lighter diagonal band, so the canvas shows an image
// and its orientation.
function png(width, height, [r, g, b]) {
  const row = 1 + width * 3;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const band = Math.abs(x / width - y / height) < 0.08 ? 60 : 0;
      raw.set([r + band, g + band, b + band], y * row + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(
      zlib.crc32(out.subarray(4, 8 + data.length)),
      8 + data.length,
    );
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const pngSize = (bytes) => [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
const COLOURS = [
  [70, 110, 160],
  [150, 90, 60],
  [80, 130, 90],
  [120, 80, 140],
];

// The parts of a multipart form, with each file's bytes.
function parts(req, body) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(
    req.headers["content-type"],
  );
  const marker = `--${boundary[1] ?? boundary[2]}`;
  return body
    .toString("latin1")
    .split(marker)
    .slice(1, -1)
    .map((part) => {
      const split = part.indexOf("\r\n\r\n");
      const head = part.slice(0, split);
      const content = part.slice(split + 4, -2);
      return {
        name: /name="([^"]*)"/.exec(head)[1],
        file: /filename="([^"]*)"/.exec(head)?.[1],
        type: /Content-Type: (\S+)/i.exec(head)?.[1],
        data: Buffer.from(content, "latin1"),
      };
    });
}

// What the stand-in workers were asked.
const heard = { generations: [], edits: [] };
const worker = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    // As SGLang Diffusion answers, with the worker's own paths the gateway
    // takes out.
    const reply = (images) =>
      send(200, {
        created: 1,
        data: images.map((image) => ({
          b64_json: image.toString("base64"),
          url: "file:///worker/output.png",
          file_path: "/worker/output.png",
        })),
        file_path: "/worker/output.png",
      });
    if (req.url === "/health") return send(200, {});
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      const asked = JSON.parse(body);
      heard.generations.push(asked);
      if (/refuse/i.test(asked.prompt))
        return send(400, { detail: "The model refused this prompt" });
      const images = Array.from({ length: asked.n ?? 1 }, (_, i) =>
        png(asked.width, asked.height, COLOURS[i % COLOURS.length]),
      );
      // Long enough to see the frame wait.
      setTimeout(() => reply(images), 700);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/images/edits") {
      const form = parts(req, body);
      const field = (name) =>
        form.find((p) => p.name === name)?.data.toString();
      const files = form.filter((p) => p.file !== undefined);
      const asked = {
        model: field("model"),
        prompt: field("prompt"),
        n: field("n"),
        size: field("size"),
        seed: field("seed"),
        steps: field("num_inference_steps"),
        response_format: field("response_format"),
        files: files.map((f) => [f.name, f.file, f.type, pngSize(f.data)]),
      };
      heard.edits.push(asked);
      // As in SGLang, the last image sets the shape when no size is asked for.
      const [width, height] = asked.size
        ? asked.size.split("x").map(Number)
        : pngSize(files[files.length - 1].data);
      const images = Array.from({ length: Number(asked.n ?? 1) }, () =>
        png(width, height, [180, 120, 70]),
      );
      setTimeout(() => reply(images), 400);
      return;
    }
    send(404, { error: { message: "Not found" } });
  });
});

const listen = (server) =>
  new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
  );
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mc-image-"));
  fs.chmodSync(home, 0o700);
  const url = `http://127.0.0.1:${await listen(worker)}`;
  const port = await freePort();
  const config = path.join(home, "desktop.json");
  const media = (id, media_kind, image) => ({
    id,
    family: "diffusion-media",
    media_kind,
    url,
    ...(image && { image_options: image }),
  });
  fs.writeFileSync(
    config,
    JSON.stringify({
      port,
      peer_port: await freePort(),
      peer_bind: "127.0.0.1",
      fake: true,
      workers: [
        // Each says which tasks its pipeline runs and its own defaults.
        media("painter", "image", {
          tasks: ["T2I"],
          steps: 4,
          guidance: 0,
          true_cfg: null,
          width: 1024,
          height: 1024,
        }),
        media("editor", "image", {
          tasks: ["I2I"],
          steps: 40,
          guidance: 1,
          true_cfg: 4,
          width: null,
          height: null,
        }),
        media("both", "image", { tasks: ["TI2I"], steps: 4, guidance: 1 }),
        // Video models belong to neither branch.
        media("movies", "video"),
      ],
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
    // Models are listed while the daemon still checks them, marked as loading.
    const key = fs.readFileSync(path.join(home, "app.key"), "utf8").trim();
    const models = ["painter", "editor", "both", "movies"];
    for (let i = 0; ; i++) {
      const reply = await fetch(
        `http://127.0.0.1:${port}/v1/models?lifecycle[]=active`,
        { headers: { Authorization: "Bearer " + key } },
      );
      const ready = (await reply.json()).data.map((m) => m.id);
      if (models.every((id) => ready.includes(id))) break;
      assert(i < 300, "The models didn't get ready");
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
    p.setDefaultTimeout(10000);
    await p.setViewportSize({ width: 1440, height: 900 });
    const errors = [];
    p.on("pageerror", (e) => errors.push(e));

    // Home opens the studio on the branch picked there.
    const map = p.getByRole("navigation", { name: "Studios", exact: true });
    await map.getByRole("button", { name: "Image", exact: true }).click();
    await map.getByRole("button", { name: "Create", exact: true }).click();
    await p.getByRole("heading", { name: "Image", exact: true }).waitFor();
    const branches = p.getByRole("navigation", { name: "Image branches" });
    const tab = (name) =>
      branches
        .getByRole("button", { name, exact: true })
        .getAttribute("aria-current");
    assert.equal(await tab("Create"), "page");
    // Home is lit in the sidebar while a studio is open.
    assert.equal(
      await p
        .getByRole("navigation", { name: "Main" })
        .getByRole("button", { name: "Home" })
        .getAttribute("aria-current"),
      "page",
    );

    // Each branch lists only the models that do its task.
    const rail = p.locator("form.image-rail:visible");
    const model = rail.getByRole("combobox", { name: "Model" });
    const options = () => model.locator("option");
    await options().first().waitFor({ state: "attached", timeout: 30000 });
    assert.deepEqual(await options().allTextContents(), ["both", "painter"]);
    await model.selectOption("painter");

    // The frame is the size that will come back, at the model's own area.
    const stage = p.locator(".image-stage:visible");
    const frameSize = stage.locator(".image-frame-size");
    assert.equal(await frameSize.textContent(), "1024 × 1024");
    await rail.getByRole("button", { name: "16:9", exact: true }).click();
    assert.equal(await frameSize.textContent(), "1360 × 768");
    assert.equal(await rail.getByLabel("Width").inputValue(), "1360");
    assert.equal(await rail.getByLabel("Height").inputValue(), "768");
    // With the shape kept, one side moves the other.
    await rail.getByLabel("Width").fill("1600");
    assert.equal(await rail.getByLabel("Height").inputValue(), "896");
    assert.equal(
      await rail
        .getByRole("button", { name: "16:9", exact: true })
        .getAttribute("aria-pressed"),
      "false",
    );
    await rail.getByRole("button", { name: "Keep the shape" }).click();
    await rail.getByLabel("Height").fill("512");
    assert.equal(await rail.getByLabel("Width").inputValue(), "1600");
    assert.equal(await frameSize.textContent(), "1600 × 512");
    await rail.getByRole("button", { name: "3:2", exact: true }).click();
    assert.equal(await frameSize.textContent(), "1248 × 832");

    // Settings under More show the model's defaults, and True CFG only for a
    // model that has one.
    await rail.getByText("More settings").click();
    assert.equal(
      await rail.getByLabel("Steps").getAttribute("placeholder"),
      "4",
    );
    assert.equal(await rail.getByLabel("True CFG").count(), 0);

    const create = rail.getByRole("button", { name: "Create", exact: true });
    assert.equal(await create.isDisabled(), true);
    await rail.getByLabel("Prompt").fill("A lighthouse on a basalt cliff");
    await rail.getByRole("button", { name: "2", exact: true }).click();
    await rail.getByRole("spinbutton", { name: "Seed" }).fill("42");
    await create.click();
    await stage.getByRole("status").getByText("Creating 2 images").waitFor();
    assert.equal(
      await stage.locator(".image-frame").getAttribute("data-busy"),
      "true",
    );
    const takes = p.locator(".image-takes:visible");
    await takes.getByRole("button").nth(1).waitFor();
    assert.deepEqual(heard.generations[0], {
      model: "painter",
      prompt: "A lighthouse on a basalt cliff",
      n: 2,
      width: 1248,
      height: 832,
      seed: 42,
      response_format: "b64_json",
    });
    assert.equal(await takes.getByRole("heading").textContent(), "Takes 2");
    const thumbs = takes.getByRole("button");
    assert.equal(await thumbs.first().getAttribute("aria-current"), "true");
    // The open take says how it was made, and its image is the size asked for.
    const recipe = stage.locator(".image-recipe span").first();
    assert.match(
      await recipe.textContent(),
      /^painter, seed 42, 1 of 2, \d+\.\d s/,
    );
    const shown = stage.locator("img.image-after");
    await shown.waitFor();
    assert.deepEqual(
      await shown.evaluate((img) =>
        img.decode().then(() => [img.naturalWidth, img.naturalHeight]),
      ),
      [1248, 832],
    );
    assert.equal(
      await shown.getAttribute("alt"),
      "A lighthouse on a basalt cliff",
    );
    const save = stage.getByRole("link", { name: "Save" });
    assert.equal(
      await save.getAttribute("download"),
      "a-lighthouse-on-a-basalt-cliff-1.png",
    );
    assert.match(await save.getAttribute("href"), /^blob:/);
    await thumbs.nth(1).click();
    assert.match(await recipe.textContent(), /^painter, seed 42, 2 of 2/);
    assert.equal(
      await save.getAttribute("download"),
      "a-lighthouse-on-a-basalt-cliff-2.png",
    );

    // The canvas zooms: to actual size, by keys, and back to fit.
    const readout = stage.getByLabel("Zoom level");
    const fit = stage.getByRole("button", { name: "Fit", exact: true });
    assert.equal(await fit.getAttribute("aria-pressed"), "true");
    await stage.getByRole("button", { name: "100%" }).click();
    assert.equal(await readout.textContent(), "100%");
    assert.equal(await fit.getAttribute("aria-pressed"), "false");
    await stage.locator(".image-matte").focus();
    await p.keyboard.press("+");
    assert.equal(await readout.textContent(), "125%");
    await p.keyboard.press("f");
    assert.equal(await fit.getAttribute("aria-pressed"), "true");

    // Copy puts the image on the clipboard.
    await stage.getByRole("button", { name: "Copy image" }).click();
    await stage.getByRole("button", { name: "Copied" }).waitFor();

    // The model's refusal reaches the rail, and the takes stay.
    await rail.getByLabel("Prompt").fill("Please refuse this");
    await create.click();
    await rail
      .getByRole("alert")
      .getByText("The model refused this prompt")
      .waitFor();
    assert.equal(await thumbs.count(), 2);

    // Reuse settings puts a take's prompt, size and seed back.
    await rail.getByRole("spinbutton", { name: "Seed" }).fill("");
    await rail.getByRole("button", { name: "1:1", exact: true }).click();
    await stage.getByRole("button", { name: "Reuse settings" }).click();
    assert.equal(
      await rail.getByLabel("Prompt").inputValue(),
      "A lighthouse on a basalt cliff",
    );
    assert.equal(
      await rail.getByRole("spinbutton", { name: "Seed" }).inputValue(),
      "42",
    );
    assert.equal(await frameSize.textContent(), "1248 × 832");
    assert.equal(
      await rail
        .getByRole("button", { name: "3:2", exact: true })
        .getAttribute("aria-pressed"),
      "true",
    );

    // Without a seed each image gets a new one, recorded so it can be repeated.
    await rail.getByRole("spinbutton", { name: "Seed" }).fill("");
    await rail.getByRole("button", { name: "1", exact: true }).click();
    await model.selectOption("both");
    await rail.getByLabel("Prompt").fill("A paper boat");
    await create.click();
    await takes.getByRole("button").nth(2).waitFor();
    const { seed } = heard.generations[2];
    assert.ok(Number.isSafeInteger(seed) && seed >= 0, String(seed));
    assert.match(
      await recipe.textContent(),
      new RegExp(`^both, seed ${seed}, `),
    );
    assert.equal(heard.generations[2].n, 1);

    // A take goes from Create to Edit.
    await thumbs.nth(1).click();
    await stage.getByRole("button", { name: "Send to Edit" }).click();
    // Edit gets its own copy first, then opens.
    await branches
      .locator('button[aria-current="page"]')
      .filter({ hasText: "Edit" })
      .waitFor();
    assert.deepEqual(await options().allTextContents(), ["both", "editor"]);
    await model.selectOption("editor");
    assert.equal(await takes.getByRole("heading").textContent(), "Takes 1");
    assert.match(await recipe.textContent(), /^From Create, painter, seed 42/);
    assert.equal(await frameSize.textContent(), "1248 × 832");
    // Edit's own model shows its defaults, True CFG among them.
    await rail.getByText("More settings").click();
    assert.equal(
      await rail.getByLabel("Steps").getAttribute("placeholder"),
      "40",
    );
    assert.equal(
      await rail.getByLabel("True CFG").getAttribute("placeholder"),
      "4",
    );

    // A reference goes with the image being changed.
    await rail.getByLabel("Reference images").setInputFiles({
      name: "face.png",
      mimeType: "image/png",
      buffer: png(320, 480, [200, 170, 150]),
    });
    await rail.getByRole("img", { name: "Reference 1" }).waitFor();
    const instruct = stage.getByRole("textbox", { name: "Describe the edit" });
    await instruct.fill("Make it dusk");
    await instruct.press("Enter");
    await takes.getByRole("button").nth(1).waitFor();
    assert.deepEqual(heard.edits[0], {
      model: "editor",
      prompt: "Make it dusk",
      n: "1",
      // With a reference, the image being changed keeps its shape.
      size: "1248x832",
      seed: heard.edits[0].seed,
      steps: undefined,
      response_format: "b64_json",
      files: [
        ["image", "image-1.png", "image/png", [1248, 832]],
        ["image", "image-2.png", "image/png", [320, 480]],
      ],
    });
    assert.match(heard.edits[0].seed, /^\d+$/);
    assert.match(await recipe.textContent(), /^editor, seed \d+, /);
    assert.equal(await frameSize.textContent(), "1248 × 832");
    assert.equal(
      await stage.locator(".image-take-title").textContent(),
      "Make it dusk",
    );

    // Compare wipes between the edit and the image it changed.
    const compare = stage.getByRole("button", { name: "Compare" });
    await compare.click();
    assert.equal(await compare.getAttribute("aria-pressed"), "true");
    const wipe = stage.getByRole("slider", {
      name: "Compare before and after",
    });
    assert.equal(await wipe.getAttribute("aria-valuenow"), "50");
    await wipe.focus();
    await p.keyboard.press("ArrowLeft");
    assert.equal(await wipe.getAttribute("aria-valuenow"), "45");
    await p.keyboard.press("End");
    assert.equal(await wipe.getAttribute("aria-valuenow"), "100");
    assert.equal(
      await stage.locator("img.image-before").getAttribute("alt"),
      "Before: A lighthouse on a basalt cliff",
    );
    await compare.click();
    assert.equal(await wipe.count(), 0);

    // Reuse settings opens the image the edit changed, with its instruction.
    await instruct.fill("");
    await stage.getByRole("button", { name: "Reuse settings" }).click();
    assert.equal(await instruct.inputValue(), "Make it dusk");
    assert.match(await recipe.textContent(), /^From Create/);

    // A size other than the image's own, and two images.
    await rail.getByRole("combobox", { name: "Size" }).selectOption("1360x768");
    await rail.getByRole("button", { name: "2", exact: true }).click();
    await stage.getByRole("button", { name: "Edit", exact: true }).click();
    await takes.getByRole("button").nth(3).waitFor();
    assert.equal(heard.edits[1].size, "1360x768");
    assert.equal(heard.edits[1].n, "2");
    assert.equal(await frameSize.textContent(), "1360 × 768");

    // An image pasted while Edit is open, and one dropped on the canvas, become
    // the image to change.
    await p.evaluate(
      async (bytes) => {
        const data = new DataTransfer();
        data.items.add(
          new File([new Uint8Array(bytes)], "image.png", { type: "image/png" }),
        );
        window.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true }),
        );
      },
      [...png(640, 640, [90, 90, 90])],
    );
    await stage
      .locator(".image-take-title", { hasText: "Pasted image" })
      .waitFor();
    assert.equal(await recipe.textContent(), "Pasted");
    assert.equal(await frameSize.textContent(), "640 × 640");
    await stage.locator(".image-matte").evaluate(
      (matte, bytes) => {
        const data = new DataTransfer();
        data.items.add(
          new File([new Uint8Array(bytes)], "street.png", {
            type: "image/png",
          }),
        );
        for (const type of ["dragover", "drop"])
          matte.dispatchEvent(
            new DragEvent(type, {
              dataTransfer: data,
              bubbles: true,
              cancelable: true,
            }),
          );
      },
      [...png(800, 600, [60, 60, 90])],
    );
    await stage
      .locator(".image-take-title", { hasText: "street.png" })
      .waitFor();
    assert.equal(await frameSize.textContent(), "800 × 600");
    assert.equal(await takes.getByRole("heading").textContent(), "Takes 6");

    // Remove lets a take go.
    await stage.getByRole("button", { name: "Remove", exact: true }).click();
    assert.equal(await takes.getByRole("heading").textContent(), "Takes 5");
    assert.equal(
      await stage.locator(".image-take-title").textContent(),
      "Pasted image",
    );

    // Planned branches say so and point to the models that could serve them.
    await branches
      .getByRole("button", { name: "Upscale", exact: true })
      .click();
    await p.getByRole("heading", { name: "Upscale is planned" }).waitFor();
    assert.equal(await p.locator(".image-stage:visible").count(), 0);

    // What was made stays while the app runs.
    await p.getByRole("button", { name: "Studios", exact: true }).click();
    await map.waitFor();
    await map.getByRole("button", { name: "Create", exact: true }).click();
    assert.equal(await tab("Create"), "page");
    assert.equal(await takes.getByRole("heading").textContent(), "Takes 3");
    await p.screenshot({ path: path.join(__dirname, "../build/image.png") });
    assert.equal(heard.generations.length, 3);
    assert.equal(heard.edits.length, 2);
    assert.deepEqual(errors, []);
    console.log("Image studio passed");
  } finally {
    await app?.close();
    daemon.kill("SIGTERM");
    await new Promise((resolve) =>
      daemon.exitCode === null ? daemon.on("exit", resolve) : resolve(),
    );
    worker.close();
    fs.rmSync(home, { recursive: true, force: true });
    // Only the settings folder this data folder got, never the default one.
    if (settings && /-[0-9a-f]{8}$/.test(settings))
      fs.rmSync(settings, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
