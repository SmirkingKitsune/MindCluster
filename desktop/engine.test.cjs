// What the desktop says about a newer SGLang. Run: node engine.test.cjs
const assert = require("node:assert/strict");
const { news } = require("./engine.cjs");

const peer = (name, engine, extra) => ({
  online: true,
  name,
  engine,
  ...extra,
});
const status = (peers) => ({ id: "me", version: "0.6.1", peers });
const old = { version: "1.0.0", update: "1.0.1", unsupported: null, job: null };
const current = {
  version: "1.0.1",
  update: null,
  unsupported: null,
  job: null,
};

// Nothing to say without a daemon, a peer that reports its SGLang, or a newer one.
for (const quiet of [
  null,
  {},
  status({}),
  status({ me: peer("studio") }),
  status({ me: peer("studio", current) }),
])
  assert.equal(news(quiet), null);

// One machine, then several. A machine that is away or already installing it is left out.
assert.deepEqual(news(status({ me: peer("studio", old) })), {
  key: "update 1.0.1",
  title: "SGLang 1.0.1 is available",
  body: "Install it from MindCluster’s Cluster page.",
});
const cluster = status({
  me: peer("studio", old),
  b: peer("attic", old),
  c: peer("", old, { online: false }),
  d: peer("cellar", {
    ...old,
    job: { state: "installing", version: "1.0.1" },
  }),
  ffff111122223333: peer("", { ...old, job: { state: "failed" } }),
});
assert.equal(
  news(cluster).body,
  "Install it on studio, attic and ffff1111 from MindCluster’s Cluster page.",
);
// Each release is said once.
assert.equal(news(cluster, ["update 1.0.1"]), null);
assert.equal(news(cluster, ["update 1.0.0"]).key, "update 1.0.1");

// A release this version can’t install is said once too, after one it can.
const ahead = status({ me: peer("studio", { ...old, unsupported: "1.0.2" }) });
assert.equal(news(ahead).key, "update 1.0.1");
assert.deepEqual(news(ahead, ["update 1.0.1"]), {
  key: "release 1.0.2",
  title: "SGLang 1.0.2 was released",
  body: "MindCluster 0.6.1 can’t install it yet. Look for a newer MindCluster in Settings.",
});
assert.equal(news(ahead, ["update 1.0.1", "release 1.0.2"]), null);
// Once a newer MindCluster can install it, that is news again.
const able = status({ me: peer("studio", { ...old, update: "1.0.2" }) });
assert.equal(news(able, ["release 1.0.2"]).key, "update 1.0.2");

// A peer’s words reach the notification only as a version.
const odd = { ...old, update: "<b>9</b>", unsupported: "soon" };
assert.equal(news(status({ me: peer("studio", odd) })), null);
console.log("SGLang notices passed");
