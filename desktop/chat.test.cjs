// The Chat studio's data: stored items into turns, streams, thinking, tools, files,
// effort and History's groups, with no window. Run: node chat.test.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const bundle = buildSync({
  entryPoints: [path.join(__dirname, "src/chat-model.ts")],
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
const chat = loaded.exports;
const steps = (reply, now = 0) =>
  chat.stepsOf(reply, now).map((s) => [s.kind, s.ms && Math.round(s.ms)]);

const user = (id, content) => ({ id, type: "message", role: "user", content });
const wrote = (id, text, run) => ({
  id,
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
  run,
});

/* Stored items */

const file = chat.wrapFile('a "b".log', "one\ntwo");
assert.equal(file, '<file name="a _b_.log">\none\ntwo\n</file>');
const items = [
  user("m1", "Plain text"),
  // From before thinking and times were kept.
  wrote("m2", "An old reply"),
  user("m3", [
    { type: "input_image", file_id: "file_aa" },
    { type: "input_text", text: file },
    { type: "input_text", text: "Why?" },
  ]),
  {
    id: "r1",
    type: "reasoning",
    content: [{ type: "reasoning_text", text: "Hmm" }],
    run: { model: "arete", wait_ms: 500, ms: 2000 },
  },
  {
    id: "c1",
    type: "function_call",
    call_id: "call_1",
    name: "mcp_00ff",
    arguments: '{"a":1}',
    run: { model: "arete", ms: 100, input_tokens: 90, output_tokens: 20 },
  },
  {
    id: "o1",
    type: "function_call_output",
    call_id: "call_1",
    output: "found",
    run: { server: "Logs", tool: "search", status: "completed", ms: 900 },
  },
  wrote("m4", "Because.", {
    model: "arete",
    wait_ms: 20,
    ms: 1000,
    input_tokens: 200,
    output_tokens: 11,
  }),
];
const turns = chat.turnsOf(items);
assert.deepEqual(
  turns.map((t) => [t.role, t.key]),
  [
    ["user", "m1"],
    ["assistant", "m2"],
    ["user", "m3"],
    ["assistant", "r1"],
  ],
);
assert.equal(turns[0].text, "Plain text");
assert.equal(turns[2].text, "Why?");
assert.deepEqual(
  turns[2].files.map((f) => [f.kind, f.name, f.fileId, f.text]),
  [
    ["image", "Attached image", "file_aa", undefined],
    ["text", "a _b_.log", undefined, "one\ntwo"],
  ],
);
assert.equal(chat.written(turns[1]), "An old reply");
assert.deepEqual(steps(turns[1]), [["answer", undefined]]);
assert.equal(chat.rateOf(turns[1]), "");
const reply = turns[3];
assert.equal(reply.model, "arete");
// A wait too short to notice has no mark, and a tool's time includes writing the call.
assert.deepEqual(steps(reply), [
  ["wait", 500],
  ["think", 2000],
  ["tool", 1000],
  ["answer", 1000],
]);
const tool = chat.stepsOf(reply, 0)[2];
assert.deepEqual(
  [tool.tool, tool.server, tool.status, tool.output],
  ["search", "Logs", "completed", "found"],
);
assert.equal(chat.rateOf(reply), "31 tok, 10 tok/s");
assert.equal(chat.usedBy(turns), 211, "the last request, in and out");
assert.equal(chat.branchPoint(reply), "m4");
// A call that was interrupted has only the name the daemon made up.
const cut = chat.turnsOf([items[4], { ...items[5], run: undefined }])[0];
assert.equal(chat.stepsOf(cut, 0)[0].tool, "Tool");

/* A stream */

let live = {
  key: "k",
  role: "assistant",
  model: "arete",
  items: [],
  pending: [],
  asked: 1000,
  tools: { mcp_00ff: { tool: "search", server: "Logs" } },
  state: "live",
};
assert.deepEqual(steps(live, 1400), [["wait", 400]]);
live = chat.feed(live, "Let me ", "think", 0, 1500);
live = chat.feed(live, "see", "think", 0, 1600);
live = chat.feed(live, "mcp_00ff", "call", 1, 2500);
live = chat.feed(live, '{"a"', "args", 1, 2600);
live = chat.feed(live, ":1}", "args", 1, 2700);
assert.deepEqual(steps(live, 3000), [
  ["wait", 500],
  ["think", 1000],
  ["tool", 500],
]);
const [, thought, calling] = chat.stepsOf(live, 3000);
assert.equal(thought.text, "Let me see");
assert.deepEqual(
  [calling.tool, calling.server, calling.args, calling.live],
  ["search", "Logs", '{"a":1}', true],
);
// The stored items take their place, with the same times.
const [, , , think, call] = items;
const settled = chat.settle(live, {
  output: [
    { ...think, run: undefined },
    { ...call, run: undefined },
  ],
  usage: { input_tokens: 9, output_tokens: 7 },
  begun: { 0: 500, 1: 1500 },
  ms: 2000,
});
assert.deepEqual(steps(settled, 3000), [
  ["wait", 500],
  ["think", 1000],
  ["tool", 500],
]);
assert.equal(settled.pending.length, 0);
assert.equal(settled.items[1].run.output_tokens, 7);
// SGLang holds text back while it might be a tool call, so a step begins when the last
// one ends. The blank line a model writes before a call is no answer.
let held = { ...live, pending: [] };
held = chat.feed(held, "Hmm", "think", 0, 1500);
held = chat.feed(held, "", "end", 0, 2500);
assert.deepEqual(steps(held, 2700).at(-1), ["think", 1200]);
held = chat.feed(held, "\n\n", "text", 1, 4000);
assert.deepEqual(steps(held, 4000).at(-1)[0], "think");
held = chat.feed(held, "", "end", 1, 4000);
held = chat.feed(held, "mcp_00ff", "call", 2, 4000);
const heldSteps = [
  ["wait", 500],
  ["think", 1000],
  ["tool", 2500],
];
assert.deepEqual(steps(held, 5000), heldSteps);
const blank = {
  type: "message",
  content: [{ type: "output_text", text: "\n" }],
};
const stored = chat.settle(held, {
  output: [think, blank, call],
  begun: { 0: 500, 1: 1500, 2: 3000, 3: 4000 },
  ms: 4000,
});
assert.deepEqual(steps(stored, 5000), heldSteps);
let burst = chat.feed({ ...live, pending: [] }, "Hmm", "think", 0, 1500);
burst = chat.feed(burst, "", "end", 0, 2500);
burst = chat.feed(burst, "\n\nAll at once", "text", 1, 5500);
assert.deepEqual(steps(burst, 5500).at(-1), ["answer", 3000]);
// A reply that is only blank still has a step.
assert.deepEqual(steps({ ...stored, items: [blank] }), [["answer", undefined]]);
// A running tool counts up, and a stopped reply keeps what it had.
const running = { ...settled, running: { call: "call_1", began: 3000 } };
assert.deepEqual(steps(running, 4000).at(-1), ["tool", 1500]);
const halted = chat.halt(live, 3000);
assert.equal(halted.state, "done");
assert.equal(halted.items.length, 2);
assert.equal(chat.feed(halted, "late", "text", 2, 3100), halted);

/* Thinking in tags */

for (const [text, thought, rest] of [
  ["<think>\nA\n</think>\n\nB", "A", "B"],
  // Templates that open the tag themselves.
  ["A\n</think>\n\nB", "A", "B"],
  ["<think>\nStill going", "Still going", ""],
  ["No tags", "", "No tags"],
  ["Close it with `</think>` in code", "", "Close it with `</think>` in code"],
])
  assert.deepEqual(chat.splitThinking(text), { thought, rest }, text);
assert.deepEqual(chat.splitThinking("<thi", true), { thought: "", rest: "" });
assert.deepEqual(chat.splitThinking("<thi"), { thought: "", rest: "<thi" });
const tagged = chat.turnsOf([
  wrote("t", "<think>AAA</think>B", { ms: 400 }),
])[0];
assert.deepEqual(steps(tagged), [
  ["think", 300],
  ["answer", 100],
]);
assert.equal(chat.written(tagged), "B");

/* Effort */

const toggle = { thinking: "switchable", switch: "toggle", efforts: [] };
const levels = { ...toggle, efforts: ["low", "xhigh"], default: "xhigh" };
const names = (options) => chat.effortsOf(options).map(([value]) => value);
assert.deepEqual(names(undefined), []);
assert.deepEqual(names({ thinking: "never", efforts: ["low"] }), []);
assert.deepEqual(names(levels), ["none", "low", "xhigh"]);
assert.equal(chat.effortNow(levels, undefined), "xhigh");
assert.equal(chat.effortNow(levels, "low"), "low");
assert.equal(chat.effortNow(levels, "gone"), "xhigh", "a level it lost");
assert.equal(chat.effortLabel(levels, undefined), "Extra high");
assert.equal(chat.effortLabel(levels, "none"), "No thinking");
assert.equal(names({ ...toggle, default: "off" }).length, 2, "off and on");
assert.deepEqual(names({ thinking: "always", efforts: ["low", "high"] }), [
  "low",
  "high",
]);

/* Messages and errors */

(async () => {
  const url = async (f) => (f.blob ? "data:image/png;base64,AA" : null);
  const files = [
    { id: "1", kind: "text", name: "a.log", size: 1, text: "x" },
    { id: "2", kind: "image", name: "a.png", size: 1, blob: {} },
  ];
  const sent = await chat.message("Look", files, url);
  assert.equal(sent.role, "user");
  assert.deepEqual(sent.content.map((p) => p.type).sort(), [
    "input_image",
    "input_text",
    "input_text",
  ]);
  assert.equal(sent.content.at(-1).text, "Look");
  // A private chat goes whole each time, without the reply that hasn't come.
  const said = { key: "a", role: "user", text: "Look", files };
  const whole = await chat.transcript([said, settled, live], url);
  assert.equal(whole[0].role, "user");
  assert.ok(!whole.some((item) => item.run), "times stay in the window");

  assert.ok(
    chat.tooLong(
      "Input length (9000 tokens) exceeds the maximum allowed length (8192 tokens)",
    ),
  );
  assert.ok(!chat.tooLong("Worker is not ready"));
  assert.equal(chat.pretty('{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(chat.pretty("{oops"), "{oops");

  /* History */

  const at = new Date(2026, 5, 17, 15, 0).getTime(); // A Wednesday
  const day = 24 * 3600 * 1000;
  const one = (id, last_at, metadata = { label: id }) => ({
    id,
    last_at,
    metadata,
  });
  const all = [
    one("month", at - 30 * day),
    one("now", at - 60000),
    one("yesterday", at - day),
    one("kept", at - 40 * day, { label: "Kept", pinned: "true" }),
    one("days", at - 3 * day),
  ];
  assert.deepEqual(
    chat
      .groupChats(all, "", at)
      .map((g) => [g.label, g.chats.map((c) => c.id).join()]),
    [
      ["Pinned", "kept"],
      ["Today", "now"],
      ["Yesterday", "yesterday"],
      ["This week", "days"],
      ["Older", "month"],
    ],
  );
  assert.deepEqual(
    chat.groupChats(all, "  KEP ", at).map((g) => g.chats.length),
    [1],
  );
  assert.deepEqual(chat.groupChats(all, "nothing", at), []);
  console.log("chat ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
