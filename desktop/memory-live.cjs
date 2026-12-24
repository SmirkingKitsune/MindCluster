// Requires two dedicated, paired QA daemons and a test relay. Never run on a user profile.
const { _electron: electron } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function live() {
  const { MINDCLUSTER_HOME: home, MC_TEST_PARTITION_MARKER: marker } =
    process.env;
  assert(home && marker && !fs.existsSync(marker));
  const endpoint = fs.readFileSync(path.join(home, "endpoint"), "utf8").trim();
  assert((await fetch(endpoint + "/health")).ok);
  const app = await electron.launch({
    args: ["--ozone-platform=headless", __dirname],
  });
  try {
    const page = await app.firstWindow();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e));
    page.setDefaultTimeout(60000);
    const button = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    await button("Cluster");
    await page.getByText(/Both peers are online/).waitFor();
    const newChat = async (kind) => {
      await button("New chat");
      await page
        .getByRole("group", { name: "New chat" })
        .getByRole("button", { name: kind })
        .click();
    };
    const answered = () =>
      page
        .locator("article.chat-reply")
        .last()
        .getByRole("button", { name: "Copy", exact: true })
        .waitFor();
    await button("Chat");
    await newChat(/^New chat with global memory/);
    const bench = "PINE-" + Date.now().toString().slice(-6);
    const label = "I always prefer my woodworking measurements in millimeters.";
    await page
      .getByLabel("Message")
      .fill(
        label +
          ` Please remember this across chats. For this chat only our bench is called ${bench}. Acknowledge briefly.`,
      );
    await button("Send");
    await answered();
    await button("Branch here");
    await page.getByRole("heading", { name: /Branch of I always/ }).waitFor();
    await button("Memory");
    await page.getByText("Global memories", { exact: true }).waitFor();
    await page.getByText("Used in one chat").waitFor();
    await page.locator(".mem").filter({ hasText: bench }).first().click();
    await page.getByText(/Source response · resp_/).waitFor();
    await page.screenshot({
      fullPage: true,
      path: path.join(__dirname, "../build/memory-live.png"),
    });
    await button("Cancel");
    await button("Cluster");
    fs.writeFileSync(marker, "", { flag: "wx" });
    try {
      await page.getByText(/Saved changes sync when this peer/).waitFor();
    } finally {
      fs.unlinkSync(marker);
    }
    await button("Chat");
    await page.getByText("Global memory", { exact: true }).waitFor();
    await newChat(/^New private chat/);
    await page
      .getByLabel("Message")
      .fill(
        "What is our bench called? Use only saved facts, otherwise reply UNKNOWN.",
      );
    await button("Send");
    await answered();
    const answer = await page.locator("article.chat-reply .md").innerText();
    assert(/UNKNOWN/i.test(answer) && !answer.includes(bench));
    assert.equal(
      await page.getByRole("button", { name: "Branch here" }).count(),
      0,
    );
    assert.deepEqual(errors, []);
    console.log("Live Electron memory acceptance passed");
  } finally {
    await app.close();
  }
}
live().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
