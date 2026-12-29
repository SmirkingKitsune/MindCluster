// What Setup says while a model deploys, with no window. Run: node setup.test.cjs
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: {
    contents: `export { setupText } from "./src/ui";`,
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
globalThis.window = {
  mind: { invoke: async () => {}, listen: () => () => {} },
};
const loaded = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  loaded,
  loaded.exports,
  require,
);
const { setupText } = loaded.exports;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const install =
  "Installing SGLang, downloading the weights and loading the model. A first deployment can take a while.";

// A model card: nothing staged yet, so nothing to measure.
assert.equal(setupText("card", undefined, undefined, 0, []), install);
// Its download recorded 15.5 GiB. Readings from less than 10 s give no rate.
const total = 15.5 * GIB;
assert.equal(
  setupText("card", { bytes: 3.2 * GIB, total }, total, 3.2 * GIB, [
    [0, 3 * GIB],
    [4000, 3.2 * GIB],
  ]),
  "Downloading the weights: 3.2 GiB of 15.5 GiB.",
);
// 1 GiB in 20 s leaves 12.3 GiB for about 4 min.
assert.equal(
  setupText("card", { bytes: 3.2 * GIB, total }, total, 3.2 * GIB, [
    [0, 2.2 * GIB],
    [20000, 3.2 * GIB],
  ]),
  "Downloading the weights: 3.2 GiB of 15.5 GiB, about 4 min left.",
);
assert.equal(
  setupText("card", { bytes: 300 * MIB, total: 1.2 * GIB }, 1.2 * GIB, 0, []),
  "Downloading the weights: 300.0 MiB of 1.2 GiB.",
);
// The files come from another machine of the cluster.
assert.equal(
  setupText(
    "card",
    { bytes: 300 * MIB, total: 1.2 * GIB, from: "bbbb1111cccc2222" },
    1.2 * GIB,
    0,
    [],
  ),
  "Copying the weights from bbbb1111: 300.0 MiB of 1.2 GiB.",
);
// Every byte has arrived, so the last file is being checked.
assert.equal(
  setupText("card", { bytes: total, total }, total, total, []),
  "Checking the downloaded weights.",
);
// The weights moved into place and the folder is gone.
assert.equal(
  setupText("card", undefined, total, total, []),
  "Starting SGLang and loading the model.",
);
// A recorded size counts for a built-in profile too.
assert.equal(
  setupText("qwen3", { bytes: GIB, total: 16.4 * GIB }, 16.4 * GIB, GIB, []),
  "Downloading the weights: 1.0 GiB of 16.4 GiB.",
);
// A download from before sizes were recorded: built-in profiles have an
// approximate size, and a card has none.
assert.equal(
  setupText("qwen3", { bytes: 5 * GIB }, undefined, 5 * GIB, []),
  "Downloading the weights: 5.0 GiB of about 15.0 GiB.",
);
assert.equal(
  setupText("qwen3", { bytes: 14.6 * GIB }, undefined, 14.6 * GIB, []),
  "Checking the downloaded weights.",
);
assert.equal(
  setupText("qwen3", undefined, undefined, 14 * GIB, []),
  "Starting SGLang and loading the model.",
);
assert.equal(setupText("qwen3", undefined, undefined, 0, []), install);
assert.equal(setupText("card", { bytes: GIB }, undefined, GIB, []), install);
console.log("setup tests passed");
