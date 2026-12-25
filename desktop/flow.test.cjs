// What the file diagram shows for each family, and that no two parts overlap.
// Run: node flow.test.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  entryPoints: [path.join(__dirname, "src/flow-model.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  logLevel: "silent",
});
const loaded = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  loaded,
  loaded.exports,
  require,
);
const { shapeOf, draw, mini, describe, kindOf, ggufQuality, KINDS } =
  loaded.exports;

const layout = (parts, more = {}) => ({
  measured: true,
  parts: Object.entries(parts).map(([role, gb]) => ({
    role,
    bytes: gb === null ? null : gb * 1e9,
    files: 1,
  })),
  ...more,
});
const seen = {};
/** The parts of a shape by their names, checked for its picture's rules. */
function look(name, card, options = {}) {
  const shape = shapeOf({ repo: "org/" + name, ...card }, options);
  const said = describe(shape, (n) => (n ? n / 1e9 + " GB" : ""));
  for (const small of [false, true]) {
    const drawing = draw(shape, small);
    const boxes = drawing.parts.map(({ box }) => box);
    boxes.forEach((a, i) => {
      assert.ok(a.x >= 0 && a.x + a.w <= 100, name + " leaves its picture");
      assert.ok(a.y >= 0 && a.y + a.h <= drawing.height, name + " is cut off");
      for (const b of boxes.slice(i + 1))
        assert.ok(
          a.x + a.w <= b.x ||
            b.x + b.w <= a.x ||
            a.y + a.h <= b.y ||
            b.y + b.h <= a.y,
          name + " has overlapping parts",
        );
    });
    // Everything in the checkpoint is inside its outline, and nothing else is.
    if (drawing.frame)
      for (const { box, look, block } of drawing.parts)
        assert.equal(
          box.y + box.h <= drawing.frame.y + drawing.frame.h &&
            box.x + box.w <= drawing.frame.x + drawing.frame.w,
          !["beside", "host"].includes(look) && !block.empty,
          name + " draws " + block.label + " on the wrong side of the outline",
        );
  }
  const tile = mini(shape);
  for (const { box } of tile.blocks)
    assert.ok(box.y >= 0 && box.y + box.h <= 120, name + " overflows its tile");
  seen[name] = shape;
  return {
    in: shape.inputs,
    out: shape.output,
    enc: shape.enc.map((b) => b.label),
    main: shape.main.label,
    dec: shape.dec.map((b) => b.label),
    strips: shape.strips.map((b) => b.label),
    pair: shape.pair.map((b) => b.label),
    said,
  };
}

/* Every family */

assert.equal(kindOf("vlm"), "text");
assert.equal(kindOf("omni"), "sound");
assert.equal(kindOf("reward"), "search");
assert.equal(kindOf("something new"), "text");
assert.deepEqual(
  KINDS.map((k) => k.id),
  ["text", "sound", "image", "search", "part"],
);

let s = look(
  "chat",
  { family: "llm" },
  { layout: layout({ main: 44, vision: 0.9, draft: 1.7 }), state: "have" },
);
assert.deepEqual(s.in, ["Text", "Image"]);
assert.deepEqual(s.enc, ["Vision encoder"]);
assert.equal(s.main, "Language model");
assert.deepEqual(s.strips, ["Draft layers"]);
assert.deepEqual(s.pair, []);
assert.equal(
  s.said,
  "Text and Image in, text out. Checkpoint, downloaded. " +
    "Vision encoder, 0.9 GB. Language model, 44 GB. Draft layers, 1.7 GB",
);

s = look("plain", { family: "llm" }, { bytes: 9e9 });
assert.deepEqual([s.in, s.enc, s.dec, s.out], [["Text"], [], [], "Text"]);
assert.equal(seen.plain.main.bytes, 9e9);

s = look(
  "listen",
  { family: "asr" },
  { layout: layout({ main: 4, hearing: 0.6 }) },
);
assert.deepEqual([s.in, s.enc, s.out], [["Speech"], ["Audio encoder"], "Text"]);

s = look(
  "omni",
  { family: "omni" },
  { layout: layout({ main: 61, vision: 1, hearing: 1.3 }) },
);
assert.deepEqual(s.enc, ["Audio encoder", "Vision encoder"]);
assert.equal(s.out, "Text");
s = look(
  "omni-speaks",
  { family: "omni" },
  { layout: layout({ main: 61, vision: 1, hearing: 1.3, speech: 9 }) },
);
assert.equal(s.out, "Text and speech");

s = look(
  "voice",
  { family: "tts" },
  { layout: layout({ main: 37, speech: 2.4, codec: 1.9 }) },
);
assert.deepEqual(s.dec, ["Audio decoder", "Codec"]);
assert.equal(s.out, "Speech");
// A voice model's audio encoder reads the voice to copy.
s = look(
  "clone",
  { family: "tts" },
  { layout: layout({ main: 3, hearing: 0.4 }) },
);
assert.deepEqual(
  [s.in, seen.clone.enc[0].from],
  [["Text", "Voice"], ["Voice"]],
);

s = look(
  "Music3",
  { family: "tts" },
  {
    layout: layout({ main: 17, speech: 18, codec: 0.5, vae: 9.8, other: 11 }),
  },
);
assert.deepEqual([s.in, s.out], [["Lyrics", "Style"], "Music"]);
assert.deepEqual(s.dec, ["Music decoder", "Wave decoder", "Codec"]);
assert.deepEqual(s.strips, ["Other files"]);

s = look(
  "picture",
  { family: "diffusion-media" },
  { layout: layout({ main: 14, text: 17, vae: 1.3 }) },
);
assert.deepEqual(
  [s.enc, s.main, s.dec],
  [["Text encoder"], "Image model", ["VAE"]],
);
assert.equal(seen.picture.frame, "Repository");
s = look(
  "picture-edit",
  { family: "diffusion-media" },
  { layout: layout({ main: 14, text: 17, vae: 1.3 }) },
);
assert.deepEqual(s.in, ["Text", "Image"]);
s = look("film", { family: "diffusion-media", media_kind: "video" });
assert.deepEqual([s.main, s.out], ["Video model", "Video"]);

s = look(
  "rank",
  { family: "rerank" },
  { layout: layout({ main: 2.3, score: 0.001 }) },
);
assert.deepEqual([s.in, s.out], [["Query", "Documents"], "Score"]);
assert.deepEqual(s.dec, [], "a part of one megabyte is left out");
assert.equal(look("embed", { family: "embedding" }).out, "Vector");

/* Files of their own */

s = look(
  "quant",
  { family: "llm", quantization: "gguf", gguf: "quant.Q8_0.gguf" },
  {
    layout: layout(
      { main: 29 },
      { unloaded: [{ file: "mmproj-F16.gguf", role: "vision", bytes: 9e8 }] },
    ),
    state: "have",
    sides: [{ id: "tokenizer", label: "Tokenizer", bytes: 2e7, state: "have" }],
  },
);
assert.deepEqual(s.enc, ["mmproj F16", "Tokenizer"]);
assert.equal(s.main, "Model Q8_0");
assert.equal(seen.quant.frame, undefined);
assert.equal(seen.quant.enc[0].state, "skip");
assert.ok(s.said.includes("mmproj F16, 0.9 GB, not loaded by sglang"));
assert.ok(draw(seen.quant).lines.some((line) => line.off));
for (const [file, quality] of [
  ["a-Q4_K_M.gguf", "Q4_K_M"],
  ["dir/a.IQ2_XS-00001-of-00002.gguf", "IQ2_XS"],
  ["a.bf16.gguf", "BF16"],
  ["model.gguf", ""],
  [undefined, ""],
])
  assert.equal(ggufQuality(file), quality, file);

// Attached files, and the places to attach them while a model is being edited.
const draft = { id: "draft", label: "DFlash draft", bytes: 1e9, state: "get" };
const lora = (state) => ({ id: "adapter", label: "Tone", bytes: 1e8, state });
s = look("edit", { family: "llm" }, { edit: true });
assert.deepEqual(s.pair, ["Add a draft model", "Add an adapter"]);
assert.ok(!s.said.includes("Add "), "an empty place isn't a part");
s = look("one", { family: "llm" }, { edit: true, sides: [lora("have")] });
assert.deepEqual(s.pair, ["Add a draft model", "Tone"]);
s = look(
  "many",
  { family: "llm" },
  {
    layout: layout({ main: 44, vision: 0.9, draft: 1.7 }),
    edit: true,
    sides: [draft, lora("have"), lora("missing"), lora("get")],
  },
);
assert.deepEqual(s.pair, ["DFlash draft", "3 adapters"]);
assert.equal(seen.many.pair[1].state, "missing");
// Only text models take them.
assert.deepEqual(look("ear", { family: "asr" }, { edit: true }).pair, []);

/* Tiles */

const tall = (gb) =>
  mini(shapeOf({ family: "llm", repo: "a/b" }, { bytes: gb * 1e9 })).blocks[0]
    .box.h;
assert.ok(tall(0.6) < tall(8) && tall(8) < tall(60) && tall(60) < tall(150));
assert.equal(tall(400), tall(900), "the largest models stay inside the tile");
// Unsized parts are drawn at their smallest, and nothing is made up about them.
s = look(
  "far",
  { family: "llm" },
  { layout: { ...layout({ main: 100, draft: null }), measured: false } },
);
assert.ok(s.said.endsWith("Draft layers"));
const loose = mini(shapeOf({ family: "draft", repo: "a/b" }, { bytes: 1e9 }));
assert.equal(loose.lines.length, 0);
const tied = mini(
  shapeOf({ family: "draft", repo: "a/b" }, { bytes: 1e9, hosts: ["Chat"] }),
);
assert.equal(tied.lines.length, 1);
assert.equal(
  look("head", { family: "draft" }, { bytes: 2e9, state: "have" }).said,
  "Draft model, 2 GB, downloaded. Not attached to a model",
);
s = look("tone", { family: "lora" }, { bytes: 1e8, hosts: ["Chat", "Code"] });
assert.equal(s.said, "Adapter, 0.1 GB, not downloaded. Used by Chat and Code");
assert.deepEqual(
  draw(seen.tone).parts.map((p) => p.block.label),
  ["Adapter", "2 models"],
);
console.log("The file diagram passed");
