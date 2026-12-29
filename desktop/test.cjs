const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
// A stand-in for GitHub's release list, so checking for updates stays local.
function github() {
  const server = http.createServer((request, reply) => {
    if (request.url.startsWith("/repos/SmirkingKitsune/MindCluster/releases")) {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const asset = (name, size) => ({
        name,
        size,
        state: "uploaded",
        browser_download_url: `${origin}/${name}`,
      });
      reply.setHeader("Content-Type", "application/json");
      reply.end(
        JSON.stringify([
          {
            tag_name: "v99.0.0",
            name: "MindCluster 99.0.0",
            prerelease: true,
            published_at: "2026-12-30T10:00:00Z",
            body: "**Faster** everything.",
            assets: [
              asset(`MindCluster-linux-${process.arch}.tar.gz`, 125000000),
              asset("SHA256SUMS", 300),
              asset("SHA256SUMS.sig", 64),
            ],
          },
        ]),
      );
    } else {
      reply.statusCode = 404;
      reply.end();
    }
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server)),
  );
}
async function main() {
  assert(
    process.env.MINDCLUSTER_HOME,
    "Provide a dedicated test data directory",
  );
  // MC_HEADLESS runs the app without a display.
  const flags = process.env.MC_HEADLESS ? ["--ozone-platform=headless"] : [];
  const releases = await github();
  const app = await electron.launch({
    ...(process.env.MC_EXECUTABLE
      ? { executablePath: process.env.MC_EXECUTABLE, args: flags }
      : { args: [__dirname, ...flags] }),
    env: {
      ...process.env,
      MINDCLUSTER_HOME: process.env.MINDCLUSTER_HOME,
      MC_UPDATE_API: `http://127.0.0.1:${releases.address().port}`,
    },
  });
  try {
    const p = await app.firstWindow();
    p.setDefaultTimeout(8000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e));
    const button = (name) =>
      p.getByRole("button", { name, exact: true }).click();
    const mainNav = p.getByRole("navigation", { name: "Main", exact: true });
    // A model's page has a Models button of its own, to go back.
    const models = () =>
      mainNav.getByRole("button", { name: /^Models/ }).click();
    const map = p.getByRole("navigation", { name: "Studios", exact: true });
    await p.getByRole("heading", { name: "Studios", exact: true }).waitFor();
    assert.equal(
      await mainNav
        .getByRole("button", { name: "Home" })
        .getAttribute("aria-current"),
      "page",
    );
    await p.screenshot({ path: path.join(__dirname, "../build/home.png") });
    const expanded = (name) =>
      map
        .getByRole("button", { name, exact: true })
        .getAttribute("aria-expanded");
    const audio = map.getByRole("button", { name: "Audio", exact: true });
    await audio.focus();
    await p.keyboard.press("Enter");
    assert.equal(await audio.getAttribute("aria-expanded"), "true");
    await map.getByRole("button", { name: "Speak", exact: true }).waitFor();
    // A planned branch opens its details; built ones open their studio.
    await map.getByRole("button", { name: "Edit", exact: true }).press("Enter");
    assert.equal(await expanded("Edit"), "true");
    await map.getByRole("button", { name: "Model cards" }).waitFor();
    // The ring shows a studio's branches only once it's selected.
    assert.equal(await p.locator('[data-sector="chat/type"]').count(), 0);
    await p.locator('[data-sector="chat"] > path').click();
    assert.equal(await expanded("Chat"), "true");
    assert.equal(await expanded("Audio"), "false");
    await p.locator('[data-sector="chat/talk"] > path').click();
    assert.equal(await expanded("Talk"), "true");
    await map
      .getByRole("button", { name: "Agents", exact: true })
      .press("Enter");
    await map.getByRole("button", { name: "Ask", exact: true }).press("Enter");
    await p.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await button("New agent");
    await p.getByLabel("Agent name").fill("Cluster guide");
    await p.getByLabel("Model or alias").fill("test-model");
    await p
      .getByLabel("Instructions", { exact: true })
      .fill("Help with cluster tasks.");
    await button("Create agent");
    await p.getByLabel("Message to agent").fill("Hello from the desktop");
    await button("Send message");
    await p
      .getByText("Test response: Hello from the desktop", { exact: true })
      .waitFor();
    // An agent's reply renders as Markdown, and the person's message doesn't.
    await p.getByLabel("Message to agent").fill("Run `nvidia-smi`");
    await button("Send message");
    await p.locator(".agent-message code", { hasText: "nvidia-smi" }).waitFor();
    await p.getByText("Run `nvidia-smi`", { exact: true }).waitFor();
    await button("Activity");
    await p.getByText("Direct chat", { exact: true }).first().waitFor();
    await button("Routines");
    await button("New routine");
    await p.getByLabel("Routine name").fill("Check GPU inventory");
    await p.getByLabel("Task instructions").fill("List the available models.");
    await button("Save routine");
    await p.getByText("Check GPU inventory", { exact: true }).waitFor();
    await button("Tools");
    await p.getByRole("heading", { name: "MCP servers" }).waitFor();
    await button("Home");
    await map.getByRole("button", { name: "Chat", exact: true }).press("Enter");
    await map.getByRole("button", { name: "Type", exact: true }).press("Enter");
    await p.getByRole("heading", { name: /^Ask / }).waitFor();
    await button("Home");
    await map
      .getByRole("button", { name: "Nodes & cluster", exact: true })
      .press("Enter");
    await p.getByText("one model is taking requests").waitFor();
    await p.screenshot({ path: path.join(__dirname, "../build/overview.png") });
    await button("Cluster intelligence");
    await p.getByRole("heading", { name: "Cluster intelligence" }).waitFor();
    await p
      .getByRole("region", { name: /^Topology for .+, this machine$/ })
      .waitFor();
    await button("History");
    // The chart's own label mentions the time range once readings arrive, so match
    // the dropdowns by role and exact name.
    const dropdown = (name) => p.getByRole("combobox", { name, exact: true });
    await dropdown("Time range").selectOption("15");
    await dropdown("Metric").selectOption("active");
    await p
      .getByRole("heading", { name: "Performance and utilization" })
      .waitFor();
    await button("Replica scaling");
    await p
      .getByText("Provision a single-peer deployment", { exact: false })
      .waitFor();
    // Each poll waits for its last request, so a slow daemon isn't sent a
    // backlog. Slow every daemon request for a while and count how many of
    // each kind are in flight at once.
    await app.evaluate(() => {
      const original = globalThis.fetch;
      const open = {};
      const most = {};
      globalThis.slowDaemon = { original, most };
      globalThis.fetch = async (url, options) => {
        const action = JSON.parse(options?.body ?? "{}").action;
        const key = new URL(url).pathname + (action ? " " + action : "");
        open[key] = (open[key] ?? 0) + 1;
        most[key] = Math.max(most[key] ?? 0, open[key]);
        try {
          await new Promise((resolve) => setTimeout(resolve, 4500));
          return await original(url, options);
        } finally {
          open[key]--;
        }
      };
    });
    await p.waitForTimeout(7000);
    const most = await app.evaluate(() => {
      globalThis.fetch = globalThis.slowDaemon.original;
      return globalThis.slowDaemon.most;
    });
    assert(most["/admin/status"] && most["/admin/intelligence list"]);
    for (const [key, count] of Object.entries(most))
      assert.equal(count, 1, key + " requests overlapped");
    await button("Placement");
    await p
      .getByRole("heading", { name: "Placement recommendations" })
      .waitFor();

    await models();
    await p.getByRole("heading", { name: "Models", exact: true }).waitFor();
    const running = p.getByRole("region", { name: "Running now" });
    await running.getByText("test-model").waitFor();
    const cards = (body) =>
      p.evaluate(
        (b) => window.mind.invoke("cards", b).catch((e) => e.message),
        body,
      );
    const stored = async (id) =>
      (await cards({ action: "list" })).cards.find((c) => c.id === id);
    // Cards save as they change. Wait for the daemon to have the change.
    const until = async (check, what) => {
      for (let i = 0; i < 80; i++) {
        if (await check()) return;
        await p.waitForTimeout(100);
      }
      assert.fail(what);
    };
    await p.screenshot({ path: path.join(__dirname, "../build/models.png") });
    // Add a model opens on tested cards. Picking one reads it on Hugging
    // Face, which may be out of reach, then shows what the card will be.
    const addTested = async (name) => {
      await button("Add a model");
      await p.getByLabel("Search Hugging Face").waitFor();
      // Search starts with the weights SGLang loads; GGUF is experimental.
      assert.equal(await p.getByLabel("Weights").inputValue(), "sglang");
      assert.equal(await p.getByLabel("Sort by").inputValue(), "downloads");
      await p.getByRole("heading", { name: "Tested cards" }).waitFor();
      await p.getByRole("button", { name }).click();
      // Adding can start the download too, once Hugging Face gave a commit.
      await p
        .getByRole("button", {
          name: /^(Add without downloading|Add to library)$/,
        })
        .click({ timeout: 30000 });
      await p.getByRole("heading", { name: "Files", exact: true }).waitFor();
    };
    // The diagram's parts are buttons that open what can be changed about them.
    const part = (name) =>
      p.locator(".flow").getByRole("button", { name }).click();
    const fold = (name) => p.getByText(name, { exact: true });
    await addTested(/^Qwen3 8B EAGLE3 draft /);
    assert.equal(
      await p.getByLabel("Card name").inputValue(),
      "Qwen3 8B EAGLE3 draft",
    );
    await part(/draft/i);
    assert.equal(
      await p.getByLabel("Speculative algorithm").inputValue(),
      "EAGLE3",
    );
    const draft = (await cards({ action: "list" })).cards.find(
      (c) => c.family === "draft",
    );
    assert.equal(draft.repo, "RedHatAI/Qwen3-8B-speculator.eagle3");
    await p.locator(".mc-back").click();
    await addTested(/^Qwen3 8B Qwen\/Qwen3-8B /);
    const qwen = (await cards({ action: "list" })).cards.find(
      (c) => c.repo === "Qwen/Qwen3-8B",
    );
    await part("Add a draft model");
    await p
      .getByRole("combobox", { name: "Speculative draft", exact: true })
      .selectOption("card:" + draft.id);
    await part(/^Language model/);
    await p.getByLabel("Weight format").selectOption("fp8");
    await until(async () => {
      const now = await stored(qwen.id);
      return now.quantization === "fp8" && now.draft === draft.id;
    }, "The draft and weight format weren’t saved");
    await p.getByText("Saved", { exact: true }).waitFor();
    await p.getByLabel("Weight format").selectOption("awq");
    await until(
      async () => (await stored(qwen.id)).quantization === "awq",
      "The weight format wasn’t saved",
    );
    await part("Add an adapter");
    await p.getByText("There are no LoRA cards in the library yet.").waitFor();
    // Speed and logs appear once the model is deployed.
    await p.getByText("Nothing measured yet.", { exact: false }).waitFor();
    assert.equal(await fold("Logs").count(), 0);
    await fold("API").click();
    await p.getByText("MindCluster gateway", { exact: true }).waitFor();
    await p.getByText(/curl .*\/v1\/responses/).waitFor();
    await p.screenshot({
      path: path.join(__dirname, "../build/card-workspace.png"),
    });
    await p
      .getByRole("region", { name: "Deployments" })
      .getByRole("button", { name: "Deploy", exact: true })
      .click();
    await p.getByRole("heading", { name: "Deploy Qwen3 8B" }).waitFor();
    // Its draft is in the picture, and whether it fits is checked by itself.
    await p
      .locator(".flow")
      .getByRole("button", { name: /EAGLE-3 draft/ })
      .waitFor();
    await p.getByRole("combobox", { name: "Goal" }).selectOption("memory");
    await p.locator(".verdict").waitFor();
    assert.equal(await p.getByText("Check compatibility").count(), 0);
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "Qwen3-8B",
    );
    await button("Cancel");
    // Back on the model's page.
    await p.getByRole("heading", { name: "Deployments" }).waitFor();
    await models();
    await running.getByRole("button", { name: "Try it" }).click();
    await p.getByRole("heading", { name: /^Ask / }).waitFor();
    await models();
    // Built-in models are in the library before they're ever deployed.
    await p.getByRole("button", { name: "Qwen3 0.6B", exact: true }).click();
    await p
      .getByRole("region", { name: "Deployments" })
      .getByRole("button", { name: "Deploy", exact: true })
      .click();
    await p.getByRole("heading", { name: "Deploy Qwen3 0.6B" }).waitFor();
    const model = p.getByRole("combobox", { name: "Model", exact: true });
    await model.selectOption("qwen3");
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "qwen3",
    );
    await model.selectOption("qwen3-small");
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "qwen3-small",
    );
    await p.getByText(/^More settings/).click();
    await p.getByText("Compare placements", { exact: true }).click();
    await button("Use benchmark revision");
    await button("Check placement");
    await p.getByText(/No eligible placement|One GPU, /).waitFor();
    const runtime = p.getByRole("combobox", { name: "Runtime", exact: true });
    assert.equal(await runtime.inputValue(), "native");
    assert.equal(await p.getByLabel("SGLang version").inputValue(), "1.0.0");
    await p.getByLabel("Installation").selectOption("source");
    await runtime.selectOption("docker");
    await p.getByLabel("Container image").waitFor();
    await button("Cancel");

    // The main process measures each deployment's download in the daemon's
    // staging folder, counting the checkpoints downloaded there.
    const staging = path.join(process.env.MINDCLUSTER_HOME, "staging");
    const put = (file, data) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    };
    const record = (folder, bytes, from) =>
      put(path.join(folder, "download.json"), JSON.stringify({ bytes, from }));
    const card = path.join(staging, "probe-card-0123456789abcdef");
    record(card, 1000);
    put(path.join(card, "weights/model.safetensors"), Buffer.alloc(600));
    put(path.join(card, "weights/sub/next.safetensors.part"), Buffer.alloc(90));
    // Copied from another machine.
    record(path.join(card, "parts/draft"), 300, "bbbb1111");
    put(path.join(card, "parts/draft/weights/draft.bin"), Buffer.alloc(50));
    // Linked from the cache, so not downloaded.
    put(path.join(card, "parts/adapter-a/weights/a.bin"), Buffer.alloc(7000));
    // Set aside when the draft's revision changed.
    const aside = path.join(card, "parts/draft-partial-1734567890123456789");
    record(aside, 9000);
    put(path.join(aside, "weights/old.bin"), Buffer.alloc(70));
    // An older download of the same model.
    const older = path.join(staging, "probe-card-fedcba9876543210");
    record(older, 5);
    put(path.join(older, "weights/old.bin"), Buffer.alloc(5));
    const past = new Date(Date.now() - 3600000);
    for (const file of ["download.json", "weights"])
      fs.utimesSync(path.join(older, file), past, past);
    // A download from before sizes were recorded.
    const plain = path.join(staging, "probe-plain-00112233445566aa");
    put(path.join(plain, "weights/model.bin"), Buffer.alloc(42));
    fs.mkdirSync(path.join(staging, "probe-card-retired/weights"), {
      recursive: true,
    });
    const sizes = await p.evaluate(() => window.mind.invoke("progress"));
    assert.deepEqual(sizes["probe-card"], {
      bytes: 740,
      total: 1300,
      from: "bbbb1111",
    });
    assert.deepEqual(sizes["probe-plain"], { bytes: 42 });
    assert.equal(sizes["probe-card-retired"], undefined);
    for (const folder of [card, older, plain, "probe-card-retired"])
      fs.rmSync(path.resolve(staging, folder), { recursive: true });

    await button("Chat");
    // Each chat stream's tokens carry its id, and stopping one leaves the
    // others running.
    const probe = await p.evaluate(async () => {
      const tokens = {};
      const unlisten = window.mind.listen((stream, text, kind) => {
        if (kind === "text") tokens[stream] = (tokens[stream] ?? "") + text;
      });
      const chat = (stream, input) =>
        window.mind
          .invoke("chat", { model: "test-model", input, stream })
          .catch((e) => ({ error: String(e) }));
      const first = chat("probe-1", "First stream");
      const second = chat("probe-2", "Second stream");
      await window.mind.invoke("cancel", { stream: "probe-1" });
      const results = await Promise.all([first, second, chat(undefined, "x")]);
      // A result can reach the window before the stream's last token.
      const expected = "Test response: Second stream";
      for (let i = 0; i < 100 && tokens["probe-2"] !== expected; i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      unlisten();
      return { tokens, results };
    });
    assert.deepEqual(probe.results[0], { stopped: true });
    assert.equal(probe.results[1].cut, false);
    assert.match(probe.results[2].error, /stream id/);
    assert.deepEqual(probe.tokens, {
      "probe-2": "Test response: Second stream",
    });
    const newChat = async (kind) => {
      await button("New chat");
      await p
        .getByRole("group", { name: "New chat" })
        .getByRole("button", { name: kind })
        .click();
    };
    const answered = (text) =>
      p.getByText("Test response: " + text, { exact: false }).waitFor();
    const shown = (name) =>
      p.getByRole("button", { name, exact: true }).last().waitFor();
    const recent = p.locator(".chat-recent").getByRole("button");
    await p.getByLabel("Message").fill("Keep in this chat");
    await button("Send");
    await answered("Keep in this chat");
    await shown("Copy");
    await newChat(/^New chat Remembers/);
    await recent.filter({ hasText: "Keep in this chat" }).click();
    await answered("Keep in this chat");
    assert.equal(await p.getByText("Global memory").count(), 0);
    await newChat(/^New chat with global memory/);
    await p.getByText("Global memory", { exact: true }).waitFor();
    await p.getByLabel("Message").fill("Check memory");
    await button("Send");
    await answered("Check memory");
    await shown("Branch here");
    await newChat(/^New chat Remembers/);
    await recent.filter({ hasText: "Check memory" }).click();
    await answered("Check memory");
    await button("Branch here");
    await p.getByRole("heading", { name: "Branch of Check memory" }).waitFor();
    await p.getByText("Global memory", { exact: true }).waitFor();
    await answered("Check memory");
    await p.getByLabel("Message").fill("Draft goes with its chat");
    await newChat(/^New private chat/);
    assert.equal(await p.getByLabel("Message").inputValue(), "");
    await p.getByText("Private, not saved", { exact: true }).waitFor();
    await p.getByLabel("Message").fill("Keep this here");
    await p.keyboard.press("Enter");
    await answered("Keep this here");
    await shown("Copy");
    assert.equal(
      await p.getByRole("button", { name: "Branch here" }).count(),
      0,
    );
    // Replies render as Markdown. What the person typed stays as typed.
    const typed = "**Bold** and `code`\n\n```js\nlet x = 1;\n```";
    await p.getByLabel("Message").fill(typed);
    await button("Send");
    const reply = p.locator("article.chat-reply").last();
    await reply.locator("strong", { hasText: "Bold" }).waitFor();
    assert.equal(await reply.locator("p code").textContent(), "code");
    assert.equal(await reply.locator("pre code").textContent(), "let x = 1;");
    assert.equal(
      await p.locator(".chat-user .lt-msg-body").last().textContent(),
      typed,
    );

    await button("Memory");
    await p.getByText(/Learned · Check memory/).waitFor();
    await p.getByLabel("User", { exact: true }).fill("another-user");
    await p.getByText(/No memories for this user/).waitFor();
    assert.equal(await p.getByText(/Learned · Check memory/).count(), 0);
    await p.getByLabel("User", { exact: true }).fill("desktop");
    await p.getByText(/Learned · Check memory/).waitFor();
    await button("Add memory");
    await p.getByLabel("What to remember").fill("Blue");
    await p.getByLabel("Use it in").selectOption({ label: "Check memory" });
    await button("Save");
    await p.getByText("Blue", { exact: true }).click();
    await p.getByRole("textbox", { name: "Memory" }).fill("Green");
    await button("Save");
    await p.getByText("Green", { exact: true }).click();
    await button("Forget");
    await p.getByRole("dialog").getByRole("button", { name: "Forget" }).click();
    await p.getByText("Green", { exact: true }).waitFor({ state: "detached" });

    // An unsaved chat lasts until the window closes.
    await button("Chat");
    await answered("Keep this here");
    await p.keyboard.press("Control+k");
    const history = p.getByRole("dialog", { name: "History" });
    await history.getByText("Keep in this chat").waitFor();
    assert.equal(await history.getByText("Keep this here").count(), 0);
    await p.keyboard.press("Escape");

    // The maximum LoRA rank takes a whole number from 0 to 4096. A save that
    // leaves a cached card needing new weights says so.
    const probeLlm = {
      id: "probe-llm",
      name: "Probe LLM",
      family: "llm",
      repo: "org/probe-llm",
      revision: "a".repeat(40),
    };
    await cards({
      action: "save",
      card: {
        id: "probe-lora",
        name: "Probe LoRA",
        family: "lora",
        repo: "org/probe-lora",
        revision: "b".repeat(40),
      },
    });
    await cards({ action: "save", card: probeLlm });
    assert.match(
      await cards({
        action: "save",
        card: { ...probeLlm, id: "probe-bad", max_rank: 8.5 },
      }),
      /whole number from 0 to 4096/,
    );
    // Cache the model's weights: an empty folder named for what selects its files.
    const identity = `{"extra": false, "gguf": null, "repo": "org/probe-llm", "revision": "${probeLlm.revision}", "tokenizer": false}`;
    const cached = path.join(
      process.env.MINDCLUSTER_HOME,
      "hub",
      crypto.createHash("sha256").update(identity).digest("hex"),
    );
    fs.mkdirSync(cached, { recursive: true });
    assert.equal((await cards({ action: "list" })).cache["probe-llm"], true);
    await models();
    await p.getByRole("button", { name: "Probe LLM", exact: true }).click();
    await part("Add an adapter");
    await p.getByRole("checkbox", { name: "Probe LoRA probe-lora" }).check();
    // The model stays downloaded. Its new adapter's weights aren't on this peer.
    await p
      .getByText("Probe LLM is, so deploying here downloads only that first.")
      .waitFor();
    assert.equal((await cards({ action: "list" })).cache["probe-llm"], true);
    await p.getByRole("button", { name: "Download", exact: true }).waitFor();
    const rank = p.getByLabel("Maximum LoRA rank, or 0 for automatic");
    for (const typed of ["8.5", "-1", "4097", ""]) {
      await rank.fill(typed);
      await p.getByText("Enter a whole number from 0 to 4096.").waitFor();
      assert.equal(await rank.getAttribute("aria-invalid"), "true");
      await rank.press("Tab");
    }
    await p.waitForTimeout(500);
    assert.equal((await stored("probe-llm")).max_rank ?? 0, 0);
    await rank.fill("16");
    assert.equal(await rank.getAttribute("aria-invalid"), "false");
    await rank.press("Enter");
    await until(
      async () => (await stored("probe-llm")).max_rank === 16,
      "The maximum LoRA rank wasn’t saved",
    );
    const listed = await cards({ action: "list" });
    const edited = listed.cards.find((c) => c.id === "probe-llm");
    assert.equal(edited.max_rank, 16);
    assert.deepEqual(edited.adapters, ["probe-lora"]);
    // The model's own weights are still here; only the adapter isn't.
    assert.equal(listed.cache["probe-llm"], true);
    assert.equal(listed.cache["probe-lora"], false);
    for (const id of ["probe-llm", "probe-lora"]) {
      const { cards: now } = await cards({ action: "list" });
      const previous = now.find((c) => c.id === id);
      await cards({ action: "delete", id, previous });
    }
    fs.rmSync(cached, { recursive: true });

    await button("Settings");
    // A Hugging Face token is checked before it's saved. A malformed one never
    // leaves the daemon.
    const token = p.getByLabel("Access token");
    await p.getByText(/^(No token|Using HF_TOKEN)/).waitFor();
    await token.fill("not a token");
    await button("Save token");
    await p
      .getByText("Paste a Hugging Face access token", { exact: false })
      .waitFor();
    assert.equal(await token.getAttribute("type"), "password");
    await token.fill("");
    await button("Create invitation");
    const invitation = p.getByTestId("invitation");
    await invitation.waitFor();
    assert(JSON.parse(await invitation.textContent()).url.includes("https://"));
    await p.getByLabel("Application name").fill("acceptance");
    await button("Issue key");
    assert.match(await p.getByTestId("key").textContent(), /^mc_/);
    await button("Limits for acceptance");
    const limits = p.getByRole("dialog", { name: "Limits for acceptance" });
    await limits.getByLabel("Requests at once").fill("2");
    await limits.getByLabel("Requests a minute").fill("60");
    await limits.getByRole("button", { name: "Save limits" }).click();
    await limits.waitFor({ state: "detached" });
    await p
      .getByRole("cell", { name: "2 at once, 60 a minute", exact: true })
      .waitFor();
    await button("Revoke acceptance");
    await button("Revoke key");
    await p
      .getByRole("button", { name: "Revoke acceptance" })
      .waitFor({ state: "detached" });

    // Updates are checked only when asked. The daemon runs the app's version,
    // so nothing needs a restart.
    await p.getByText(/^MindCluster [\d.]+ for linux-/).waitFor();
    assert.equal(
      await p.getByRole("button", { name: "Restart MindCluster" }).count(),
      0,
    );
    await button("Check for updates");
    await p
      .getByText(
        /^MindCluster 99\.0\.0 is available, a 125 MB download, published /,
      )
      .waitFor();
    await p.getByText("What’s new", { exact: true }).click();
    await p.locator(".md strong", { hasText: "Faster" }).waitFor();
    if (process.env.MC_EXECUTABLE)
      await p.getByRole("button", { name: "Download and install" }).waitFor();
    else {
      // A development build doesn't install what it finds.
      await p
        .getByText("A development build doesn’t install updates.", {
          exact: false,
        })
        .waitFor();
      assert.equal(
        await p.getByRole("button", { name: "Download and install" }).count(),
        0,
      );
    }

    assert.equal(await p.evaluate(() => typeof window.require), "undefined");
    assert.deepEqual(errors, []);
    console.log("Electron acceptance passed");
  } finally {
    await app.close();
    releases.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
