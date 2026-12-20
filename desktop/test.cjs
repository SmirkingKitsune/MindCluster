const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
async function main() {
  assert(
    process.env.MINDCLUSTER_HOME,
    "Provide a dedicated test data directory",
  );
  // MC_HEADLESS runs the app without a display.
  const flags = process.env.MC_HEADLESS ? ["--ozone-platform=headless"] : [];
  const app = await electron.launch({
    ...(process.env.MC_EXECUTABLE
      ? { executablePath: process.env.MC_EXECUTABLE, args: flags }
      : { args: [__dirname, ...flags] }),
    env: { ...process.env, MINDCLUSTER_HOME: process.env.MINDCLUSTER_HOME },
  });
  try {
    const p = await app.firstWindow();
    p.setDefaultTimeout(8000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e));
    const button = (name) =>
      p.getByRole("button", { name, exact: true }).click();
    const mainNav = p.getByRole("navigation", { name: "Main", exact: true });
    const map = p.getByRole("navigation", { name: "SGLang server map" });
    await p
      .getByRole("heading", { name: "SGLang server", exact: true })
      .waitFor();
    assert.equal(
      await mainNav
        .getByRole("button", { name: "Home" })
        .getAttribute("aria-current"),
      "page",
    );
    await p.screenshot({ path: path.join(__dirname, "../build/home.png") });
    const audio = map.getByRole("button", { name: "Audio", exact: true });
    await audio.focus();
    await p.keyboard.press("Enter");
    assert.equal(await audio.getAttribute("aria-expanded"), "true");
    await map
      .getByRole("button", { name: "Speech & Audio Models (SGLang Omni)" })
      .press("Enter");
    await map.getByText("Text-to-speech (TTS)", { exact: true }).waitFor();
    await map
      .getByText("Automatic speech recognition (ASR)", { exact: true })
      .waitFor();
    await p.locator('[data-sector="llm"] > path').click();
    await map.getByText("Agents", { exact: true }).waitFor();
    assert.equal(
      await map
        .getByRole("button", { name: "Large Language Models (LLMs)" })
        .getAttribute("aria-expanded"),
      "true",
    );
    await map
      .getByRole("button", { name: "Agents", exact: true })
      .press("Enter");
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
    await map.getByRole("button", { name: "Conversations" }).press("Enter");
    await p.getByRole("radio", { name: "Conversation-only memory" }).waitFor();
    await button("Home");
    await map.getByRole("button", { name: "Nodes & Cluster" }).press("Enter");
    await p.getByText("one model is taking requests").waitFor();
    await p.screenshot({ path: path.join(__dirname, "../build/overview.png") });
    await button("Cluster intelligence");
    await p.getByRole("heading", { name: "Cluster intelligence" }).waitFor();
    await p.getByRole("region", { name: "Topology for This daemon" }).waitFor();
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

    await button("Models");
    await p.getByRole("heading", { name: "test-model" }).waitFor();
    await button("Model library");
    await p.getByRole("heading", { name: "Starter cards" }).waitFor();
    await button("Downloads");
    await p.getByText("This peer’s disk").waitFor();
    await button("Model library");
    await p.screenshot({ path: path.join(__dirname, "../build/library.png") });
    await button("Hugging Face");
    await p.getByLabel("Search Hugging Face").waitFor();
    await button("Model library");
    const useTemplate = async (name) =>
      p
        .getByRole("article")
        .filter({
          has: p.getByRole("heading", { name, exact: true }),
        })
        .getByRole("button", { name: "Use template" })
        .click();
    await useTemplate("Qwen3 8B EAGLE3 draft");
    await button("Save card");
    await p.getByText("EAGLE3", { exact: true }).waitFor();
    await useTemplate("Qwen3 8B");
    await p
      .getByRole("combobox", { name: "Speculative draft model", exact: true })
      .selectOption({ index: 1 });
    await p.getByLabel("Weight format").selectOption("fp8");
    await button("Save card");
    await p
      .getByRole("article")
      .filter({
        has: p.getByRole("heading", { name: "Qwen3 8B", exact: true }),
      })
      .getByRole("button", { name: "Open card" })
      .click();
    const tab = (name) => p.getByRole("tab", { name, exact: true });
    await p.getByRole("heading", { name: "Qwen3 8B", exact: true }).waitFor();
    await tab("Overview").press("ArrowRight");
    assert.equal(await tab("Weights").getAttribute("aria-selected"), "true");
    await p.getByLabel("Weight format").selectOption("awq");
    await button("Save card");
    await p.getByText("Card saved.").waitFor();
    await tab("Adapters").click();
    await p.getByText("Loaded on deployment").waitFor();
    await tab("Speculation").click();
    assert.equal(
      await p
        .getByRole("combobox", { name: "Speculative draft model", exact: true })
        .inputValue(),
      "Qwen3-8B-speculator.eagle3",
    );
    await tab("Performance").click();
    await p.getByText("Deploy this card to view performance.").waitFor();
    await tab("Logs").click();
    await p.getByText("Deploy this card to view its logs.").waitFor();
    await tab("API").click();
    await p.getByText("MindCluster gateway", { exact: true }).waitFor();
    await p.getByText(/curl .*\/v1\/responses/).waitFor();
    await p.screenshot({
      path: path.join(__dirname, "../build/card-workspace.png"),
    });
    await tab("Deployment").click();
    await button("Plan deployment");
    await p.getByText(/draft · RedHatAI/).waitFor();
    await p
      .getByRole("combobox", { name: "Deployment preset" })
      .selectOption("memory");
    await p.getByRole("button", { name: "Check compatibility" }).waitFor();
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "Qwen3-8B",
    );
    await button("Cancel");
    assert.equal(await tab("Deployment").getAttribute("aria-selected"), "true");
    await button("Models");
    await button("Try it");
    await p.getByRole("radio", { name: "Conversation-only memory" }).waitFor();
    await button("Models");
    await button("Deploy model");
    await p.getByRole("heading", { name: "Name apps will use" }).waitFor();
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "qwen3",
    );
    await p.getByRole("radio", { name: /Qwen3 0\.6B/ }).check();
    await p.getByText("Compare placements", { exact: true }).click();
    await button("Use benchmark revision");
    await button("Check placement");
    await p.getByText(/No eligible placement|One GPU ·/).waitFor();
    assert.equal(
      await p.getByLabel("Name apps will use").inputValue(),
      "qwen3-small",
    );
    await p.getByText("Runtime settings").click();
    assert.equal(
      await p.getByRole("combobox", { name: "Runtime" }).inputValue(),
      "native",
    );
    assert.equal(await p.getByLabel("SGLang version").inputValue(), "1.0.0");
    await p.getByLabel("Installation").selectOption("source");
    await p.getByRole("combobox", { name: "Runtime" }).selectOption("docker");
    await p.getByLabel("Container image").waitFor();
    await button("Cancel");

    // The main process measures each deployment's download in the daemon's
    // staging folder, counting the checkpoints downloaded there.
    const staging = path.join(process.env.MINDCLUSTER_HOME, "staging");
    const put = (file, data) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    };
    const record = (folder, bytes) =>
      put(path.join(folder, "download.json"), JSON.stringify({ bytes }));
    const card = path.join(staging, "probe-card-0123456789abcdef");
    record(card, 1000);
    put(path.join(card, "weights/model.safetensors"), Buffer.alloc(600));
    put(path.join(card, "weights/sub/next.safetensors.part"), Buffer.alloc(90));
    record(path.join(card, "parts/draft"), 300);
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
    assert.deepEqual(sizes["probe-card"], { bytes: 740, total: 1300 });
    assert.deepEqual(sizes["probe-plain"], { bytes: 42 });
    assert.equal(sizes["probe-card-retired"], undefined);
    for (const folder of [card, older, plain, "probe-card-retired"])
      fs.rmSync(path.resolve(staging, folder), { recursive: true });

    await button("Conversations");
    // Each chat stream's tokens carry its id, and stopping one leaves the
    // others running.
    const probe = await p.evaluate(async () => {
      const tokens = {};
      const unlisten = window.mind.listen((stream, text) => {
        tokens[stream] = (tokens[stream] ?? "") + text;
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
    const localMemory = p.getByRole("radio", {
      name: "Conversation-only memory",
    });
    assert(await localMemory.isChecked());
    await p.getByLabel("Message").fill("Keep in this conversation");
    await button("Send");
    await p.getByText(/first token \d+ ms/).waitFor();
    await p.getByText("Conversation-only memory", { exact: true }).waitFor();
    await button("New chat");
    await button("Keep in this conversation");
    await p.getByText(/Test response: Keep in this conversation/).waitFor();
    await p.getByText("Conversation-only memory", { exact: true }).waitFor();
    await button("New chat");
    await p
      .getByRole("radio", { name: "Global + conversation memory" })
      .check();
    await p.getByLabel("Message").fill("Check memory");
    await button("Send");
    await p
      .getByText("Test response: Check memory", { exact: false })
      .waitFor();
    await p.getByText(/first token \d+ ms/).waitFor();
    await button("New chat");
    await button("Check memory");
    await p
      .getByText("Test response: Check memory", { exact: false })
      .waitFor();
    await button("Branch here");
    await p.getByRole("heading", { name: "Branch · Check memory" }).waitFor();
    await p
      .getByText("Global + conversation memory", { exact: true })
      .waitFor();
    await p
      .getByText("Test response: Check memory", { exact: false })
      .waitFor();
    await p.getByLabel("Message").fill("Draft stays here");
    await button("New private chat");
    assert.equal(await p.getByLabel("Message").inputValue(), "");
    await p.getByText(/Private · Memory off/).waitFor();
    assert.equal(
      await p.getByRole("button", { name: "Branch here" }).count(),
      0,
    );
    await p.getByLabel("Message").fill("Keep this here");
    await p.keyboard.press("Enter");
    await p
      .getByText("Test response: Keep this here", { exact: false })
      .waitFor();
    // Replies render as Markdown. What the person typed stays as typed.
    const typed = "**Bold** and `code`\n\n```js\nlet x = 1;\n```";
    await p.getByLabel("Message").fill(typed);
    await button("Send");
    const reply = p.locator("article.lt-msg-assistant").last();
    await reply.locator("strong", { hasText: "Bold" }).waitFor();
    assert.equal(await reply.locator("p code").textContent(), "code");
    assert.equal(await reply.locator("pre code").textContent(), "let x = 1;");
    assert.equal(
      await p.locator("article.lt-msg-user .lt-msg-body").last().textContent(),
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
    await button("Conversations");
    await p
      .getByText("Test response: Keep this here", { exact: false })
      .waitFor();
    assert.equal(
      await p.getByRole("button", { name: "Keep this here" }).count(),
      0,
    );

    // The maximum LoRA rank takes a whole number from 0 to 4096. A save that
    // leaves a cached card needing new weights says so.
    const cards = (body) =>
      p.evaluate(
        (b) => window.mind.invoke("cards", b).catch((e) => e.message),
        body,
      );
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
    await button("Models");
    await button("Model library");
    await p
      .getByRole("article")
      .filter({
        has: p.getByRole("heading", { name: "Probe LLM", exact: true }),
      })
      .getByRole("button", { name: "Open card" })
      .click();
    const cardTab = (name) => p.getByRole("tab", { name, exact: true });
    const save = p.getByRole("button", { name: "Save card", exact: true });
    await cardTab("Adapters").click();
    await p.getByLabel("Probe LoRA · probe-lora").check();
    const rank = p.getByLabel("Maximum LoRA rank (0 for automatic)");
    for (const typed of ["8.5", "-1", "4097", ""]) {
      await rank.fill(typed);
      await p.getByText("Enter a whole number from 0 to 4096.").waitFor();
      assert.equal(await rank.getAttribute("aria-invalid"), "true");
      assert(await save.isDisabled(), typed);
    }
    await cardTab("Weights").click();
    await p
      .getByText("Fix the maximum LoRA rank on the Adapters tab to save.")
      .waitFor();
    assert(await save.isDisabled());
    await cardTab("Adapters").click();
    await rank.fill("16");
    assert.equal(await rank.getAttribute("aria-invalid"), "false");
    await save.click();
    await p
      .getByText("Its new settings need weights this peer hasn’t cached", {
        exact: false,
      })
      .waitFor();
    const listed = await cards({ action: "list" });
    const edited = listed.cards.find((c) => c.id === "probe-llm");
    assert.equal(edited.max_rank, 16);
    assert.deepEqual(edited.adapters, ["probe-lora"]);
    assert.equal(listed.cache["probe-llm"], false);
    for (const id of ["probe-llm", "probe-lora"]) {
      const { cards: now } = await cards({ action: "list" });
      const previous = now.find((c) => c.id === id);
      await cards({ action: "delete", id, previous });
    }
    fs.rmSync(cached, { recursive: true });

    await button("Settings");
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

    assert.equal(await p.evaluate(() => typeof window.require), "undefined");
    assert.deepEqual(errors, []);
    console.log("Electron acceptance passed");
  } finally {
    await app.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
