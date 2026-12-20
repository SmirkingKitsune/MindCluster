// The desktop app's polling, with no window. Run: node poll.test.cjs
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  stdin: {
    contents: `export { poll } from "./src/data";`,
    resolveDir: __dirname,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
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
const { poll } = loaded.exports;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // A request slower than the period: each run starts only after the last
  // one settles and the period passes, so one is in flight at a time.
  {
    const runs = [];
    let open = 0;
    let most = 0;
    const stop = poll(async () => {
      const run = { start: Date.now() };
      runs.push(run);
      most = Math.max(most, ++open);
      await sleep(120);
      open--;
      run.end = Date.now();
    }, 40);
    await sleep(700);
    stop();
    assert.equal(most, 1);
    assert(runs.length >= 3 && runs.length <= 5, `${runs.length} runs`);
    for (let i = 1; i < runs.length; i++)
      assert(runs[i].start - runs[i - 1].end >= 39, "ran before the period");
  }
  // A request that fails, or throws before it returns a promise, doesn't
  // stop the polling.
  for (const fail of [
    () => Promise.reject(new Error("daemon down")),
    () => {
      throw new Error("bad state");
    },
  ]) {
    let count = 0;
    const stop = poll(() => {
      count++;
      return fail();
    }, 20);
    await sleep(150);
    stop();
    assert(count >= 3, `${count} runs`);
  }
  // Stopping during a request: it finishes, and nothing runs after it.
  {
    let count = 0;
    const stop = poll(async () => {
      count++;
      await sleep(80);
    }, 10);
    await sleep(30);
    stop();
    await sleep(200);
    assert.equal(count, 1);
  }
  // Stopping while it waits for the next run.
  {
    let count = 0;
    const stop = poll(async () => count++, 60);
    await sleep(20);
    stop();
    await sleep(200);
    assert.equal(count, 1);
  }
  console.log("poll tests passed");
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
