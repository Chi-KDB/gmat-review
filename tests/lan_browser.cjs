// Run from the repository root with the same Playwright Core and Chrome as browser.cjs.
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_CORE || "playwright-core");

// Real LAN authentication and an insecure HTTP origin, with no open LAN socket.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gmat-lan-browser-"));
const db = path.join(temp, "study.db");
const service = spawn(process.env.GMAT_TEST_PYTHON || "python3", ["-c", `
import sys
from pathlib import Path
from gmat_review.db import Database
from gmat_review.server import LanAuth, make_server
db = Database(Path(sys.argv[1]))
with make_server(db, 0) as server:
    assert server.server_address[0] == "127.0.0.1"
    server.lan_auth = LanAuth(db, pin="246810")
    print(server.server_port, flush=True)
    server.serve_forever()
`, db], {
  stdio: ["ignore", "pipe", "inherit"],
  env: {...process.env, GMAT_DB: db, GMAT_OCR_URL: "", GMAT_AGY_BIN: path.join(temp, "disabled")},
});
service.once("close", () => fs.rmSync(temp, {recursive: true, force: true}));
let browser;

async function main() {
  const port = await new Promise((resolve, reject) => {
    service.once("error", reject);
    service.once("exit", code => reject(new Error("Server exited " + code)));
    service.stdout.once("data", data => resolve(Number(data)));
  });
  const base = "http://gmat-test.local:" + port;
  const local = "http://127.0.0.1:" + port;
  const uploaded = await fetch(local + "/api/imports/upload", {
    method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({sample: true, name: "fractions.png",
      contentBase64: fs.readFileSync("examples/screenshots/Quant/fractions.png", "base64")}),
  });
  const {item} = await uploaded.json();
  assert.equal(item.status, "published");
  const id = item.drafts[0].questionId;

  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: ["--disable-sync", "--disable-background-networking", "--no-first-run", "--no-proxy-server",
      "--host-resolver-rules=MAP gmat-test.local 127.0.0.1, MAP * ~NOTFOUND"],
  });
  const context = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const pin = page.getByLabel("局域网口令");
  const unlock = async value => {
    await pin.fill(value);
    await page.getByRole("button", {name: "进入错题本"}).tap();
  };
  const checkLayout = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name);
    if (process.env.GMAT_SHOTS) await page.screenshot({path: path.join(process.env.GMAT_SHOTS, name + ".png")});
  };
  await page.goto(base);
  await pin.waitFor();
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  assert.equal(await page.evaluate(() => typeof crypto.randomUUID), "undefined");
  await unlock("000000");
  assert.match(await page.getByRole("alert").innerText(), /口令不正确/);
  await checkLayout("lan-gate");
  await unlock("246810");
  await page.locator(".review-banner").waitFor();
  await page.goto(base + "/#/?scope=sample");
  await page.getByText("本组 1 题", {exact: true}).waitFor();
  await page.reload();
  const start = page.getByText("开始复习 →", {exact: true});
  await start.waitFor();
  const requests = [];
  page.on("request", request => {
    const {pathname} = new URL(request.url());
    if (pathname.startsWith("/api/")) requests.push(request.method() + " " + pathname);
  });
  await start.tap();
  await page.locator(".option-row").nth(1).tap();
  assert.deepEqual(requests, ["GET /api/queue", "GET /api/cards/" + id + "/front"]);
  await page.locator(".exam-submit").tap();
  await page.getByText("回答正确", {exact: true}).waitFor();
  const title = page.locator(".review-column .line-items").filter({hasText: "解析与复盘"});
  assert.equal(await title.locator(".pill").innerText(), "Problem Solving");
  await title.scrollIntoViewIfNeeded();
  const [heading, badge] = await title.evaluate(row => [...row.children].map(child => {
    const rect = child.getBoundingClientRect();
    return rect.y + rect.height / 2;
  }));
  assert.ok(Math.abs(heading - badge) < 1, "mobile review title and badge should align");
  await checkLayout("lan-review");
  await page.getByRole("button", {name: "蒙对", exact: true}).tap();
  await page.getByText("已自动保存", {exact: true}).first().waitFor();
  assert.match(await page.locator(".schedule-hint").innerText(), /^明日重练 · 蒙对/);
  const {candidates} = await (await fetch(local + "/api/home?scope=sample")).json();
  assert.deepEqual(candidates[0].last.tags, ["蒙对"]);

  await context.clearCookies();
  await page.getByText("完成复习", {exact: true}).tap();
  await pin.waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS mobile LAN unlock, reload, HTTP practice, spoiler guard, review, FSRS tags, session expiry");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {await browser?.close(); service.kill();});
