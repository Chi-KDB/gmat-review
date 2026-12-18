// From the repo root: PLAYWRIGHT_CORE=... node tests/ai_browser.cjs
// One temporary personal library, repository fixtures, no real account or OCR endpoint.
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gmat-ai-browser-"));
const fake = path.join(temp, "agy");
const db = path.join(temp, "study.db");

// Hold the first response until the browser has graded a choice and saved a note.
// Fail the next request to test keeping the last valid analysis while retrying.
fs.writeFileSync(fake, `#!/usr/bin/env python3
import json, sys, time
from pathlib import Path
root = Path(__file__).parent
calls = root / 'calls'
n = int(calls.read_text()) + 1 if calls.exists() else 1
calls.write_text(str(n))
assert 'PRIVATE_NOTE' not in str(sys.argv)
schema = json.loads(sys.argv[sys.argv.index('--json-schema') + 1])
if n == 1:
    for _ in range(600):
        if (root / 'release').exists():
            break
        time.sleep(.05)
    else:
        sys.exit(1)
if n == 2:
    log = Path(sys.argv[sys.argv.index('--log-file') + 1])
    assert Path.cwd() not in log.parents
    log.write_text('fetch_config: context deadline exceeded\\n'
                   'failed to create conversation: PRIVATE_ID database was initialized by another opener')
    (root / 'diagnostic-path').write_text(str(log))
    sys.exit(1)
fields = {key: '模拟分析 ' + key for key in schema['properties']}
fields.update(correctOptionId='D', quickMethod='找出同期的其他原因 ' + str(n))
print(json.dumps({'status':'success','response':json.dumps(fields),'structured_output':fields}))
`, {mode: 0o700});

const service = spawn(process.env.GMAT_TEST_PYTHON || "python3",
  ["-m", "gmat_review", "--db", db, "serve", "--port", "0"], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {HOME: temp, PATH: temp + path.delimiter + process.env.PATH,
      LANG: "en_US.UTF-8", GMAT_DB: db, GMAT_AGY_BIN: fake, GMAT_OCR_URL: "",
      TESSERACT_CMD: process.env.TESSERACT_CMD, TESSDATA_PREFIX: process.env.TESSDATA_PREFIX},
  });
let browser;
async function main() {
  const base = await new Promise((resolve, reject) => {
    service.once("error", reject);
    service.once("exit", code => reject(new Error("Server exited " + code)));
    service.stdout.on("data", data => {
      const match = String(data).match(/localhost:(\d+)/);
      if (match) resolve("http://127.0.0.1:" + match[1]);
    });
  });
  const read = async route => {
    const response = await fetch(base + "/api/" + route);
    assert.ok(response.ok, route);
    return response.json();
  };
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    args: ["--disable-sync", "--disable-background-networking", "--no-first-run"],
  });
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  const errors = [];
  page.setDefaultTimeout(15000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", r => { if (r.status() >= 400) errors.push(r.url()); });
  await page.route("**/*", route => {
    if (route.request().url().startsWith(base + "/")) return route.continue();
    errors.push("Unexpected external request");
    return route.abort();
  });
  const text = name => page.getByText(name, {exact: true});
  const nav = name => page.locator("[data-page=" + name + "]").click();
  const shot = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), name + " overflow");
    if (process.env.GMAT_SHOTS) await page.screenshot({path: path.join(process.env.GMAT_SHOTS, name + ".png")});
  };
  const toggle = async enabled => {
    await nav("imports");
    const control = page.locator(".ai-settings .ai-toggle:enabled");
    await control.waitFor();
    assert.equal(await control.getAttribute("aria-checked"), String(!enabled));
    await control.click();
    await page.locator('.ai-toggle[aria-checked="' + enabled + '"]').waitFor();
    assert.equal((await read("ai")).enabled, enabled);
    await shot(enabled ? "ai-on" : "ai-off");
  };
  const ai = page.locator(".ai-review");
  const state = status => page.locator('.ai-review[data-status="' + status + '"]').waitFor();
  const generate = () => ai.locator(".ai-generate").click();
  await page.goto(base);
  assert.equal((await read("ai")).enabled, false);
  await toggle(true);
  await nav("home");
  const upload = page.waitForResponse(r => r.url().endsWith("/imports/upload"));
  // Both routes have a file input. Wait for the home route to own this upload.
  await page.locator(".home-view input[type=file]").setInputFiles("examples/screenshots/Verbal/express-bus.jpg");
  const {item} = await (await upload).json();
  assert.equal(item.status, "published");
  const card = "cards/" + item.drafts[0].questionId;
  const aiPath = card + "/ai";
  assert.equal((await fetch(base + "/api/" + aiPath)).status, 404);
  await text("做这题").click();
  await page.locator(".exam-submit").waitFor();
  assert.equal(await ai.count(), 0);
  assert.doesNotMatch(await page.locator("body").innerText(), /标准答案|参考解析|找出同期的其他原因/);
  await page.keyboard.press("c");
  await page.keyboard.press("Enter");
  await text("回答错误").waitFor();
  await page.locator('.ai-review:is([data-status=queued], [data-status=running])').waitFor();
  await text("编辑错因与笔记").click();
  await page.getByLabel("考场快解").fill("PRIVATE_NOTE");
  await text("个人复盘已保存。").waitFor();
  const saved = await read(card + "/notes");
  assert.equal(saved.review.quickMethod, "PRIVATE_NOTE");
  fs.writeFileSync(path.join(temp, "release"), "");
  await state("ready");
  assert.match(await ai.innerText(), /找出同期的其他原因 1/);
  assert.ok(await ai.locator(".ai-model").isVisible());
  await ai.locator(".ai-content summary").first().click();
  assert.match(await ai.innerText(), /模拟分析 logic/);
  await ai.scrollIntoViewIfNeeded();
  await shot("ai-answer");

  await page.setViewportSize({width: 390, height: 844});
  await nav("library");
  await text("复盘笔记").click();
  await state("ready");
  await generate();
  await state("failed");
  assert.match(await ai.innerText(), /会话存储初始化冲突/);
  assert.doesNotMatch(await ai.innerText(), /PRIVATE_ID|超时/);
  assert.ok(!fs.existsSync(fs.readFileSync(path.join(temp, "diagnostic-path"), "utf8")));
  assert.match(await ai.innerText(), /找出同期的其他原因 1/);
  await shot("ai-retry");
  await generate();
  await state("ready");
  assert.match(await ai.innerText(), /找出同期的其他原因 3/);
  await shot("ai-notes");
  assert.deepEqual(await read(card + "/notes"), saved);
  assert.equal((await read(card + "/explanation")).answer.optionId, "D");
  await toggle(false);
  assert.equal((await read(aiPath)).review.quickMethod, "找出同期的其他原因 3");
  assert.equal(fs.readFileSync(path.join(temp, "calls"), "utf8"), "3");
  assert.deepEqual(errors, []);
  console.log("PASS isolated AI settings, background generation, grading, notes, retry, mobile");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  service.kill();
  fs.rmSync(temp, {recursive: true, force: true});
});
