// The Audio studio end to end: its own daemon with a stand-in audio worker,
// the app, and Chromium's fake microphone. Needs the daemon built in ../build.
// Run: node test-audio.cjs (set MC_HEADLESS=1 on a host without a display)
const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

// A sine tone as 16-bit mono WAV.
function tone(seconds, rate) {
  const count = Math.round(seconds * rate);
  const bytes = Buffer.alloc(44 + count * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(36 + count * 2, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++)
    bytes.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 9000),
      44 + i * 2,
    );
  return bytes;
}

// What the stand-in worker was asked.
const heard = { speech: [], transcriptions: [] };
const worker = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const send = (status, data, type = "application/json") => {
      res.writeHead(status, { "Content-Type": type });
      res.end(type === "application/json" ? JSON.stringify(data) : data);
    };
    if (req.url === "/health") return send(200, {});
    if (req.method === "POST" && req.url === "/v1/audio/speech") {
      const asked = JSON.parse(body);
      heard.speech.push(asked);
      // Songs take a while, long enough to see the form wait.
      const wait = asked.model === "composer" ? 1500 : 0;
      setTimeout(() => send(200, tone(1.2, 16000), "audio/wav"), wait);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/audio/transcriptions") {
      const text = body.toString("latin1");
      const field = (name) =>
        new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(text)?.[1];
      const file = /filename="([^"]+)"/.exec(text)?.[1];
      const riff = body.indexOf("RIFF");
      heard.transcriptions.push({
        file,
        model: field("model"),
        format: field("response_format"),
        language: field("language"),
        rate: riff < 0 ? 0 : body.readUInt32LE(riff + 24),
      });
      const reply = { text: `Heard ${file}` };
      if (field("response_format") === "verbose_json")
        reply.segments = [{ start: 0, end: 1.2, text: `Heard ${file}` }];
      return send(200, reply);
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mc-audio-"));
  fs.chmodSync(home, 0o700);
  const url = `http://127.0.0.1:${await listen(worker)}`;
  const port = await freePort();
  const config = path.join(home, "desktop.json");
  fs.writeFileSync(
    config,
    JSON.stringify({
      port,
      peer_port: await freePort(),
      peer_bind: "127.0.0.1",
      fake: true,
      workers: [
        { id: "narrator", family: "tts", url },
        // A model that names its voices, and a voice-cloning model like Drama 3
        // that takes no language or instructions.
        {
          id: "orator",
          family: "tts",
          url,
          speech: { fields: null, voices: ["Aiden", "Vivian"] },
        },
        {
          id: "replica",
          family: "tts",
          url,
          speech: {
            fields: ["input", "model", "response_format", "speed", "voice"],
            voices: [],
          },
        },
        // A music model, deployed as text-to-speech, belongs to Compose only.
        {
          id: "composer",
          family: "tts",
          url,
          speech: { kind: "music", fields: null, voices: null },
        },
        { id: "listener", family: "asr", url },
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
    const models = ["narrator", "orator", "replica", "composer", "listener"];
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
    const flags = [
      ...(process.env.MC_HEADLESS ? ["--ozone-platform=headless"] : []),
      // A fake microphone and camera. Chromium's fake prompt would skip the
      // app's own permission handler, so the test leaves it out.
      "--use-fake-device-for-media-stream",
    ];
    app = await electron.launch({
      ...(process.env.MC_EXECUTABLE
        ? { executablePath: process.env.MC_EXECUTABLE, args: flags }
        : { args: [__dirname, ...flags] }),
      env: { ...process.env, MINDCLUSTER_HOME: home },
    });
    settings = await app.evaluate(({ app }) => app.getPath("userData"));
    const p = await app.firstWindow();
    p.setDefaultTimeout(10000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e));

    // Home opens the studio on the branch picked there.
    const map = p.getByRole("navigation", { name: "Studios", exact: true });
    await map.getByRole("button", { name: "Audio", exact: true }).click();
    await map.getByRole("button", { name: "Speak", exact: true }).click();
    await p.getByRole("heading", { name: "Audio", exact: true }).waitFor();
    const branches = p.getByRole("navigation", { name: "Audio branches" });
    const tab = (name) =>
      branches
        .getByRole("button", { name, exact: true })
        .getAttribute("aria-current");
    assert.equal(await tab("Speak"), "page");

    // Each branch lists only the models the gateway routes it to.
    const form = p.locator("form.audio-input:visible");
    const options = () =>
      form.getByRole("combobox", { name: "Model" }).locator("option");
    await options().first().waitFor({ state: "attached", timeout: 30000 });
    assert.deepEqual(await options().allTextContents(), [
      "narrator",
      "orator",
      "replica",
    ]);

    await form.getByLabel("Text to read").fill("Hello from the studio");
    await form.getByRole("textbox", { name: "Voice" }).fill("Vivian");
    await form.getByRole("button", { name: "Speak", exact: true }).click();
    const clip = p.getByRole("article", { name: "Hello from the studio" });
    await clip.waitFor();
    assert.deepEqual(heard.speech, [
      {
        model: "narrator",
        input: "Hello from the studio",
        voice: "Vivian",
        response_format: "wav",
      },
    ]);
    // The clip plays: its audio loads and the button turns to Pause.
    await clip.getByRole("button", { name: "Play" }).click();
    await clip.getByRole("button", { name: "Pause" }).waitFor();
    await clip.getByRole("button", { name: "Pause" }).click();
    // Space plays and pauses from the waveform, as in audio editors.
    const position = clip.getByRole("slider", { name: "Position" });
    await position.focus();
    await p.keyboard.press(" ");
    await clip.getByRole("button", { name: "Pause" }).waitFor();
    await p.keyboard.press(" ");
    await clip.getByRole("button", { name: "Play" }).waitFor();
    // The transport loops, changes speed and mutes the element it drives.
    const loop = clip.getByRole("button", { name: "Loop" });
    await loop.click();
    assert.equal(await loop.getAttribute("aria-pressed"), "true");
    await clip
      .getByRole("combobox", { name: "Playback speed" })
      .selectOption("1.5");
    await clip.getByRole("button", { name: "Mute" }).click();
    assert.deepEqual(
      await clip
        .locator("audio")
        .evaluate((a) => [a.loop, a.playbackRate, a.muted]),
      [true, 1.5, true],
    );
    await position.focus();
    await p.keyboard.press("Home");
    assert.equal(await position.getAttribute("aria-valuetext"), "0:00 of 0:01");
    assert.equal(await clip.locator(".audio-now").textContent(), "0:00.0");
    await p.keyboard.press("End");
    assert.equal(await position.getAttribute("aria-valuetext"), "0:01 of 0:01");
    const save = clip.getByRole("link", { name: "Save" });
    assert.equal(
      await save.getAttribute("download"),
      "hello-from-the-studio.wav",
    );
    assert.match(await save.getAttribute("href"), /^blob:/);

    // The gateway's refusal reaches the form.
    await form.getByRole("textbox", { name: "Voice" }).fill("../voices/a");
    await form.getByRole("button", { name: "Speak", exact: true }).click();
    await form.getByRole("alert").getByText("Provide a voice name").waitFor();
    assert.equal(heard.speech.length, 1);

    // The form offers only what the chosen model takes.
    const model = form.getByRole("combobox", { name: "Model" });
    await model.selectOption("orator");
    const voices = form.getByRole("combobox", { name: "Voice" });
    assert.deepEqual(await voices.locator("option").allTextContents(), [
      "Model default",
      "Aiden",
      "Vivian",
    ]);
    await voices.selectOption("Aiden");
    await form.getByLabel("Text to read").fill("Named voices");
    await form.getByRole("button", { name: "Speak", exact: true }).click();
    await p.getByRole("article", { name: "Named voices" }).waitFor();
    assert.deepEqual(heard.speech[1], {
      model: "orator",
      input: "Named voices",
      voice: "Aiden",
      response_format: "wav",
    });
    await model.selectOption("replica");
    await form.getByText("speaks in its default voice").waitFor();
    for (const name of ["Voice", "Language"])
      assert.equal(await form.getByLabel(name, { exact: true }).count(), 0);
    assert.equal(await form.getByLabel("How to say it").count(), 0);
    await form.getByLabel("Speed").fill("1.5");
    await form.getByLabel("Text to read").fill("A copied voice");
    await form.getByRole("button", { name: "Speak", exact: true }).click();
    await p.getByRole("article", { name: "A copied voice" }).waitFor();
    assert.deepEqual(heard.speech[2], {
      model: "replica",
      input: "A copied voice",
      speed: 1.5,
      response_format: "wav",
    });
    await model.selectOption("narrator");

    // Every take is listed, newest first, and the chosen one opens.
    const takes = p.getByRole("region", { name: /^Takes/ }).first();
    const rows = takes.getByRole("button");
    assert.equal(await rows.count(), 3);
    assert.match(await rows.first().textContent(), /^A copied voice/);
    assert.equal(await rows.first().getAttribute("aria-current"), "true");
    await takes.getByRole("button", { name: /^Hello from the studio/ }).click();
    await clip.waitFor();
    assert.equal(await rows.first().getAttribute("aria-current"), null);

    // A clip goes from Speak to Transcribe.
    await clip.getByRole("button", { name: "Send to Transcribe" }).click();
    assert.equal(await tab("Transcribe"), "page");
    assert.deepEqual(await options().allTextContents(), ["listener"]);
    await form.getByText("Hello from the studio", { exact: true }).waitFor();
    await form.getByRole("combobox", { name: "Language" }).fill("English");
    await form.getByRole("checkbox", { name: /Timestamps/ }).check();
    const transcribe = () =>
      form.getByRole("button", { name: "Transcribe", exact: true }).click();
    await transcribe();
    const transcripts = p.getByRole("region", { name: "Transcripts" });
    const first = transcripts.getByRole("article", {
      name: "Hello from the studio",
    });
    await first.getByText("Heard hello-from-the-studio.wav").first().waitFor();
    await first.getByRole("listitem").getByText("0:00").waitFor();
    // A line plays the clip from its start and is lit while it's heard.
    const line = first.getByRole("button", { name: /Heard hello/ });
    await line.click();
    await first.locator('.audio-segment[aria-current="true"]').waitFor();
    await form.getByRole("button", { name: "Pause" }).click();
    assert.deepEqual(heard.transcriptions[0], {
      file: "hello-from-the-studio.wav",
      model: "listener",
      format: "verbose_json",
      language: "English",
      rate: 16000,
    });

    // A file from disk, as it is.
    await form.locator('input[type="file"]').setInputFiles({
      name: "meeting.wav",
      mimeType: "audio/wav",
      buffer: tone(2, 8000),
    });
    await form.getByText("meeting.wav", { exact: true }).waitFor();
    await form.getByRole("checkbox", { name: /Timestamps/ }).uncheck();
    await transcribe();
    await transcripts.getByText("Heard meeting.wav").waitFor();
    assert.equal(heard.transcriptions[1].format, "json");
    assert.equal(heard.transcriptions[1].rate, 8000);

    // A recording goes up as 16 kHz WAV.
    await form.getByRole("button", { name: "Record" }).click();
    await form
      .getByRole("status")
      .getByText(/^Recording/)
      .waitFor();
    await sleep(1500);
    await form.getByRole("button", { name: "Stop" }).click();
    await form.getByText(/^Recording at /).waitFor();
    await transcribe();
    await transcripts.getByText("Heard recording.wav").waitFor();
    assert.equal(heard.transcriptions[2].file, "recording.wav");
    assert.equal(heard.transcriptions[2].rate, 16000);
    // An earlier transcript brings its own clip back to play.
    await first.getByRole("button", { name: "Play the clip" }).click();
    await form.getByText("Hello from the studio", { exact: true }).waitFor();
    await form.getByRole("button", { name: "Pause" }).click();

    // The window may use the microphone and write the clipboard, and nothing
    // else.
    const asked = await p.evaluate(async () => {
      const media = (constraints) =>
        navigator.mediaDevices.getUserMedia(constraints).then(
          (stream) => {
            stream.getTracks().forEach((track) => track.stop());
            return "granted";
          },
          (error) => error.name,
        );
      const state = (name) =>
        navigator.permissions.query({ name }).then((s) => s.state);
      return {
        microphone: await media({ audio: true }),
        camera: await media({ video: true }),
        both: await media({ audio: true, video: true }),
        notifications: await Notification.requestPermission(),
        microphoneState: await state("microphone"),
        cameraState: await state("camera"),
        location: await state("geolocation"),
      };
    });
    assert.deepEqual(asked, {
      microphone: "granted",
      camera: "NotAllowedError",
      both: "NotAllowedError",
      notifications: "denied",
      microphoneState: "granted",
      cameraState: "denied",
      location: "denied",
    });
    await transcripts
      .getByRole("article")
      .first()
      .getByRole("button", { name: "Copy" })
      .click();
    await transcripts.getByRole("button", { name: "Copied" }).waitFor();

    // Compose sends lyrics and a style through the speech route, with a seed.
    await branches
      .getByRole("button", { name: "Compose", exact: true })
      .click();
    assert.equal(await tab("Compose"), "page");
    assert.deepEqual(await options().allTextContents(), ["composer"]);
    const write = form.getByRole("button", { name: "Compose", exact: true });
    assert.equal(await write.isDisabled(), true);
    // Section tags go on their own lines, with a blank line between sections.
    const sheet = form.getByLabel("Lyrics");
    const tag = async (name) => {
      await form.getByRole("button", { name: `Add [${name}]` }).click();
      await sheet.evaluate(
        (box) =>
          new Promise((done) => {
            const wait = () =>
              document.activeElement === box
                ? done()
                : requestAnimationFrame(wait);
            wait();
          }),
      );
    };
    await tag("verse");
    await p.keyboard.type("City lights");
    await tag("chorus");
    await p.keyboard.type("We shine");
    const lyrics = "[verse]\nCity lights\n\n[chorus]\nWe shine";
    assert.equal(await sheet.inputValue(), lyrics);
    await form.getByLabel("Style").fill("Bright synth pop");
    await form.getByRole("button", { name: "Pick a seed" }).click();
    assert.match(
      await form.getByRole("spinbutton", { name: "Seed" }).inputValue(),
      /^\d+$/,
    );
    await form.getByRole("spinbutton", { name: "Seed" }).fill("42");
    await write.click();
    await form
      .getByRole("status")
      .getByText("A song can take several times its length to make.")
      .waitFor();
    const songs = p.getByRole("region", { name: "Songs" });
    const song = songs.getByRole("article", { name: "Bright synth pop" });
    await song.waitFor();
    assert.deepEqual(heard.speech[3], {
      model: "composer",
      input: lyrics,
      instructions: "Bright synth pop",
      seed: 42,
      response_format: "wav",
    });
    await song.getByText("composer, seed 42").waitFor();
    assert.equal(
      await song.getByRole("link", { name: "Save" }).getAttribute("download"),
      "bright-synth-pop.wav",
    );
    // Without a seed each take gets a new one, shown so it can be repeated.
    await form.getByRole("spinbutton", { name: "Seed" }).fill("");
    await form.getByLabel("Style").fill("Slow piano ballad");
    await write.click();
    await songs.getByRole("article", { name: "Slow piano ballad" }).waitFor();
    const { seed } = heard.speech[4];
    assert.ok(Number.isSafeInteger(seed) && seed >= 0, String(seed));
    await songs
      .getByRole("article")
      .getByText(`composer, seed ${seed}`)
      .waitFor();
    // The first take opens again from the list, to redo it.
    await songs.getByRole("button", { name: /^Bright synth pop/ }).click();
    await song.getByRole("button", { name: "Edit and redo" }).click();
    assert.equal(
      await form.getByLabel("Style").inputValue(),
      "Bright synth pop",
    );
    assert.equal(
      await form.getByRole("spinbutton", { name: "Seed" }).inputValue(),
      "42",
    );
    assert.equal(heard.speech.length, 5);

    // Planned branches say so and point to the models that could serve them.
    await branches.getByRole("button", { name: "Edit", exact: true }).click();
    await p.getByRole("heading", { name: "Edit is planned" }).waitFor();
    await p.getByRole("button", { name: "Model cards" }).waitFor();

    // What was made stays while the app runs.
    await p.getByRole("button", { name: "Studios", exact: true }).click();
    await map.waitFor();
    await map.getByRole("button", { name: "Transcribe", exact: true }).click();
    assert.equal(await tab("Transcribe"), "page");
    assert.equal(await transcripts.getByRole("article").count(), 3);
    await p.screenshot({ path: path.join(__dirname, "../build/audio.png") });
    assert.deepEqual(errors, []);
    console.log("Audio studio passed");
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
