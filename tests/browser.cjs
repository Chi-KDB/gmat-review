// Run from the repository root with Playwright Core and Chrome. No personal DB or Inbox access.
const assert = require("node:assert/strict");
const {spawn, execFileSync} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {chromium} = require(process.env.PLAYWRIGHT_CORE || "playwright-core");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gmat-browser-"));
const python = process.env.GMAT_TEST_PYTHON || "python3";
const service = spawn(python, ["-m", "gmat_review", "--db", path.join(temp, "study.db"), "serve", "--port", "0"],
  {stdio: ["ignore", "pipe", "inherit"], env: {...process.env, GMAT_OCR_URL: ""}});
let browser, page;

async function checkExamLayout(shot) {
  const layout = await page.evaluate(() => {
    const get = s => document.querySelector(".exam-content " + s);
    const rect = s => get(s).getBoundingClientRect();
    const styles = [".stem", ".option-text", ".passage .prose"].map(s => {
      const {fontFamily, fontSize, lineHeight} = getComputedStyle(get(s));
      return [fontFamily.split(",")[0], fontSize, lineHeight];
    });
    return {
      styles, gutter: rect(".stem").x - innerWidth / 2, passage: rect(".passage").width,
      indent: getComputedStyle(get(".passage p")).textIndent,
      radio: rect("input").width, answerInset: rect(".option-text").x - rect(".stem").x,
    };
  });
  assert.deepEqual(layout.styles, Array(3).fill(["Tahoma", "16px", "19.5px"]));
  assert.equal(layout.passage, 720);
  assert.equal(layout.gutter, 27);
  assert.equal(layout.indent, "24px");
  assert.equal(layout.radio, 13);
  assert.equal(layout.answerInset, 55);
  assert.ok(await page.locator(".exam-content .letter").first().isHidden());
  await page.locator(".option-text").first().click();
  assert.equal(await page.locator("input:checked").inputValue(), "A");
  await page.locator(".option-row").nth(2).click({button: "right"});
  await page.getByRole("button", {name: "放大文章字号"}).click();
  assert.equal(await page.locator(".passage .prose").evaluate(el => getComputedStyle(el).fontSize), "18px");
  await page.getByRole("button", {name: "恢复文章字号"}).click();
  await page.locator(".exam-layout-switch").click();
  assert.equal(await page.locator(".exam-split").count(), 0);
  await page.locator(".exam-layout-switch").click();
  assert.equal(await page.locator(".exam-split").count(), 1);
  assert.equal(await page.locator("input:checked").inputValue(), "A");
  assert.equal(await page.locator(".option-eliminated").count(), 1);
  await page.keyboard.press("Shift+c");
  assert.equal(await page.locator(".option-eliminated").count(), 0);
  await page.setViewportSize({width: 390, height: 844});
  const passage = await page.locator(".passage").boundingBox();
  const question = await page.locator(".question-right").boundingBox();
  assert.ok(passage.y + passage.height <= question.y);
  await shot("mobile-rc");
  await page.setViewportSize({width: 1440, height: 900});
}

// A stale tab must not erase a saved note. Isolate the two expected 409s
// from the normal navigation checks below.
async function checkConcurrentNotes(url, readNotes) {
  const tab = await page.context().newPage();
  const conflicts = [], errors = [];
  tab.setDefaultTimeout(6000);
  tab.on("pageerror", error => errors.push(error.message));
  tab.on("response", response => {
    if (response.status() === 409 && response.url().endsWith("/notes")) conflicts.push(response.status());
    else if (response.status() >= 400) errors.push(response.url());
  });
  try {
    await tab.goto(url);
    await tab.getByText("编辑错因与笔记", {exact: true}).click();
    const editOtherTab = async value => {
      await page.getByLabel("考场快解").fill(value);
      await page.getByText("个人复盘已保存。", {exact: true}).waitFor();
    };
    await editOtherTab("Look at the seasons.");
    await tab.getByLabel("原始思路").fill("Compare months.");
    await tab.getByText("个人复盘已保存。", {exact: true}).waitFor();
    const merged = await readNotes();
    assert.equal(merged.review.originalApproach, "Compare months.");
    assert.equal(merged.review.quickMethod, "Look at the seasons.");
    // Reload the first editor so the only stale write is in the second tab.
    await page.reload();
    await page.getByText("编辑错因与笔记", {exact: true}).click();
    await editOtherTab("Check spring.");
    await tab.getByLabel("考场快解").fill("Check summer.");
    await tab.locator("[data-page=home]").click();
    await tab.getByText("采用其他页修改", {exact: true}).click();
    await tab.locator("[data-page=home]").click();
    await tab.locator(".review-banner").waitFor();
    assert.equal((await readNotes()).review.quickMethod, "Check spring.");
    assert.deepEqual(conflicts, [409, 409]);
    assert.deepEqual(errors, []);
  } finally {
    await tab.close();
  }
}

// Keep one known-answer card in the temporary sample shelf so its recall rate
// can be compared directly with the shelf average after a simulated day.
async function checkScheduling(base, read, screenshot) {
  const uploaded = await fetch(base + "/api/imports/upload", {
    method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({sample: true, name: "fsrs.png", contentBase64: screenshot.toString("base64")}),
  });
  const {item} = await uploaded.json();
  assert.equal(item.status, "published");
  const id = item.drafts[0].questionId;
  await page.goto(base + "/#/?scope=sample");
  await page.getByText("本组 1 题", {exact: true}).waitFor();
  const requests = [];
  const track = req => {
    const {pathname} = new URL(req.url());
    if (pathname.startsWith("/api/")) requests.push(req.method() + " " + pathname);
  };
  page.on("request", track);
  await page.getByText("开始复习 →", {exact: true}).click();
  await page.locator(".exam-submit").waitFor();
  await page.keyboard.press("d");
  page.off("request", track);
  assert.deepEqual(requests, ["GET /api/queue", "GET /api/cards/" + id + "/front"]);
  assert.equal(await page.locator(".schedule-hint").count(), 0);
  await page.keyboard.press("Enter");
  await page.getByText("回答正确", {exact: true}).waitFor();
  const hint = page.locator(".schedule-hint");
  const good = await hint.innerText();
  assert.match(good, /^\d+ 天后复查 · 限时答对/);

  // Hold the first save while the learner adds a second tag. Both previews
  // must reflect the current selection before the server acknowledges either.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/attempts/*", async route => {
    await held;
    await route.continue();
  }, {times: 1});
  try {
    const pending = page.waitForRequest(req => req.method() === "PATCH");
    await page.getByRole("button", {name: "能独立讲解", exact: true}).click();
    await pending;
    const easy = await hint.innerText();
    assert.match(easy, /^\d+ 天后复查 · 能独立讲解/);
    assert.ok(parseInt(easy, 10) > parseInt(good, 10));
    await page.getByRole("button", {name: "蒙对", exact: true}).click();
    assert.match(await hint.innerText(), /^明日重练 · 蒙对/);
  } finally {
    release();
  }
  await page.getByText("已自动保存", {exact: true}).first().waitFor();
  const [card] = (await read("home?scope=sample")).candidates;
  assert.equal(card.id, id);
  assert.deepEqual(card.history, [card.last]);
  assert.deepEqual(Object.keys(card.last).sort(), ["correct", "elapsedMs", "submittedAt", "tags"]);
  assert.deepEqual(card.last.tags, ["能独立讲解", "蒙对"]);
  assert.deepEqual(card.history, (await read("library?scope=sample&activity=1")).items[0].history);

  const tomorrow = new Date(card.last.submittedAt);
  tomorrow.setDate(tomorrow.getDate() + 1);
  await page.clock.setFixedTime(tomorrow);
  await page.getByText("完成复习", {exact: true}).click();
  await page.locator(".review-banner").waitFor();
  assert.match(await page.locator(".review-banner").innerText(), /1 道到期/);
  await page.locator(".dashboard-panes a[href*='/library/']").click();
  await page.locator(".notes-layout").waitFor();
  const recall = (await page.locator("body").innerText()).match(/当前留存率 (\d+)%/);
  assert.ok(recall && Number(recall[1]) > 0 && Number(recall[1]) < 100);
  await page.locator("[data-page=analytics]").click();
  await page.getByText("已练 1 题 · 平均留存率 " + recall[1] + "%", {exact: true}).waitFor();
  assert.match(await page.locator(".due-list").innerText(), new RegExp(recall[0]));
}

async function checkLibraryTypes(shot) {
  const control = name => page.getByLabel(name, {exact: true});
  const family = control("题型"), subtype = control("细分题型");
  const mechanism = control("逻辑机制");
  const cards = page.locator(".library-card");
  const text = name => page.getByText(name, {exact: true}).first();
  assert.ok(await mechanism.isHidden());
  await control("科目").selectOption("Verbal");
  assert.ok(await subtype.isDisabled());
  await family.selectOption("CR");
  await subtype.selectOption("削弱题");
  assert.equal(await cards.count(), 1);
  await mechanism.selectOption("抵消机制");
  await page.reload();
  await cards.first().waitFor();
  assert.equal(await mechanism.inputValue(), "抵消机制");
  assert.match(await cards.first().innerText(), /削弱题 · 抵消机制/);
  await control("错因").selectOption("信息遗漏");
  await text("没有匹配的题目").waitFor();
  assert.equal(await mechanism.inputValue(), "抵消机制");
  await control("错因").selectOption("");
  await shot("mechanism-filter");
  await page.setViewportSize({width: 390, height: 844});
  await page.locator(".filter-toggle").click();
  await shot("mobile-mechanism");
  await page.setViewportSize({width: 1440, height: 900});
  await family.selectOption("RC");
  assert.equal(await mechanism.inputValue(), "");
  assert.equal(await subtype.inputValue(), "");
  assert.equal(await cards.count(), 3);
  await subtype.selectOption("细节题");
  assert.equal(await cards.count(), 2);
  await shot("filtered-rc");
  const expected = await cards.evaluateAll(nodes => nodes.map(n => n.id.slice(5)));
  const first = page.waitForRequest(r => r.url().endsWith("/front"));
  await text("全部练习").click();
  await page.locator(".exam-submit").waitFor();
  assert.ok((await first).url().endsWith("/cards/" + expected[0] + "/front"));
  assert.equal(await page.locator(".exam-position .exam-stat-number").innerText(), "1 of 2");
  await text("暂停作答").click();
  await text("放弃本题并结束练习").click();
  await cards.first().waitFor();
  assert.equal(await subtype.inputValue(), "细节题");
  assert.equal(await cards.count(), 2);
  await control("科目").selectOption("DI");
  assert.ok(await mechanism.isHidden());
  assert.equal(await family.inputValue(), "");
  assert.ok(await subtype.isDisabled());
  await family.selectOption("GI · 图表解读");
  await subtype.selectOption("图表读数");
  assert.equal(await cards.count(), 1);
  await text("重置").click();
  assert.equal(await cards.count(), 6);
  await control("科目").selectOption("Verbal");
  await family.selectOption("RC");
  await subtype.selectOption("主旨题");
  await text("复盘笔记").click();
  await page.locator(".notes-layout").waitFor();
  await text("← 错题库").click();
  await cards.first().waitFor();
  await page.reload();
  await cards.first().waitFor();
  assert.equal(await family.inputValue(), "RC");
  assert.equal(await subtype.inputValue(), "主旨题");
  assert.equal(await cards.count(), 1);
}

async function checkReviewAlignment(base, read, shot) {
  const {id} = (await read("library?scope=personal")).items.find(item => item.subject === "Quant");
  const notes = "cards/" + id + "/notes";
  const version = (await read(notes)).reviewVersion;
  const source = "自拟 Quant 错题本 (2026-05-09)";
  const saved = await fetch(base + "/api/" + notes, {method: "PUT",
    headers: {"Content-Type": "application/json"}, body: JSON.stringify({version, review: {source}})});
  assert.ok(saved.ok);
  await page.goto(base + "/#/practice/" + id + "?scope=personal&subject=Quant");
  await page.locator(".exam-submit").waitFor();
  await page.keyboard.press("a");
  await page.keyboard.press("Enter");
  const row = page.locator(".review-column .line-items").filter({hasText: "解析与复盘"});
  await row.waitFor();
  assert.equal(await row.locator(".pill").first().innerText(), "Problem Solving");
  assert.equal(await row.locator(".muted").innerText(), source);
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: 900});
    const centers = await row.evaluate(node => [...node.children].map(child => {
      const rect = child.getBoundingClientRect();
      return rect.top + rect.height / 2;
    }));
    // A long source may move onto the next line on narrow screens.
    const sameLine = width === 390 ? centers.slice(0, 2) : centers;
    assert.ok(Math.max(...sameLine) - Math.min(...sameLine) < 1, "review header centers: " + centers);
    await shot("review-alignment-" + width);
  }
}

async function main() {
  const base = await new Promise((resolve, reject) => {
    service.once("error", reject);
    service.once("exit", code => reject(new Error("Local server exited " + code)));
    service.stdout.on("data", data => {
      const port = String(data).match(/localhost:(\d+)/);
      if (port) resolve("http://127.0.0.1:" + port[1]);
    });
  });
  const read = async route => (await fetch(base + "/api/" + route)).json();
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true, args: ["--disable-sync", "--disable-background-networking", "--no-first-run"],
  });
  const context = await browser.newContext({viewport: {width: 1440, height: 900}});
  page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(String(e)));
  page.on("response", r => { if (r.status() >= 400) errors.push(r.url() + " " + r.status()); });
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  const shot = async name => {
    if (process.env.GMAT_SHOTS) await page.screenshot({path: path.join(process.env.GMAT_SHOTS, name + ".png")});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "overflow: " + name);
  };
  const text = label => page.getByText(label, {exact: true}).first();
  const upload = async file => {
    const response = page.waitForResponse(r => r.url().endsWith("/imports/upload"));
    await page.locator("input[type=file]").setInputFiles(file);
    return (await response).json();
  };
  const rc = "examples/screenshots/Verbal/city-gardens.webp";
  await page.goto(base);
  await text("选择图片").waitFor();
  await shot("empty");
  const countdown = page.locator(".countdown-trigger");
  assert.match(await countdown.innerText(), /设置考试日/);
  await countdown.click();
  await page.getByLabel("设置目标考试日期").fill("2030-01-03");
  await text("确定").click();
  assert.match(await countdown.getAttribute("title"), /2030-01-03/);
  await countdown.click();
  await page.keyboard.press("Escape");
  await page.locator(".exam-date").waitFor({state: "hidden"});
  await page.locator("#shortcut-trigger").click();
  await page.locator("#shortcut-dialog").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#shortcut-dialog").waitFor({state: "hidden"});
  const response = page.waitForResponse(r => r.url().endsWith("/imports/upload"));
  await page.evaluate(data => {
    const clipboardData = new DataTransfer();
    const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
    clipboardData.items.add(new File([bytes], "reading.webp", {type: "image/webp"}));
    window.dispatchEvent(new ClipboardEvent("paste", {clipboardData, cancelable: true}));
  }, fs.readFileSync(rc, "base64"));
  const first = await (await response).json();
  assert.equal(first.item.status, "published");
  assert.equal(first.item.drafts.length, 2);
  await text("2 题已入库").waitFor();
  await text("本组 2 题").waitFor();
  assert.equal((await upload(rc)).duplicate, true);
  for (const filename of ["Verbal/express-bus.jpg", "Quant/fractions.png", "DI/warehouse-chart.png"]) {
    const result = await upload("examples/screenshots/" + filename);
    assert.equal(result.item.status, "published");
  }
  await text("本组 5 题").waitFor();
  await text("本次入库 5 题 · 匹配已有记录 1 份 · 查看明细").waitFor();
  assert.equal(await page.locator(".library-ring strong").innerText(), "5");
  assert.equal(await page.locator(".library-ring circle").count(), 3);
  await shot("imported");
  await text("练习新入库的 5 题").click();
  await page.locator(".exam-submit").waitFor();
  assert.equal(await page.locator(".exam-position .exam-stat-number").innerText(), "1 of 5");
  await text("暂停作答").click();
  await text("放弃本题并结束练习").click();
  await text("本组 5 题").waitFor();
  const split = (mark, answerIndex = 3) => execFileSync(python, ["-c",
    "from tests.test_acceptance import split_reading_screenshot as draw; import sys; " +
    "sys.stdout.buffer.write(draw(sys.argv[1] == 'true', answer_index=int(sys.argv[2])))", String(mark), String(answerIndex)]);
  const missing = await upload({name: "unknown.png", mimeType: "image/png", buffer: split(false)});
  assert.equal(missing.issues.length, 1);
  assert.match(missing.issues[0], /答案/);
  assert.equal((await read("home")).questionCount, 5);
  await text("核实").click();
  await page.getByLabel("标准答案", {exact: true}).waitFor();
  await shot("verify");
  assert.equal(await page.getByLabel("标准答案", {exact: true}).inputValue(), "");
  await page.getByLabel("标准答案", {exact: true}).selectOption("D");
  await page.getByLabel("答案来源").selectOption("verified_solution");
  await page.getByLabel("标准答案依据").fill("自拟样例人工核验。");
  await text("核实并入库").click();
  await text("已发布到错题库").waitFor();
  await page.locator("[data-page=home]").click();
  await text("本组 6 题").waitFor();
  const conflict = await upload({name: "conflict.png", mimeType: "image/png", buffer: split(true, 2)});
  assert.equal(conflict.item.status, "review");
  await text("核实").click();
  await text("已有答案 D").waitFor();
  await text("本次答案 C").waitFor();
  await text("查看已有题面与依据").click();
  await page.locator(".duplicate-row .preview-body .stem").waitFor();
  await shot("compare");
  await text("关联为重复").click();
  await text("已关联为重复题").waitFor();
  assert.equal((await read("home")).questionCount, 6);
  assert.equal((await read("home")).pendingCount, 0);
  const verbal = (await read("library?scope=personal&searchable=1")).items.filter(q => q.subject === "Verbal");
  for (const q of verbal) {
    const label = q.type === "CR" ? "抵消机制" : "观点归属";
    fs.writeFileSync(path.join(temp, q.id + ".md"), `---\n网页题库ID: ${q.id}\n逻辑机制: ${label}\n---\n`);
  }
  execFileSync(python, ["-m", "gmat_review.verbal_index", "--db", path.join(temp, "study.db"), "--notes", temp]);
  await text("打开错题库").click();
  await checkLibraryTypes(shot);
  await page.getByLabel("搜索题目").fill("spring finding");
  await text("没有匹配的题目").waitFor(); // The explanation is excluded.
  assert.equal(await page.getByLabel("细分题型").inputValue(), "主旨题");
  await page.getByLabel("细分题型").selectOption("");
  await page.getByLabel("搜索题目").fill("ecologists");
  assert.equal(await page.locator(".library-card").count(), 2);
  await page.getByLabel("搜索题目").fill("nationwide count");
  await page.getByLabel("细分题型").selectOption("主旨题");
  assert.equal(await page.locator(".library-card").count(), 1);
  assert.match(await page.locator(".search-excerpt mark").innerText(), /nationwide count/i);
  const previews = [];
  const track = req => { if (req.url().includes("/api/cards/")) previews.push(req.url().split("/").at(-1)); };
  page.on("request", track);
  await text("展开题面").click();
  await page.locator(".preview-body .passage").waitFor();
  assert.equal(await page.locator(".preview-body .option-row").count(), 5);
  await text("收起题面").click();
  await text("展开题面").click();
  await page.locator(".preview-body .stem").waitFor();
  page.off("request", track);
  assert.deepEqual(previews, ["front"]);
  assert.doesNotMatch(await page.locator("body").innerText(), /标准答案|参考解析|spring finding/);
  await shot("library");
  await text("做这题").click();
  await page.locator(".exam-submit").waitFor();
  assert.match(await page.locator(".exam-clock").innerText(), /04:00|03:59/);
  assert.match(await page.locator(".exam-card-clock").innerText(), /本题用时/);
  assert.doesNotMatch(await page.locator("body").innerText(), /标准答案|参考解析|spring finding/);
  await shot("exam");
  await checkExamLayout(shot);
  await page.waitForTimeout(1150);
  await page.getByRole("button", {name: "重置本题计时"}).click();
  assert.match(await page.locator(".exam-card-clock").innerText(), /00:00/);
  await page.keyboard.press("b");
  await page.keyboard.press("Enter");
  await text("回答错误").waitFor();
  await text("参考解析").waitFor();
  await shot("result");
  assert.ok(await page.locator(".answer-comparison").isHidden());
  await page.setViewportSize({width: 390, height: 844});
  await page.locator(".answer-comparison").waitFor();
  assert.deepEqual(await page.locator(".answer-comparison .letter").allTextContents(), ["B", "A"]);
  assert.deepEqual(await page.locator(".answer-label").allTextContents(), ["本次选择", "正确答案"]);
  await shot("mobile-result");
  await page.setViewportSize({width: 1440, height: 900});
  await text("不会").click();
  await text("编辑错因与笔记").click();
  await text("信息遗漏").click();
  await page.getByLabel("考场快解").fill("Compare seasons.");
  await text("返回错题库").click();
  await page.locator(".library-card").waitFor();
  assert.equal(await page.getByLabel("搜索题目").inputValue(), "nationwide count");
  assert.equal(await page.getByLabel("细分题型").inputValue(), "主旨题");
  assert.equal(await page.getByLabel("题型", {exact: true}).inputValue(), "RC");
  await page.locator("[data-page=home]").click();
  await text("开始复习 →").waitFor();
  const home = await read("home");
  assert.equal(home.attemptCount, 1);
  const id = home.recentCards[0].id;
  const info = await read("cards/" + id + "/notes");
  assert.deepEqual(info.history[0].tags, ["不会"]);
  assert.equal(info.review.quickMethod, "Compare seasons.");
  assert.equal(info.review.primaryError, "信息遗漏");
  await shot("home");
  await page.locator(".dashboard-panes a[href*='/library/']").click();
  await text("正确答案 A").waitFor();
  await shot("notes");
  await text("编辑错因与笔记").click();
  await checkConcurrentNotes(page.url(), () => read("cards/" + id + "/notes"));
  await page.getByLabel("考场快解").fill("Look at the seasons.");
  await page.locator("[data-page=home]").click();
  await text("本组 6 题").waitFor();
  assert.equal((await read("cards/" + id + "/notes")).review.quickMethod, "Look at the seasons.");
  await text("开始复习 →").click();
  await page.locator(".exam-submit").waitFor();
  assert.equal(await page.locator(".exam-position .exam-stat-number").innerText(), "1 of 6");
  await text("保存退出").click();
  await text("自选练习").click();
  await text("全部连做").click();
  await text("5 题/组").click();
  await text("开始第 1 组").click();
  await page.locator(".exam-submit").waitFor();
  await text("第 1 / 2 组").waitFor();
  assert.equal(await page.locator(".exam-position .exam-stat-number").innerText(), "1 of 5");
  const single = page.locator(".exam-content .question:not(.question-split) .stem");
  if (await single.count()) {
    const rect = await single.boundingBox();
    assert.equal(rect.x, 24);
    assert.ok(rect.width > 1360, "Single-column questions should use the full exam width");
  }
  await page.keyboard.press("c");
  await text("保存退出").click();
  await text("继续复习 →").click();
  await page.locator(".exam-submit").waitFor();
  assert.equal(await page.locator("input:checked").inputValue(), "C");
  await page.keyboard.press("p");
  await text("计时已暂停").waitFor();
  await page.reload();
  await text("计时已暂停").waitFor();
  await text("继续作答").click();
  await page.keyboard.press("c");
  await page.keyboard.press("Enter");
  await text("下一题 →").click();
  await page.locator(".exam-submit").waitFor();
  await text("保存退出").click();
  await text("继续复习 →").waitFor();
  await page.setViewportSize({width: 390, height: 844});
  await shot("mobile");
  assert.ok(await page.locator("#navigation").evaluate(nav => Math.abs(nav.getBoundingClientRect().bottom - innerHeight) < 2));
  await page.locator("[data-page=library]").click();
  await page.locator(".library-card").first().waitFor();
  await shot("mobile-library");
  assert.ok(await page.locator("#library-filters").isHidden());
  await page.locator(".filter-toggle").click();
  await page.getByLabel("科目", {exact: true}).selectOption("Quant");
  await page.getByLabel("题型", {exact: true}).selectOption("算术");
  await page.getByLabel("细分题型").selectOption("分数与小数");
  await shot("mobile-quant-filters");
  assert.equal(await page.locator(".library-card").count(), 1);
  await page.locator(".filter-toggle").click();
  assert.ok(await page.locator("#library-filters").isHidden());
  await text("重置").click();
  assert.equal(await page.getByLabel("题型", {exact: true}).inputValue(), "");
  assert.equal(await page.getByLabel("细分题型").inputValue(), "");
  assert.equal(await page.locator(".library-card").count(), 6);
  await page.locator("[data-page=analytics]").click();
  await page.locator(".metrics").waitFor();
  await shot("mobile-analytics");
  await page.locator("[data-page=imports]").click();
  await page.locator(".import-row").first().waitFor();
  await shot("mobile-imports");
  await page.locator("[data-page=home]").click();
  await text("继续复习 →").click();
  await page.locator(".exam-submit").waitFor();
  await shot("mobile-exam");
  await page.setViewportSize({width: 1440, height: 900});
  for (let i = 2; i <= 5; i++) {
    await text(i + " of 5").waitFor();
    await page.locator(".option-row").first().click();
    await page.locator(".exam-submit").click();
    await text(i === 5 ? "完成本组复习" : "下一题 →").click();
  }
  await text("查看记录").click();
  await page.locator(".notes-layout").waitFor();
  await page.goBack();
  const nextGroup = page.getByRole("button", {name: /开始下一组/});
  await nextGroup.waitFor();
  await page.reload();
  await nextGroup.click();
  await text("第 2 / 2 组").waitFor();
  assert.equal(await page.locator(".exam-position .exam-stat-number").innerText(), "1 of 1");
  await page.keyboard.press("d");
  await text("保存退出").click();
  await page.locator("[data-page=library]").click();
  await text("做这题").click();
  await page.locator(".exam-submit").waitFor();
  await page.keyboard.press("a");
  await text("保存退出").click();
  await text("继续此题").waitFor();
  await page.locator("[data-page=home]").click();
  await text("继续复习 →").click();
  await text("第 2 / 2 组").waitFor();
  assert.equal(await page.locator("input:checked").inputValue(), "D");
  assert.equal((await read("home")).attemptCount, 6);
  await checkScheduling(base, read, split(true));
  await checkReviewAlignment(base, read, shot);
  assert.deepEqual(errors, []);
  console.log("PASS paste, upload, duplicate, review, search preview + return, RC split and stacked, reset, exam typography, daily and custom 5+1, notes autosave, paused reload, summary restore, separate bookmarks, mobile, no spoilers, FSRS preview + next-day recall", temp);
}

main().catch(async error => {
  console.error(error);
  if (page) console.error((await page.locator("body").innerText()).slice(-850));
  process.exitCode = 1;
}).finally(async () => {await browser?.close(); service.kill();});
