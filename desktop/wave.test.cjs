// The Audio studio's waveform shape, WAV encoding and time displays, with no
// window.
// Run: node wave.test.cjs
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: {
    contents: `export { envelope, shrink, area, encodeWav, clock, timecode, rulerStep } from "./src/wave";`,
    resolveDir: __dirname,
    loader: "ts",
  },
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
const { envelope, shrink, area, encodeWav, clock, timecode, rulerStep } =
  loaded.exports;

// A WAV header that says what follows: one channel of 16-bit samples.
const samples = Float32Array.from([0, 0.5, -0.5, 1, -1, 2, -2]);
const wav = encodeWav(samples, 16000);
const view = new DataView(wav.buffer);
const text = (at) => String.fromCharCode(...wav.slice(at, at + 4));
assert.equal(wav.length, 44 + samples.length * 2);
assert.equal(text(0), "RIFF");
assert.equal(view.getUint32(4, true), wav.length - 8);
assert.equal(text(8), "WAVE");
assert.equal(text(12), "fmt ");
assert.equal(view.getUint16(20, true), 1, "PCM");
assert.equal(view.getUint16(22, true), 1, "one channel");
assert.equal(view.getUint32(24, true), 16000);
assert.equal(view.getUint32(28, true), 32000);
assert.equal(view.getUint16(34, true), 16);
assert.equal(text(36), "data");
assert.equal(view.getUint32(40, true), samples.length * 2);
// Samples past full scale clip rather than wrap.
assert.deepEqual(
  [...samples].map((_, i) => view.getInt16(44 + i * 2, true)),
  [0, 16383, -16384, 32767, -32768, 32767, -32768],
);

// The shape: per stretch, the loudest sample and the average loudness, the
// loudest peak at 1, silence a hairline.
const tone = new Float32Array(1000);
tone.fill(0.25, 0, 500);
tone.fill(-0.5, 500, 1000);
assert.deepEqual(envelope(tone, 4).peak, [0.5, 0.5, 1, 1]);
assert.deepEqual(envelope(tone, 4).rms, [0.5, 0.5, 1, 1]);
const rough = Float32Array.from([1, 0, 0, 0, 0.5, 0.5, 0.5, 0.5]);
assert.deepEqual(envelope(rough, 2).peak, [1, 0.5]);
assert.deepEqual(envelope(rough, 2).rms, [0.5, 0.5]);
assert.deepEqual(
  envelope(new Float32Array(100), 3).peak,
  [0.015, 0.015, 0.015],
);
assert.deepEqual(envelope(new Float32Array(0), 2).rms, [0.015, 0.015]);
assert.equal(envelope(Float32Array.from([1, 0.5, 0.2]), 10).peak.length, 10);
assert.deepEqual(shrink([0.1, 0.9, 0.3, 0.2, 0.5, 0.4], 3), [0.9, 0.3, 0.5]);
assert.deepEqual(shrink([], 2), [0.015, 0.015]);
// Mirrored about the middle of a box one unit per value wide.
assert.equal(area([0.5, 1]), "M0 50L0.5 26.0L1.5 2.0L2 50L1.5 98.0L0.5 74.0Z");
assert.equal(area([]), "");

assert.equal(clock(0), "0:00");
assert.equal(clock(4.4), "0:04");
assert.equal(clock(59.6), "1:00");
assert.equal(clock(125), "2:05");
assert.equal(clock(NaN), "0:00");

assert.equal(timecode(0), "0:00.0");
assert.equal(timecode(4.25), "0:04.2");
assert.equal(timecode(61.99), "1:01.9");
assert.equal(timecode(0.3), "0:00.3");
assert.equal(rulerStep(2, 8), 0.5);
assert.equal(rulerStep(30, 8), 5);
assert.equal(rulerStep(146.6, 8), 30);
assert.equal(rulerStep(5000, 8), 600);

console.log("wave ok");
