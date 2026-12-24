// The studio catalog behind Home, and Home's first render, with no window.
// Run: node studios.test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: {
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { Home } from "./src/home";
      export * from "./src/studios";
      export * from "./src/families";
      export const home = (workers) =>
        renderToStaticMarkup(createElement(Home, { go: () => {}, workers }));
    `,
    resolveDir: __dirname,
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  loader: { ".css": "empty" },
  write: false,
  logLevel: "silent",
});
const loaded = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  loaded,
  loaded.exports,
  require,
);
const { STUDIOS, FAN, branchKey, studioFilter, workerFamily, drives, home } =
  loaded.exports;

// The families the daemon accepts on a card, and the views the app has.
const cards = fs.readFileSync(
  path.join(__dirname, "../scripts/cards.py"),
  "utf8",
);
const families = [
  ...cards
    .match(/^FAMILIES = \{([\s\S]*?)^\}/m)[1]
    .matchAll(/^\s+"([\w-]+)":/gm),
].map((m) => m[1]);
assert.ok(families.includes("llm") && families.includes("decision"));
const data = fs.readFileSync(path.join(__dirname, "src/data.ts"), "utf8");
const views = [
  ...data.match(/export type View =([\s\S]*?);/)[1].matchAll(/"(\w+)"/g),
].map((m) => m[1]);
assert.ok(views.includes("Chat") && views.includes("Agents"));

const ids = STUDIOS.map((s) => s.id);
assert.equal(new Set(ids).size, ids.length, "studio ids are unique");
for (const studio of STUDIOS) {
  const branchIds = studio.branches.map((b) => b.id);
  assert.equal(new Set(branchIds).size, branchIds.length, studio.id);
  assert.ok(studio.branches.length > 0, `${studio.id} has a branch`);
  // The fan of branches fits around the outer ring.
  assert.ok(studio.branches.length * FAN <= 360, `${studio.id} fits the ring`);
  for (const branch of studio.branches) {
    const key = branchKey(studio, branch);
    for (const family of branch.families)
      assert.ok(families.includes(family), `${key}: unknown family ${family}`);
    if (branch.view)
      assert.ok(views.includes(branch.view), `${key}: unknown view`);
    assert.deepEqual(studioFilter(key), {
      label: `${studio.label}: ${branch.label}`,
      families: branch.families,
    });
  }
}
assert.equal(studioFilter("audio"), undefined);
assert.equal(studioFilter("llm"), undefined);
// Chat, Agents, Audio and Image are built so far.
assert.deepEqual(
  STUDIOS.filter((s) => s.branches.some((b) => b.view)).map((s) => s.id),
  ["chat", "agents", "audio", "image"],
);
assert.deepEqual(
  STUDIOS.find((s) => s.id === "chat").branches.map((b) => b.view ?? null),
  ["Chat", "Chat", null],
  "Type and Attach are built, Talk planned",
);
assert.deepEqual(
  STUDIOS.find((s) => s.id === "audio").branches.map((b) => !!b.view),
  [true, true, false, true],
  "Speak, Transcribe and Compose are built, Edit planned",
);
assert.deepEqual(
  STUDIOS.find((s) => s.id === "image").branches.map((b) => b.view ?? null),
  ["Image", "Image", null, null],
  "Create and Edit are built, Upscale and Describe planned",
);

// A worker's family, as the gateway routes it. Vision-language workers deployed
// before the families merged still say "vlm".
assert.equal(workerFamily({ card: { family: "tts" } }), "tts");
assert.equal(workerFamily({ family: "rerank" }), "rerank");
assert.equal(workerFamily({ profile: "qwen3" }), "llm");
assert.equal(workerFamily({ chat_capable: false }), "");
assert.equal(workerFamily({ card: { family: "vlm" } }), "llm");

// Branches that take images want a text generation model that reads them.
const branch = (studio, id) =>
  STUDIOS.find((s) => s.id === studio).branches.find((b) => b.id === id);
const text = { card: { family: "llm" }, vision: false };
const sees = { card: { family: "llm" }, vision: true };
const old = { card: { family: "vlm" } };
const omni = { card: { family: "omni" } };
for (const [studio, id] of [
  ["chat", "attach"],
  ["image", "describe"],
  ["video", "describe"],
]) {
  assert.equal(branch(studio, id).images, true, `${studio}/${id}`);
  assert.equal(drives(branch(studio, id), text), false);
  for (const worker of [sees, old])
    assert.equal(drives(branch(studio, id), worker), true);
  // Omni models don't serve the Responses API, which Chat uses.
  assert.equal(drives(branch(studio, id), omni), studio !== "chat");
}
assert.equal(
  drives(branch("chat", "attach"), { card: { family: "audio" } }),
  false,
);
assert.equal(drives(branch("chat", "type"), omni), false);
assert.equal(drives(branch("chat", "type"), text), true);
assert.equal(drives(branch("chat", "type"), old), true);
assert.equal(drives(branch("image", "create"), sees), false);
// Speak and Compose share /v1/audio/speech. The worker says which a model makes,
// and a worker that hasn't said speaks.
const voice = { card: { family: "tts" }, speech: { kind: "speech" } };
const song = { card: { family: "tts" }, speech: { kind: "music" } };
const unsaid = { card: { family: "tts" } };
for (const worker of [voice, unsaid]) {
  assert.equal(drives(branch("audio", "speak"), worker), true);
  assert.equal(drives(branch("audio", "compose"), worker), false);
}
assert.equal(drives(branch("audio", "speak"), song), false);
assert.equal(drives(branch("audio", "compose"), song), true);
assert.equal(
  drives(branch("audio", "compose"), { ...song, card: { family: "asr" } }),
  false,
);
// Create and Edit share the image models. The worker says which tasks its
// pipeline does, and a worker that hasn't said does both. Video models do
// neither.
const media = (more) => ({ card: { family: "diffusion-media" }, ...more });
for (const [worker, create, edit] of [
  [media({ image_options: { tasks: ["T2I"] } }), true, false],
  [media({ image_options: { tasks: ["I2I"] } }), false, true],
  [media({ image_options: { tasks: ["TI2I"] } }), true, true],
  [media({ image_options: { tasks: [] } }), false, false],
  [media({}), true, true],
  [media({ image_options: null }), true, true],
  [media({ media_kind: "image" }), true, true],
  [media({ media_kind: "video" }), false, false],
  [
    media({ media_kind: "video", image_options: { tasks: ["T2I"] } }),
    false,
    false,
  ],
]) {
  assert.equal(drives(branch("image", "create"), worker), create);
  assert.equal(drives(branch("image", "edit"), worker), edit);
}
assert.equal(drives(branch("image", "edit"), sees), false);
assert.equal(
  STUDIOS.flatMap((s) => s.branches).filter((b) => b.images).length,
  3,
  "only the three image branches",
);

// At rest Home draws only the studios. Every studio and branch is still in the
// list, and a ready worker marks the branches it can drive.
const idle = home([]);
for (const studio of STUDIOS) {
  assert.ok(idle.includes(`data-sector="${studio.id}"`), studio.id);
  for (const branch of studio.branches)
    assert.ok(idle.includes(`id="home-${studio.id}-${branch.id}-flow"`));
}
assert.ok(!idle.includes("home-sector-branch"), "no branches until a click");
assert.ok(!idle.includes("lt-dot-ready"));
const ready = home([{ state: "ready", card: { family: "tts" } }]);
assert.equal(ready.match(/lt-dot-ready/g).length, 1, "only Speak is ready");
const dot = ready.indexOf("lt-dot-ready");
assert.ok(dot > ready.indexOf(">Speak"), "the dot follows Speak");
assert.ok(dot < ready.indexOf('id="home-audio-speak-flow"'));
assert.ok(
  !home([{ state: "starting", card: { family: "tts" } }]).includes(
    "lt-dot-ready",
  ),
);
const dots = (worker) =>
  home([{ state: "ready", ...worker }]).match(/lt-dot-ready/g).length;
assert.equal(dots(sees), dots(text) + 3, "vision adds the image branches");
assert.equal(dots(old), dots(sees));
const editor = dots(media({ image_options: { tasks: ["I2I"] } }));
assert.equal(dots(media({ image_options: { tasks: ["TI2I"] } })), editor + 1);
assert.equal(dots(media({ image_options: { tasks: ["T2I"] } })), editor);

console.log("studios ok");
