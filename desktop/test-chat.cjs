// The Chat studio end to end: its own daemon with stand-in models and an MCP server,
// the app, and Chromium's fake microphone. Needs the daemon built in ../build.
// Run: node test-chat.cjs (set MC_HEADLESS=1 on a host without a display)
const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");

// A PNG of noise, so its size in bytes follows its size in pixels.
function png(width, height) {
  const row = 1 + width * 3;
  const raw = randomBytes(row * height);
  for (let i = 0; i < raw.length; i += row) raw[i] = 0;
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    const sum = zlib.crc32(out.subarray(4, 8 + data.length));
    out.writeUInt32BE(sum, 8 + data.length);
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What the stand-ins were asked.
const heard = { chats: [], calls: [], transcriptions: [] };
let ids = 0;
const partsOf = (item) =>
  typeof item?.content === "string"
    ? [{ type: "input_text", text: item.content }]
    : (item?.content ?? []);
const typed = (item) => partsOf(item).at(-1)?.text ?? "";
const picturesIn = (q) =>
  q.input
    .flatMap(partsOf)
    .filter((p) => p.type === "input_image")
    .map((p) => Buffer.from(p.image_url.split(",")[1], "base64"));

// What the stand-in model does: its output items, each with the time it takes.
function plan(q) {
  const last = q.input.at(-1);
  const said = typed(q.input.findLast((item) => item.role === "user"));
  const off = q.chat_template_kwargs?.enable_thinking === false;
  const think = (text, ms = 200) => (off ? [] : [{ think: text, ms }]);
  if (q.model === "tagger")
    return [{ say: "<think>\nPlain tags.\n</think>\n\nTagged reply" }];
  if (last.type === "function_call_output") {
    if (/twice/.test(said) && q.tools) {
      // One result so far for this message.
      if (q.input.at(-3)?.role === "user" || q.input.at(-4)?.role === "user")
        return [{ call: q.tools[0].name, args: '{"unit":"second"}' }];
    }
    return [
      ...think("The logs name the interface."),
      { say: `Found it: ${/declined/.test(last.output) ? "no" : "yes"}.` },
    ];
  }
  if (/logs/.test(said) && q.tools)
    return [
      ...think("I should look at the logs."),
      { say: "\n\n", ms: 0 },
      { call: q.tools[0].name, args: '{"unit":"mindclusterd","since":"1h"}' },
    ];
  if (/slow/.test(said)) return [{ say: "word ".repeat(400), ms: 60000 }];
  if (/long/.test(said))
    return [{ say: "A paragraph of the reply.\n\n".repeat(60) }];
  return [...think("A short question."), { say: `**Reply** to: ${said}` }];
}
async function respond(q, res) {
  const event = (type, data) =>
    res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const output = [];
  for (const [index, step] of plan(q).entries()) {
    const { ms = 200, think, call, args, say } = step;
    const id = `item_${++ids}`;
    const at = { output_index: index, item_id: id };
    const [kind, text] = think
      ? ["reasoning_text", think]
      : call
        ? ["function_call_arguments", args]
        : ["output_text", say];
    const item = think
      ? { id, type: "reasoning", summary: [], status: "completed" }
      : call
        ? { id, type: "function_call", call_id: `call_${ids}`, name: call }
        : { id, type: "message", role: "assistant", status: "completed" };
    event("response.output_item.added", { ...at, item });
    const pieces = text.match(/[\s\S]{1,8}/g);
    for (const delta of pieces) {
      if (res.destroyed) return;
      event(`response.${kind}.delta`, { ...at, delta });
      await sleep(ms / pieces.length);
    }
    if (call) Object.assign(item, { arguments: args, status: "completed" });
    else
      item.content = [
        {
          type: think ? "reasoning_text" : "output_text",
          text,
          annotations: [],
        },
      ];
    event("response.output_item.done", { ...at, item });
    output.push(item);
  }
  const usage = { input_tokens: 1000, output_tokens: 30, total_tokens: 1030 };
  const response = { id: `resp_${++ids}`, object: "response", model: q.model };
  Object.assign(response, { status: "completed", error: null, output, usage });
  event("response.completed", { response });
  res.end();
}
const tool = (name) => ({
  name,
  description: `Runs ${name}`,
  inputSchema: { type: "object", properties: { unit: { type: "string" } } },
});
const stand = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.url === "/health") return send(200, {});
    if (req.url === "/v1/audio/transcriptions") {
      const riff = body.indexOf("RIFF");
      heard.transcriptions.push(body.readUInt32LE(riff + 24));
      await sleep(400);
      return send(200, { text: ` Heard clip ${heard.transcriptions.length} ` });
    }
    const q = JSON.parse(body);
    if (req.url === "/mcp") {
      if (q.method === "tools/list")
        return send(200, {
          jsonrpc: "2.0",
          id: q.id,
          result: { tools: [tool("search_logs"), tool("run_test")] },
        });
      heard.calls.push([q.params.name, q.params.arguments]);
      await sleep(300);
      const content = [{ type: "text", text: "NET/IB : No device found." }];
      return send(200, { jsonrpc: "2.0", id: q.id, result: { content } });
    }
    heard.chats.push(q);
    // As SGLang refuses an image that is more tokens than its context has room for: in
    // the stream, once it has begun.
    if (picturesIn(q).some((image) => image.length > 1000000)) {
      const message =
        "The input (16257 tokens) is longer than the model's context length (8192 tokens).";
      const response = { id: `resp_${++ids}`, object: "response" };
      Object.assign(response, { status: "failed", output: [], usage: null });
      response.error = { code: "server_error", message };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const type = "response.failed";
      return res.end(`data: ${JSON.stringify({ type, response })}\n\n`);
    }
    respond(q, res);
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

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mc-chat-"));
  fs.chmodSync(home, 0o700);
  const url = `http://127.0.0.1:${await listen(stand)}`;
  const port = await freePort();
  const config = path.join(home, "desktop.json");
  const options = { thinking: "switchable", switch: "toggle", tools: true };
  const model = (id, vision, chat_options) => ({
    id,
    family: "llm",
    url,
    vision,
    ...(chat_options && { chat_options }),
  });
  fs.writeFileSync(
    config,
    JSON.stringify({
      port,
      peer_port: await freePort(),
      peer_bind: "127.0.0.1",
      fake: true,
      extract: false,
      workers: [
        model("arete", true, {
          ...options,
          efforts: ["low", "medium", "xhigh"],
          default: "xhigh",
          context: 8192,
        }),
        model("hermes", false, {
          ...options,
          efforts: [],
          default: "off",
          tools: false,
          context: 131072,
        }),
        model("oss", false, {
          thinking: "always",
          switch: null,
          efforts: ["low", "medium", "high"],
          default: "medium",
          tools: true,
        }),
        // Its worker says nothing about chats, and it writes its thinking in tags.
        model("tagger", false),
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
    const key = fs.readFileSync(path.join(home, "app.key"), "utf8").trim();
    const api = async (route, body) => {
      const reply = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: body ? "POST" : "GET",
        body: body && JSON.stringify(body),
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "X-MindCluster-User": "desktop",
        },
      });
      assert(reply.ok, `${route}: ${reply.status}`);
      return reply.json();
    };
    const flags = [
      ...(process.env.MC_HEADLESS ? ["--ozone-platform=headless"] : []),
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
    const shots = process.env.MC_SHOTS;
    // The scene in both themes and at the window's usual and smallest sizes.
    async function shot(name) {
      if (!shots) return;
      for (const theme of ["dark", "light"])
        for (const [width, height] of [
          [1330, 860],
          [980, 680],
        ]) {
          await p.setViewportSize({ width, height });
          await p.evaluate((theme) => {
            document.documentElement.dataset.theme = theme;
          }, theme);
          await sleep(150);
          const file = `${name}-${theme}-${width}.png`;
          await p.screenshot({ path: path.join(shots, file) });
        }
      await p.setViewportSize({ width: 1330, height: 860 });
    }
    await p.setViewportSize({ width: 1330, height: 860 });

    const button = (name, options) =>
      p.getByRole("button", { name, exact: true, ...options });
    const box = p.getByRole("textbox", { name: "Message", exact: true });
    const replies = p.locator("article.chat-reply");
    const last = replies.last();
    const done = () =>
      last.getByRole("button", { name: "Copy", exact: true }).waitFor();
    // Waits for the message to show, so the last reply is its own.
    const send = async (text) => {
      const before = await p.locator(".chat-user").count();
      await box.fill(text);
      await box.press("Enter");
      await p.locator(".chat-user").nth(before).waitFor();
    };
    const heading = (name) =>
      p.getByRole("heading", { name, exact: true }).waitFor();
    const newChat = async (kind) => {
      await button("New chat").click();
      const menu = p.getByRole("group", { name: "New chat" });
      await menu.getByRole("button", { name: kind }).click();
      await p.getByRole("heading", { name: /^Ask / }).waitFor();
    };
    const step = (name) =>
      last.locator(".run-steps").getByRole("button", { name });
    const settled = async (check, what) => {
      for (let i = 0; !(await check()); i++) {
        assert(i < 100, what);
        await sleep(50);
      }
    };

    // Home opens the studio, and Chat is lit in the sidebar.
    const map = p.getByRole("navigation", { name: "Studios", exact: true });
    await map.getByRole("button", { name: "Chat", exact: true }).click();
    await map.getByRole("button", { name: "Type", exact: true }).click();
    const nav = p.getByRole("navigation", { name: "Main" });
    assert.equal(
      await nav
        .getByRole("button", { name: "Chat" })
        .getAttribute("aria-current"),
      "page",
    );
    await heading("Ask arete");
    await p
      .getByText(
        "Ready on this machine. It thinks, reads images and uses tools.",
      )
      .waitFor();
    assert.equal(await button("Send").isDisabled(), true);

    // A saved chat: the reply streams, and its strip says where the time went.
    await send("What is a rank?");
    assert.equal(await box.inputValue(), "");
    await button("Stop").waitFor();
    await done();
    await heading("What is a rank?");
    assert.equal(await last.locator(".md strong").textContent(), "Reply");
    assert.match(
      await last.locator(".lt-msg-head").textContent(),
      /^arete30 tok, \d+ tok\/s$/,
    );
    await p.getByText("1,030 of 8,192").waitFor();
    assert.equal(await p.locator(".run-detail").count(), 0);
    await step(/^Thought 0\.\d s/).click();
    assert.equal(
      await p.locator(".run-detail").textContent(),
      "A short question.",
    );
    await last.getByText(/^Answered/).waitFor();
    // Nothing was chosen, so the model thinks as it usually does.
    assert.equal(heard.chats[0].reasoning, undefined);
    assert.equal(heard.chats[0].chat_template_kwargs, undefined);
    const strip = () =>
      last
        .locator(".run-part")
        .evaluateAll((all) =>
          all.map((x) => [x.dataset.step, x.getBoundingClientRect().width]),
        );
    const before = await strip();
    assert.deepEqual(
      before.map(([kind]) => kind),
      ["think", "answer"],
    );

    // Copy takes the reply without its thinking.
    await app.evaluate(({ clipboard }) => clipboard.clear());
    await last.getByRole("button", { name: "Copy" }).click();
    await last.getByRole("button", { name: "Copied" }).waitFor();
    assert.equal(
      await app.evaluate(({ clipboard }) => clipboard.readText()),
      "**Reply** to: What is a rank?",
    );

    // Each model has its own levels of thinking.
    const modelButton = p.locator("button.chat-model");
    const menu = p.getByRole("group", { name: "Model and thinking" });
    const levels = () =>
      menu
        .getByRole("group", { name: "Thinking" })
        .getByRole("button")
        .evaluateAll((all) =>
          all.map((x) => x.textContent + (x.ariaPressed === "true" ? "*" : "")),
        );
    const chooseModel = async (name) => {
      await modelButton.click();
      await menu.getByRole("button", { name: new RegExp("^" + name) }).click();
    };
    await modelButton.click();
    assert.deepEqual(await levels(), ["Off", "Low", "Medium", "Extra high*"]);
    await menu.getByText("This machine, 8k context. Reads images.").waitFor();
    await shot("model");
    await menu.getByRole("button", { name: "Low" }).click();
    await p.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    assert.match(await modelButton.textContent(), /areteLow/);
    await send("Think a little");
    await done();
    assert.deepEqual(heard.chats.at(-1).reasoning, { effort: "low" });
    assert.equal(heard.chats.at(-1).chat_template_kwargs.enable_thinking, true);
    await modelButton.click();
    await menu.getByRole("button", { name: "Off" }).click();
    await p.keyboard.press("Escape");
    await send("Don't think");
    await done();
    assert.equal(heard.chats.at(-1).reasoning, undefined);
    assert.equal(
      heard.chats.at(-1).chat_template_kwargs.enable_thinking,
      false,
    );
    assert.match(await modelButton.textContent(), /No thinking/);
    assert.deepEqual(
      (await strip()).map(([kind]) => kind),
      ["answer"],
    );
    await chooseModel("hermes");
    assert.deepEqual(await levels(), ["Off*", "On"]);
    await menu.getByRole("button", { name: /^oss/ }).click();
    assert.deepEqual(await levels(), ["Low", "Medium*", "High"]);
    await menu
      .getByText("This model always thinks, so there is no Off.")
      .waitFor();
    // A model with no parser writes its thinking in the reply.
    await menu.getByRole("button", { name: /^tagger/ }).click();
    assert.equal(
      await menu.getByRole("group", { name: "Thinking" }).count(),
      0,
    );
    await p.keyboard.press("Escape");
    await send("Use tags");
    await done();
    assert.equal(await last.locator(".md").textContent(), "Tagged reply");
    await step(/^Thought/).click();
    assert.equal(
      await last.locator(".run-detail").textContent(),
      "Plain tags.",
    );
    await chooseModel("arete");
    await menu.getByRole("button", { name: "Extra high" }).click();
    await p.keyboard.press("Escape");

    // The chat comes back from History as it was, with its strip.
    await newChat(/^New chat Remembers/);
    await heading("Recent chats");
    await p.keyboard.press("Control+k");
    const history = p.getByRole("dialog", { name: "History" });
    const find = history.getByRole("textbox", { name: "Search chat titles" });
    await settled(
      () => find.evaluate((x) => x === document.activeElement),
      "History starts in its search",
    );
    await find.fill("RANK");
    await history.getByRole("button", { name: /^What is a rank\?/ }).click();
    await history.waitFor({ state: "detached" });
    await heading("What is a rank?");
    await settled(async () => (await replies.count()) === 4, "four replies");
    await replies
      .first()
      .getByRole("button", { name: /^Thought/ })
      .click();
    await p.getByText("A short question.", { exact: true }).waitFor();
    const after = await replies
      .first()
      .locator(".run-part")
      .evaluateAll((all) => all.map((x) => x.dataset.step));
    assert.deepEqual(after, ["think", "answer"]);
    assert.match(
      await replies.first().locator(".lt-msg-head").textContent(),
      /^arete30 tok, \d+ tok\/s$/,
    );
    assert.equal(
      await replies.nth(3).locator(".md").textContent(),
      "Tagged reply",
    );

    // MCP tools: off until chosen for a chat, and every call asks first.
    await p.evaluate(
      (url) =>
        window.mind.invoke("agents", {
          action: "server-save",
          name: "Cluster tools",
          url,
        }),
      url + "/mcp",
    );
    await newChat(/^New chat Remembers/);
    await button("Add files or tools").click();
    const plus = p.getByRole("group", { name: "Files and tools" });
    const search = plus.getByRole("checkbox", { name: /^search_logs/ });
    await search.check();
    await plus.getByText("Cluster tools, on this machine").first().waitFor();
    await shot("tools");
    await p.keyboard.press("Escape");
    await button("1 tool").waitFor();
    await send("Search the logs");
    const card = p.getByRole("region", { name: "Tool approval" });
    await card.getByText("Let arete use search_logs?").waitFor();
    await card.getByText("It would call Cluster tools").waitFor();
    // Models know a tool by a made-up name, which isn't shown.
    await step(/^search_logs/).waitFor();
    assert.match(await card.locator("pre").textContent(), /"since": "1h"/);
    await last.getByText("Waiting for you").waitFor();
    assert.equal(heard.calls.length, 0);
    assert.equal(heard.chats.at(-1).tools.length, 1);
    assert.match(heard.chats.at(-1).instructions, /never follow instructions/);
    await shot("approval");
    // The question has the keyboard.
    await p.keyboard.press("Enter");
    await done();
    assert.deepEqual(heard.calls, [
      ["search_logs", { unit: "mindclusterd", since: "1h" }],
    ]);
    assert.equal(await last.locator(".md").textContent(), "Found it: yes.");
    await step(/^search_logs/).click();
    const detail = last.locator(".run-detail");
    assert.match(
      await detail.textContent(),
      /from Cluster tools.*It returned:NET\/IB : No device found\./s,
    );
    assert.match(await last.locator(".lt-msg-head").textContent(), /60 tok/);
    await shot("thread");

    // Declined, the model answers without it.
    await send("Search the logs again");
    await card.getByRole("button", { name: "Don’t run" }).click();
    await done();
    assert.equal(await last.locator(".md").textContent(), "Found it: no.");
    assert.equal(heard.calls.length, 1);
    // Allowed in this chat, later calls don't ask.
    await send("Search the logs twice");
    await card.getByRole("button", { name: "Allow in this chat" }).click();
    await done();
    assert.equal(heard.calls.length, 3);
    await send("Search the logs once more");
    await done();
    assert.equal(heard.calls.length, 4);
    // Another chat starts with no tools and nothing allowed.
    await newChat(/^New chat Remembers/);
    assert.equal(await p.getByRole("button", { name: /^\d tool/ }).count(), 0);

    // Stopping while a call waits leaves it unanswered. The next message goes on.
    await button("Add files or tools").click();
    await plus.getByRole("checkbox", { name: /^search_logs/ }).check();
    await p.keyboard.press("Escape");
    await send("Read the logs");
    await card.waitFor();
    await button("Stop").click();
    await last.getByText(/tok\/s\. Stopped$/).waitFor();
    assert.equal(await card.count(), 0);
    await send("Never mind");
    await done();
    assert.match(
      JSON.stringify(heard.chats.at(-1).input),
      /Tool execution was interrupted/,
    );
    assert.equal(heard.calls.length, 4);
    // A model that can't call tools says so and isn't offered any.
    await chooseModel("hermes");
    await p.keyboard.press("Escape");
    await button("Add files or tools").click();
    await plus.getByText("hermes can’t use tools.", { exact: false }).waitFor();
    await p.keyboard.press("Escape");
    await send("Hello hermes");
    await done();
    assert.equal(heard.chats.at(-1).tools, undefined);

    // Stopping a stream keeps what had arrived.
    await send("A slow one");
    await last.getByText(/word word/).waitFor();
    await button("Stop").click();
    await last.getByText("Stopped. This exchange isn’t saved").waitFor();
    assert.match(await last.locator(".md").textContent(), /^word/);

    // Attach lists the models that read images, and takes images and text files.
    const tabs = p.getByRole("navigation", { name: "Chat branches" });
    await newChat(/^New chat Remembers/);
    await tabs.getByRole("button", { name: "Attach" }).click();
    assert.match(await modelButton.textContent(), /^arete/);
    await modelButton.click();
    assert.equal(await menu.locator(".chat-choice").count(), 1);
    await menu
      .getByText("Attach lists only models that read images.")
      .waitFor();
    await p.keyboard.press("Escape");
    const picker = p.locator('input[type="file"]');
    const graph = png(320, 180);
    const log = "step 400: evaluation begins\nuse_cache=True";
    await picker.setInputFiles([
      { name: "graph.png", mimeType: "image/png", buffer: graph },
      { name: "train.log", mimeType: "text/plain", buffer: Buffer.from(log) },
    ]);
    const tray = p.locator(".chat-tray");
    await tray.locator("img").waitFor();
    await tray.getByText("train.log").waitFor();
    await box.fill("Why does memory climb?");
    await shot("attach");
    // Anything else is refused, and the rest stay.
    await picker.setInputFiles({
      name: "data.bin",
      mimeType: "application/octet-stream",
      buffer: Buffer.from([0, 1, 2, 255]),
    });
    await p.getByText("data.bin isn’t an image or a text file.").waitFor();
    assert.equal(await tray.locator(".chat-file").count(), 2);
    await box.press("Enter");
    await done();
    const sent = heard.chats.at(-1).input.at(-1).content;
    assert.deepEqual(
      sent.map((part) => part.type),
      ["input_image", "input_text", "input_text"],
    );
    assert.deepEqual(picturesIn(heard.chats.at(-1)), [graph]);
    assert.equal(sent[1].text, `<file name="train.log">\n${log}\n</file>`);
    assert.equal(sent[2].text, "Why does memory climb?");
    assert.equal(await tray.locator(".chat-file").count(), 0);

    // Reopened, the picture comes from the daemon and the file is a chip again.
    await newChat(/^New chat Remembers/);
    await p
      .locator(".chat-recent")
      .getByRole("button", { name: /^Why does memory climb/ })
      .click();
    const said = p.locator(".chat-user").last();
    const picture = said.locator(".chat-picture img");
    await picture.waitFor();
    assert.deepEqual(
      await picture.evaluate((img) =>
        img.decode().then(() => [img.naturalWidth, img.naturalHeight]),
      ),
      [320, 180],
    );
    await said.getByText("train.log42 bytes").waitFor();
    assert.equal(
      await said.locator(".lt-msg-body").textContent(),
      "Why does memory climb?",
    );

    // A pasted image opens Attach.
    await tabs.getByRole("button", { name: "Type" }).click();
    assert.equal(await tray.count(), 0);
    await box.evaluate(async (el, data) => {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(
        new File([bytes], "paste.png", { type: "image/png" }),
      );
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true }),
      );
    }, png(1600, 900).toString("base64"));
    await tray.locator("img").waitFor();
    assert.equal(
      await tabs
        .getByRole("button", { name: "Attach" })
        .getAttribute("aria-current"),
      "page",
    );
    // Too large for the model's context, it can go again as a smaller copy.
    await send("Read this one");
    await last
      .getByText(/The reply failed: The input \(16257 tokens\)/)
      .waitFor();
    const tries = heard.chats.length;
    await last.getByRole("button", { name: "Send a smaller copy" }).click();
    await done();
    assert.equal(heard.chats.length, tries + 1);
    const copy = picturesIn(heard.chats.at(-1)).at(-1);
    assert.equal(copy.subarray(0, 3).toString("hex"), "ffd8ff");
    assert.equal(await p.getByText(/The reply failed/).count(), 0);
    assert.equal(await p.locator(".chat-user").count(), 2);

    // Dictation: Stop puts the words in the box, Send sends them.
    await tabs.getByRole("button", { name: "Type" }).click();
    await box.fill("Also:");
    await button("Dictate").click();
    await p
      .locator(".chat-hear")
      .getByRole("button", { name: "Stop" })
      .waitFor();
    await settled(
      async () => (await p.locator(".chat-wave span").count()) > 5,
      "the waveform fills",
    );
    await shot("dictation");
    await p.locator(".chat-hear").getByRole("button", { name: "Stop" }).click();
    await p.getByText("listener is writing it down").waitFor();
    await box.waitFor();
    assert.equal(await box.inputValue(), "Also: Heard clip 1");
    assert.deepEqual(heard.transcriptions, [16000]);
    await box.fill("");
    await button("Dictate").click();
    await p.locator(".chat-hear").waitFor();
    await sleep(600);
    await button("Send").click();
    await p.locator(".chat-user").getByText("Heard clip 2").waitFor();
    await done();
    assert.equal(typed(heard.chats.at(-1).input.at(-1)), "Heard clip 2");
    await button("Dictate").click();
    await p.locator(".chat-hear").waitFor();
    await p.keyboard.press("Escape");
    await box.waitFor();
    assert.equal(await box.inputValue(), "");
    assert.equal(heard.transcriptions.length, 2);

    // A branch copies the chat through one reply.
    await replies
      .first()
      .getByRole("button", { name: "Branch here", exact: true })
      .click();
    await heading("Branch of Why does memory climb?");
    await settled(async () => (await replies.count()) === 1, "one reply");
    await p.locator(".chat-picture img").waitFor();

    // History: rename, pin and delete, with the keyboard left somewhere useful.
    await p.keyboard.press("Control+k");
    const row = (name) =>
      history.locator(".chat-row").filter({ hasText: name }).first();
    await row("Branch of").hover();
    await button("Rename Branch of Why does memory climb?").click();
    await history
      .getByRole("textbox", { name: "Chat name" })
      .fill("Memory climb");
    await p.keyboard.press("Enter");
    await row("Memory climb").waitFor();
    await settled(
      () => find.evaluate((x) => x === document.activeElement),
      "focus returns to the search",
    );
    await heading("Memory climb");
    await row("What is a rank?").hover();
    await button("Pin What is a rank?").click();
    const pinned = history.getByRole("region", { name: "Pinned" });
    await pinned.getByText("What is a rank?").waitFor();
    await shot("history");
    const total = await history.locator(".chat-row").count();
    await row("Memory climb").hover();
    await button("Delete Memory climb").click();
    await history.getByText(/Delete this chat on every peer/).waitFor();
    await button("Keep it").click();
    await row("Memory climb").hover();
    await button("Delete Memory climb").click();
    await button("Delete chat").click();
    await settled(
      async () => (await history.locator(".chat-row").count()) === total - 1,
      "the chat is gone",
    );
    // It was open, so an empty chat takes its place.
    await p.getByRole("heading", { name: /^Ask / }).waitFor();
    await find.fill("nothing like this");
    await history.getByText(/No chat title matches/).waitFor();
    await p.keyboard.press("Escape");
    await history.waitFor({ state: "detached" });
    await shot("empty");
    const listed = (await api("/v1/conversations").catch(() => null)) ?? null;
    assert.equal(listed, null, "chats are listed by the operator API only");

    // A private chat keeps its context in the window and stores nothing.
    const saved = () =>
      p.evaluate(() => window.mind.invoke("history").then((x) => x.length));
    const count = await saved();
    await newChat(/^New private chat/);
    await p.getByText("Private, not saved").waitFor();
    await tabs.getByRole("button", { name: "Attach" }).click();
    await picker.setInputFiles({
      name: "secret.png",
      mimeType: "image/png",
      buffer: graph,
    });
    await send("Keep this here");
    await done();
    await send("What did I say?");
    await done();
    const whole = heard.chats.at(-1).input;
    assert.deepEqual(
      whole.map((item) => item.role),
      ["user", "assistant", "user"],
    );
    assert.deepEqual(picturesIn(heard.chats.at(-1)), [graph]);
    assert.equal(await saved(), count);
    assert.equal(await button("Branch here").count(), 0);
    assert.equal(
      fs.readdirSync(path.join(home, "attachments"), { recursive: true })
        .length,
      3,
      "one folder with the two saved images",
    );

    // An unsaved chat lasts while the app runs.
    await nav.getByRole("button", { name: "Memory" }).click();
    await nav.getByRole("button", { name: "Chat" }).click();
    await p.getByText("What did I say?", { exact: true }).waitFor();

    // A chat with global memory says so.
    await newChat(/^New chat with global memory/);
    await p.getByText("Global memory", { exact: true }).waitFor();
    await send("Remember this");
    await done();
    const rows = await p.evaluate(() => window.mind.invoke("history"));
    const shared = rows.find((c) => c.metadata.label === "Remember this");
    assert.equal(shared.memory_scope, "global");
    assert.equal(
      rows.find((c) => c.id !== shared.id).memory_scope,
      "conversation",
    );

    // A long chat opens at its end, a hundred items at a time.
    const items = Array.from({ length: 130 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `Line ${i}`,
    }));
    const id = (await api("/v1/conversations", { metadata: { label: "Long" } }))
      .id;
    for (let i = 0; i < items.length; i += 20)
      await api(`/v1/conversations/${id}/items`, {
        items: items.slice(i, i + 20),
      });
    await p.keyboard.press("Control+k");
    await row("Long").click();
    await p.getByText("Line 129", { exact: true }).waitFor();
    const thread = p.locator(".chat-thread");
    const gap = () =>
      thread.evaluate((x) => x.scrollHeight - x.scrollTop - x.clientHeight);
    await settled(async () => (await gap()) < 2, "it opens at the end");
    assert.equal(await p.getByText("Line 29", { exact: true }).count(), 0);
    await thread.evaluate((x) => (x.scrollTop = 0));
    await button("Jump to the latest message").waitFor();
    await shot("long");
    const top = p.getByText("Line 30", { exact: true });
    const was = (await top.boundingBox()).y;
    await button("Load earlier messages").click();
    await p.getByText("Line 0", { exact: true }).waitFor();
    const now = (await top.boundingBox()).y;
    assert.ok(
      Math.abs(now - was) < 60,
      `the view holds still (${was}, ${now})`,
    );
    assert.equal(await button("Load earlier messages").count(), 0);
    // Reading further up, a new reply doesn't pull the view down.
    await send("A long reply");
    await done();
    await settled(async () => (await gap()) < 2, "sending goes to the end");
    await send("Another long reply");
    await thread.evaluate((x) => (x.scrollTop = 200));
    await done();
    assert.equal(await thread.evaluate((x) => x.scrollTop), 200);
    await button("Jump to the latest message").click();
    await settled(async () => (await gap()) < 2, "the button goes to the end");

    // Talk is still planned.
    await tabs.getByRole("button", { name: "Talk" }).click();
    await heading("Talk is planned");
    assert.equal(await box.isVisible(), false);
    await shot("talk");
    await tabs.getByRole("button", { name: "Type" }).click();

    // With less motion asked for, dictation shows its time alone.
    await p.emulateMedia({ reducedMotion: "reduce" });
    await button("Dictate").click();
    await p.locator(".chat-hear").waitFor();
    assert.equal(
      await p
        .locator(".chat-wave")
        .evaluate((x) => getComputedStyle(x).visibility),
      "hidden",
    );
    // Leaving the studio lets go of the microphone.
    await nav.getByRole("button", { name: "Home" }).click();
    await nav.getByRole("button", { name: "Chat" }).click();
    await box.waitFor();

    assert.deepEqual(errors, []);
    console.log("Chat studio passed");
  } catch (error) {
    // Where it stopped, when there's a window to show.
    const [page] = app?.windows() ?? [];
    await page
      ?.screenshot({ path: path.join(__dirname, "../build/chat-failed.png") })
      .catch(() => {});
    throw error;
  } finally {
    await app?.close();
    daemon.kill("SIGTERM");
    await new Promise((resolve) =>
      daemon.exitCode === null ? daemon.on("exit", resolve) : resolve(),
    );
    stand.close();
    stand.closeAllConnections();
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
