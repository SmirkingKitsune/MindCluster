// Pairing by machine name, users and their keys, and the Connect page, end to end: the app
// with a daemon it starts itself, a second machine's daemon and a stand-in model server.
// Needs the daemon built in ../build.
// Run: node test-connect.cjs (set MC_HEADLESS=1 on a host without a display)
const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What the stand-in model server was asked: the route and the model.
const heard = [];
const stand = http.createServer((req, res) => {
  let body = "";
  req.on("data", (part) => (body += part));
  req.on("end", () => {
    const send = (value) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "GET") return send({});
    const { model } = JSON.parse(body);
    heard.push([req.url, model]);
    if (req.url === "/v1/messages")
      return send({
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "Hello" }],
      });
    send({
      object: "chat.completion",
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "Hello" } }],
    });
  });
});
const listen = (server) =>
  new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
  );
// Looking for SGLang releases stays on this machine, where nothing answers.
process.env.MC_ENGINE_INDEX = "http://127.0.0.1:9/simple";
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
// A machine's data folder, with a daemon configuration that has these models.
async function machine(name, url, models) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mc-connect-"));
  fs.chmodSync(home, 0o700);
  const port = await freePort();
  fs.writeFileSync(
    path.join(home, "desktop.json"),
    JSON.stringify({
      name,
      port,
      peer_port: await freePort(),
      peer_bind: "127.0.0.1",
      fake: true,
      extract: false,
      // A simulated daemon looks for SGLang releases only when it's told how often.
      engine_check_ms: 86400000,
      workers: models.map(([id, family]) => ({ id, family, url })),
    }),
  );
  const ask = async (route, body, key = "app.key") => {
    const reply = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
      headers: {
        Authorization:
          "Bearer " + fs.readFileSync(path.join(home, key), "utf8").trim(),
        "Content-Type": "application/json",
        "X-MindCluster-User": "desktop",
      },
    });
    const text = await reply.text();
    assert(reply.ok, `${route}: ${reply.status} ${text}`);
    return JSON.parse(text);
  };
  const admin = (route, body = {}) => ask("/admin/" + route, body, "admin.key");
  const up = () =>
    fetch(`http://127.0.0.1:${port}/health`).then(
      (r) => r.ok,
      () => false,
    );
  return { home, port, ask, admin, up };
}

async function main() {
  const url = `http://127.0.0.1:${await listen(stand)}`;
  const studio = await machine("studio", url, [
    ["writer", "llm"],
    ["vectors", "embedding"],
  ]);
  const attic = await machine("attic", url, [["coder", "llm"]]);
  const daemon = spawn(
    path.join(__dirname, "../build/mindclusterd"),
    ["--data", attic.home, "--config", path.join(attic.home, "desktop.json")],
    { env: { ...process.env, MINDCLUSTER_HOME: attic.home }, stdio: "ignore" },
  );
  const until = async (check, what) => {
    for (let i = 0; i < 150; i++) {
      if (await check()) return;
      await sleep(100);
    }
    assert.fail(what);
  };
  let app, settings;
  try {
    await until(attic.up, "The second machine’s daemon didn’t start");
    const flags = process.env.MC_HEADLESS ? ["--ozone-platform=headless"] : [];
    app = await electron.launch({
      ...(process.env.MC_EXECUTABLE
        ? { executablePath: process.env.MC_EXECUTABLE, args: flags }
        : { args: [__dirname, ...flags] }),
      env: { ...process.env, MINDCLUSTER_HOME: studio.home },
    });
    settings = await app.evaluate(({ app }) => app.getPath("userData"));
    const p = await app.firstWindow();
    p.setDefaultTimeout(10000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e));
    await p.setViewportSize({ width: 1330, height: 860 });
    const shots = process.env.MC_SHOTS;
    async function shot(name) {
      if (!shots) return;
      for (const theme of ["dark", "light"])
        for (const [width, height] of [
          [1330, 1500],
          [980, 1700],
        ]) {
          await p.setViewportSize({ width, height });
          await p.evaluate((theme) => {
            document.documentElement.dataset.theme = theme;
          }, theme);
          await sleep(150);
          await p.screenshot({
            path: path.join(shots, `${name}-${theme}-${width}.png`),
          });
        }
      await p.setViewportSize({ width: 1330, height: 860 });
    }
    const nav = p.getByRole("navigation", { name: "Main", exact: true });
    const open = (name) => nav.getByRole("button", { name }).click();
    const button = (name, options) =>
      p.getByRole("button", { name, exact: true, ...options });
    const pick = (name) => p.getByRole("combobox", { name, exact: true });
    const options = (name) => pick(name).locator("option").allInnerTexts();
    const dialog = p.getByRole("dialog");
    await until(studio.up, "The app didn’t start its daemon");
    await p.getByText("Daemon connected").waitFor();

    // --- Machines go by their hostname
    await open("Settings");
    const invitation = await attic.admin("invite");
    await p
      .getByPlaceholder("Paste an invitation")
      .fill(JSON.stringify(invitation));
    await p.getByText("This joins the cluster of attic.").waitFor();
    await button("Join cluster").click();
    await p.getByText("Paired with attic.").waitFor();
    const paired = p.getByRole("row", { name: /^attic / });
    await paired.getByText("Online").waitFor();
    await paired.getByText(invitation.id.slice(0, 8)).waitFor();
    await open("Cluster");
    await p.getByRole("region", { name: "Peer studio" }).waitFor();
    await p.getByRole("region", { name: "Peer attic" }).waitFor();
    await shot("cluster");

    // --- The first user keeps what this desktop had
    const saved = await studio.ask("/v1/conversations", {
      metadata: { label: "Old plans" },
    });
    await attic.ask("/v1/conversations", {
      metadata: { label: "Attic notes" },
    });
    await open("Settings");
    assert.equal(await p.getByLabel("Current user").count(), 0);
    await p.getByText(/^The first user gets this desktop/).waitFor();
    await p.getByLabel("New user’s name").fill("Robin");
    await button("Add user").click();
    const robin = p.getByRole("row", { name: /^Robin/ });
    await robin.getByText("1 chat, 0 memories and 0 agents").waitFor();
    assert.equal(
      await p.getByLabel("Current user").locator("option:checked").innerText(),
      "Robin",
    );
    assert.equal((await studio.admin("history"))[0].id, saved.id);
    // Names are unique, and the app says so.
    await p.getByLabel("New user’s name").fill("robin");
    await button("Add user").click();
    await p.getByText("There's already a user called robin").waitFor();
    await button("Dismiss").click();
    await p.getByLabel("New user’s name").fill("Sam");
    await button("Add user").click();
    await p.getByRole("row", { name: /^Sam/ }).waitFor();

    // --- Keys belong to users
    await p.getByLabel("Application name", { exact: true }).fill("Editor");
    await pick("User for the new key").selectOption("Sam");
    await button("Issue key").click();
    const key = await p.getByTestId("key").innerText();
    assert.match(key, /^mc_|^[\w-]{20,}/);
    const chosen = (name) =>
      pick("User for " + name)
        .locator("option:checked")
        .innerText();
    // The menus show a change once the page has read it back from the daemon.
    const belongs = (name, user) =>
      until(
        async () => (await chosen(name)) === user,
        `The user for ${name} isn’t shown as ${user}`,
      );
    await belongs("Editor", "Sam");
    await belongs("Desktop on studio", "Robin");
    // The other machine has a chat of its own, which Robin's would hide.
    await until(
      async () =>
        (await studio.admin("applications")).some((k) => k.own_chats === 1),
      "The other machine’s chat didn’t arrive",
    );
    await open("Settings");
    await open("Cluster");
    await open("Settings");
    await pick("User for Desktop on attic").selectOption("Robin");
    await dialog.getByText("It has 1 saved chat of its own.").waitFor();
    await dialog.getByRole("button", { name: "Use Robin’s" }).click();
    await until(
      async () => (await attic.admin("history"))[0]?.id === saved.id,
      "The other machine didn’t show Robin’s chats",
    );
    await belongs("Desktop on attic", "Robin");
    await shot("settings");

    // --- Switching users switches chats, memory and agents
    await open("Chat");
    await button("History").click();
    await p.getByText("Old plans").first().waitFor();
    await p.keyboard.press("Escape");
    await p.getByLabel("Current user").selectOption("Sam");
    await until(
      async () => (await studio.admin("status")).users.length === 2,
      "Users went missing",
    );
    await until(
      async () => (await studio.admin("history")).length === 0,
      "Sam sees Robin’s chats",
    );
    await button("History").click();
    await sleep(500);
    assert.equal(await p.getByText("Old plans").count(), 0);
    await p.keyboard.press("Escape");
    await open("Memory");
    assert.deepEqual(await options("Whose memory"), ["Robin", "Sam"]);
    assert.equal(
      await pick("Whose memory").locator("option:checked").innerText(),
      "Sam",
    );
    await button("Add memory").click();
    await p.getByLabel("What to remember").fill("Sam likes tea");
    await button("Save").click();
    await p.getByText("Sam likes tea").waitFor();
    await pick("Whose memory").selectOption("Robin");
    await p
      .getByText("No memories for this user yet.", { exact: false })
      .waitFor();
    await shot("memory");

    // Deleting a user says what goes with them. This desktop then needs another.
    await open("Settings");
    await button("Delete Sam").click();
    await dialog.getByText(/0 chats, 1 memory and 0 agents/).waitFor();
    await dialog.getByText(/Their 2 keys stop working/).waitFor();
    await dialog.getByRole("button", { name: "Delete user" }).click();
    const banner = p.getByText("Choose who uses this desktop", {
      exact: false,
    });
    await banner.waitFor();
    await belongs("Editor", "Deleted user");
    await open("Agents");
    assert(await button("New agent").isDisabled());
    await shot("choose-user");
    await button("Robin").click();
    await banner.waitFor({ state: "detached" });
    assert.equal((await studio.admin("history"))[0].id, saved.id);

    // --- Connect: where requests go, and a test that sends one
    await open("Connect");
    const base = (style) => p.getByTestId("base-" + style).innerText();
    const here = `http://127.0.0.1:${studio.port}`;
    assert.equal(await base("openai"), here + "/v1");
    assert.equal(await base("anthropic"), here);
    const goes = p.getByTestId("destination");
    const forClaude = p.getByRole("region", {
      name: "Apps made for Anthropic’s Claude",
    });
    const forOpenAI = p.getByRole("region", { name: "Apps made for OpenAI" });
    await pick("Model").selectOption("coder");
    await goes.getByText("attic").waitFor();
    heard.length = 0;
    await forClaude.getByRole("button", { name: "Test" }).click();
    await forClaude.getByText(/^It works\. attic answered in /).waitFor();
    await forOpenAI.getByRole("button", { name: "Test" }).click();
    await forOpenAI.getByText(/^It works\. attic answered in /).waitFor();
    assert.deepEqual(heard, [
      ["/v1/messages", "coder"],
      ["/v1/chat/completions", "coder"],
    ]);
    // An embedding model has nothing for Claude's apps.
    await pick("Model").selectOption("vectors");
    await forClaude.getByText(/vectors doesn’t work with these apps/).waitFor();
    assert(await forClaude.getByRole("button", { name: "Test" }).isDisabled());
    await goes.getByText("studio").waitFor();

    // --- A named endpoint, pointed somewhere else later
    await p.getByLabel("Endpoint name").fill("coding");
    await pick("Endpoint model").selectOption("coder");
    await button("Create endpoint").click();
    const row = p.getByRole("row", { name: /^\/e\/coding/ });
    await row.getByText("attic").waitFor();
    await pick("Endpoint").selectOption("coding");
    assert.equal(await base("openai"), here + "/e/coding/v1");
    assert.equal(await base("anthropic"), here + "/e/coding");
    await goes.getByText(/Requests go to coder/).waitFor();
    await forClaude.getByRole("button", { name: "Test" }).click();
    await forClaude.getByText(/attic answered/).waitFor();
    await shot("connect");
    await pick("Model for coding").selectOption("writer");
    await row.getByText("studio").waitFor();
    await goes.getByText(/Requests go to writer/).waitFor();
    heard.length = 0;
    await forOpenAI.getByRole("button", { name: "Test" }).click();
    await forOpenAI.getByText(/studio answered/).waitFor();
    assert.deepEqual(heard, [["/v1/chat/completions", "writer"]]);
    await button("Remove coding").click();
    await dialog.getByRole("button", { name: "Remove endpoint" }).click();
    await row.waitFor({ state: "detached" });
    assert.equal(await base("anthropic"), here);

    // --- Other machines: off, until an address is chosen
    const reach = pick("The app runs on");
    assert.deepEqual(await reach.locator("option:disabled").allInnerTexts(), [
      "Another machine, turned off",
    ]);
    // A second loopback address stands in for one on a network.
    await app.evaluate(() => {
      process.getBuiltinModule("node:os").networkInterfaces = () => ({
        lab0: [{ family: "IPv4", internal: false, address: "127.0.0.2" }],
        docker0: [{ family: "IPv4", internal: false, address: "172.17.0.1" }],
      });
    });
    await open("Settings");
    await open("Connect");
    const where = pick("Take requests from other machines at");
    await until(
      async () => (await where.locator("option").count()) === 2,
      "The network address isn’t offered",
    );
    await where.selectOption("127.0.0.2");
    await p.getByText(/^This address is plain HTTP/).waitFor();
    await button("Save and restart").click();
    const outside = `http://127.0.0.2:${studio.port}`;
    await p
      .getByText(`Taking requests at ${outside}.`, { exact: false })
      .waitFor({
        timeout: 30000,
      });
    await reach.selectOption({ label: "Another machine" });
    assert.equal(await base("openai"), outside + "/v1");
    await pick("Model").selectOption("writer");
    await forClaude.getByRole("button", { name: "Test" }).click();
    await forClaude.getByText(/studio answered/).waitFor();
    await shot("connect-network");
    // The app only takes an address this machine has.
    const refused = await p.evaluate(() =>
      window.mind
        .invoke("configure", { api_address: "0.0.0.0" })
        .catch((e) => e.message),
    );
    assert.match(refused, /Choose one of this machine’s addresses/);
    await where.selectOption("");
    await button("Save and restart").click();
    await until(
      async () =>
        (await studio.up()) &&
        !(
          await studio
            .admin("status")
            .catch(() => ({ options: { network: 1 } }))
        ).options.network,
      "The network address stayed on",
    );
    const config = JSON.parse(
      fs.readFileSync(path.join(studio.home, "desktop.json"), "utf8"),
    );
    assert(!("api_address" in config) && config.name === "studio");

    // --- Looking for a newer SGLang: on, off, and on again
    const daily = p.getByRole("checkbox", { name: /^Look for a newer SGLang/ });
    const stored = () =>
      JSON.parse(
        fs.readFileSync(path.join(studio.home, "desktop.json"), "utf8"),
      ).engine_check_ms;
    const restarts = async (wanted) => {
      await button("Save and restart").click();
      await until(() => stored() === wanted, "The setting isn’t saved");
      // Its label says Restarting until the daemon is back.
      await button("Save and restart").waitFor({ timeout: 30000 });
      assert.equal(
        (await studio.admin("status")).options.engine_check_ms,
        0,
        "The daemon still looks for releases",
      );
    };
    await open("Settings");
    assert(await daily.isChecked());
    await shot("settings");
    await daily.uncheck();
    await restarts(0);
    await until(async () => !(await daily.isChecked()), "It stays checked");
    // Back to the default, which for a simulated daemon is not to look.
    await daily.check();
    await restarts(undefined);

    assert.deepEqual(errors, []);
    console.log("Machine names, users and Connect passed");
  } catch (error) {
    // Where it stopped, when there's a window to show.
    await app
      ?.windows()[0]
      ?.screenshot({
        path: path.join(__dirname, "../build/connect-failed.png"),
        fullPage: true,
      })
      .catch(() => {});
    throw error;
  } finally {
    await app?.close();
    // The app leaves the daemon it started running.
    await studio.admin("desktop-process", { stop: true }).catch(() => {});
    daemon.kill("SIGTERM");
    await new Promise((resolve) =>
      daemon.exitCode === null ? daemon.on("exit", resolve) : resolve(),
    );
    for (let i = 0; i < 100 && (await studio.up()); i++) await sleep(100);
    stand.close();
    stand.closeAllConnections();
    for (const { home } of [studio, attic])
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
