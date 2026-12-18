import {api, button, dateLabel, el, empty, errorText, ERRORS,
  details, face, optionRow, notesSummary, getPrefs, heading, historyList, input, isTypingTarget, link, masteryPill,
  mount, libraryReturn, loadFrontOnOpen, originalSourceDrawer, scheduleFor, pane, pill, rich, route, saveCustomQueue,
  savePrefs, select, shelves, SUBJECTS, summaryStatus} from "./ui.js";
import {daysUntilDate, MASTERY_META, retentionLabel} from "./schedule.js";
import {importsPage, sourcePage, draftPage} from "./imports.js";
import {makeBatchMeta, normalizeGroupSize, reviewPlan, splitIntoGroups} from "./plan.js";
import {createPasteImportPanel} from "./paste.js";
import {practicePage, savedSession} from "./practice.js";
import {classify, typeLabel} from "./question-types.js";
import {savedSingle} from "./session.js";
import {guardReviewNavigation, reviewEditor} from "./notes.js";
import {analyticsPage} from "./analytics.js";
import {aiReview} from "./ai.js";

const screen = document.querySelector("#screen");
const navigation = document.querySelector("#navigation");
const navIndicator = navigation?.querySelector(".nav-indicator");
const countdownBox = document.querySelector("#sprint-countdown");
const shortcutDialog = document.querySelector("#shortcut-dialog");
const navPaths = {home: "/", library: "/library", practice: "/practice", analytics: "/analytics", imports: "/imports"};
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let lifecycle;
let indicatorReady = false;

function syncNavIndicator(instant = false) {
  if (!navIndicator || !navigation) return;
  const active = navigation.querySelector('[aria-current="page"]');
  if (!active || getComputedStyle(navIndicator).display === "none") return;
  const left = active.offsetLeft;
  const width = active.offsetWidth;
  if (!width) return;
  const snap = instant || !indicatorReady || reduceMotion.matches;
  if (snap) navIndicator.classList.add("is-instant");
  navIndicator.style.width = width + "px";
  navIndicator.style.transform = `translate3d(${left}px, 0, 0)`;
  navIndicator.dataset.ready = "true";
  if (snap) {
    navIndicator.getBoundingClientRect();
    navIndicator.classList.remove("is-instant");
    indicatorReady = true;
  }
}

function revealHeading(view) {
  if (reduceMotion.matches) return;
  const title = view.querySelector(".page-head h1");
  if (!title || typeof title.animate !== "function") return;
  title.animate(
    [
      {transform: "translateY(8px)"},
      {transform: "translateY(0)"},
    ],
    {duration: 180, easing: "cubic-bezier(.2,.8,.2,1)", fill: "both"},
  );
}

function renderCountdown() {
  const {examDate} = getPrefs();
  const days = daysUntilDate(examDate);
  const edit = () => {
    const dateInput = el("input", {type: "date", value: examDate, required: true, "aria-label": "设置目标考试日期"});
    const dialog = el("dialog", {class: "modal-dialog exam-date", "aria-labelledby": "date-title"},
      el("form", {class: "form-stack", onsubmit: event => {
        event.preventDefault();
        savePrefs({examDate: dateInput.value});
        dialog.close();
        renderCountdown();
        const {page} = readLocation();
        if (page === "home" || page === "analytics") showPage();
        else window.dispatchEvent(new Event("gmat-exam-date"));
        countdownBox.querySelector("button").focus();
      }},
      el("h2", {id: "date-title"}, "设置考试日"),
      dateInput,
      el("div", {class: "actions"},
        button("取消", () => dialog.close(), "quiet"),
        button("确定", null, "primary", {type: "submit"}))));
    dialog.addEventListener("close", () => dialog.remove(), {once: true});
    document.body.append(dialog);
    dialog.showModal();
  };
  const label = days === null ? "设置考试日" : days > 0 ? "距考试" : days === 0 ? "今天考试" : "考试日已过";
  countdownBox.replaceChildren(button([
    el("span", {class: "calendar-symbol", "aria-hidden": "true"}),
    label, days > 0 ? el("strong", {}, days + " 天") : null,
  ], edit, "countdown-trigger", {title: examDate ? "考试日 " + examDate + "，点按修改" : label, "aria-haspopup": "dialog"}));
}

function rows(items, scope, recent = false) {
  return el("ul", {class: "dashboard-list"}, items.map(item => {
    const status = summaryStatus(item);
    const date = recent ? item.lastAt : item.createdAt;
    return el("li", {},
      el("a", {href: route(recent ? "/library/" + item.id : "/practice/" + item.id, {scope, subject: item.subject})},
        el("span", {class: "row-meta"},
          item.subject ? el("span", {class: "subject-name " + item.subject.toLowerCase()}, item.subject) : null,
          el("span", {class: "row-status " + status.tone}, status.label),
          el("time", {datetime: date}, dateLabel(date))),
        el("span", {class: "row-text", lang: "en"}, rich(item.stem)),
      ),
    );
  }));
}

// Draw the actual subject distribution. HTML links carry the same counts for
// keyboard and screen-reader users. Never exclude unclassified questions.
function libraryBreakdown(data, scope) {
  const total = data.questionCount;
  const counts = SUBJECTS.map(name => [name, data.subjects[name] || 0]);
  const other = total - counts.reduce((sum, [, count]) => sum + count, 0);
  if (other > 0) counts.push(["未分类", other]);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 120 120");
  svg.setAttribute("aria-hidden", "true");
  let offset = 0;
  const list = el("div", {class: "subject-list"});
  for (const [name, count] of counts) {
    const category = name === "未分类" ? "other" : name.toLowerCase();
    if (count > 0) {
      const segment = document.createElementNS(svg.namespaceURI, "circle");
      const percent = 100 * count / total;
      const gap = count === total ? 0 : Math.min(1, percent / 6);
      for (const [attr, value] of Object.entries({
        class: category, cx: 60, cy: 60, r: 52, pathLength: 100,
        "stroke-dasharray": (percent - gap) + " 100", "stroke-dashoffset": -offset - gap / 2,
      })) segment.setAttribute(attr, value);
      svg.append(segment);
      offset += percent;
    }
    const subject = category === "other" ? "unclassified" : name;
    list.append(el("a", {href: route("/library", {scope, subject})},
      el("span", {class: "subject-name " + category}, name), el("span", {class: "subject-count"}, count + " 题")));
  }
  return el("nav", {class: "banner-shelves", "aria-label": "按科目浏览错题库"},
    el("a", {class: "library-ring", href: route("/library", {scope}), "aria-label": "错题库 · 共 " + total + " 题"},
      svg, el("strong", {}, total), el("span", {}, "题库总数")), list);
}

async function homePage(view, {scope, signal}) {
  const banner = el("section", {class: "review-banner"});
  const dashboard = el("div", {class: "dashboard-panes"});
  const pending = el("div", {class: "import-reminder"});
  let revision = 0;
  async function refresh() {
    const current = ++revision;
    const data = await api("/home?scope=" + scope);
    if (signal.aborted || current !== revision) return;
    const plan = reviewPlan(data.candidates || []);
    const saved = savedSession(scope);
    const available = new Set(data.candidates?.map(item => item.id));
    const resume = saved && saved.ids.every(id => available.has(id));
    const count = plan.ids.length;
    const later = count - plan.due - plan.unseen;
    const summary = [
      plan.due && `${plan.due} 道到期`, plan.unseen && `${plan.unseen} 道未做`,
      later && `${later} 道回顾`,
    ].filter(Boolean).join(" · ");
    const start = () => {
      if (resume) location.hash = route("/practice", {scope, run: 1, resume: 1});
      else {
        const built = makeBatchMeta(plan.allIds, plan.groupSize, 0);
        const queue = saveCustomQueue(built.ids, {label: "今日复习", batch: built.batch, noSplit: true});
        location.hash = route("/practice", {scope, run: 1, queue});
      }
    };
    const resumeBatch = resume && saved.batch ? `（第 ${saved.batch.index + 1} / ${saved.batch.total} 组）` : "";
    banner.classList.toggle("empty-shelf", !count);
    mount(banner,
      el("div", {class: "banner-primary"},
        el("h2", {}, resume ? `上次练到第 ${saved.index + 1} / ${saved.ids.length} 题` :
          count ? `本组 ${count} 题` : scope === "sample" ? "体验自拟样例" : "贴一张截图，开始复习"),
        el("p", {}, resume ? `${saved.label || "单题复习"}${resumeBatch} · 已保存进度和计时` :
          count ? summary + " · 约 " + plan.minutes + " 分钟" :
          scope === "sample" ? "4 张截图，涵盖 Quant、Verbal 和 DI。" : "题面完整、答案有依据的单选题会自动加入错题库。"),
        el("div", {class: "actions"},
          count ? button(resume ? "继续复习 →" : "开始复习 →", start, "bright") : null,
          count ? link("自选练习", route("/practice", {scope}), "banner-link") : null,
          !count && scope === "sample" ? link("导入样例", route("/imports", {scope}), "bright") : null)),
      count ? libraryBreakdown(data, scope) : null);
    mount(pending, data.pendingCount
      ? link(`${data.pendingCount} 份待核实 →`, route("/imports", {scope, status: "action"}), "text")
      : null);
    const reviewed = new Set(data.recentCards.map(item => item.id));
    const fresh = data.newCards.filter(item => !reviewed.has(item.id));
    mount(dashboard, fresh.length ? pane("新入库", rows(fresh, scope)) : null,
      data.recentCards.length ? pane("最近复习", rows(data.recentCards, scope, true)) : null);
  }
  await refresh();
  if (signal.aborted) return;
  mount(view,
    heading(scope === "sample" ? "今日复习 · 样例" : "今日复习", [pending,
      scope === "sample" ? link("返回个人题库", route("/"), "quiet") : null]),
    banner,
    scope === "personal" ? createPasteImportPanel({signal, compact: true, onImport: refresh}) : null,
    dashboard);
}

// The index includes the passage, options and source. Show why a short
// stem matched without requesting a solution or loading every card.
function searchExcerpt(item, q) {
  if (!q) return null;
  const normalize = value => value.replace(/\s+/g, " ");
  if (normalize(item.stem).toLowerCase().includes(q)) return null;
  const text = normalize(item.searchText || "");
  const at = text.toLowerCase().indexOf(q);
  if (at < 0) return null;
  const start = Math.max(0, at - 55);
  const end = at + q.length;
  return el("span", {class: "search-excerpt"}, start ? "… " : "", text.slice(start, at),
    el("mark", {}, text.slice(at, end)), text.slice(end, end + 65), end + 65 < text.length ? " …" : "");
}

function cardPreview(item, query) {
  const body = el("div", {class: "preview-body"});
  const label = el("span", {class: "preview-label"}, "展开题面");
  const preview = el("details", {class: query ? "card-preview searching" : "card-preview"},
    el("summary", {}, el("span", {class: "library-stem prose", lang: "en"}, rich(item.stem)),
      searchExcerpt(item, query), label), body);
  loadFrontOnOpen(preview, body, item.id);
  preview.addEventListener("toggle", () => {
    label.textContent = preview.open ? "收起题面" : "展开题面";
  });
  return preview;
}

// Keep the original topic searchable. On reviewed cards its older wording
// can contradict the current prompt classification or mechanism.
function libraryTopic(item) {
  const {family, subtype, topic} = item;
  if (item.mechanism) return [family, subtype, item.mechanism].join(" · ");
  let detail = (topic || "").replace(/^(?:CR|RC|Data Sufficiency)\b[\s·:：-]*/i, "");
  const category = family === "未分类" ? item.type : family;
  if (detail.startsWith(category + " · ")) detail = detail.slice(category.length + 3);
  const showSubtype = subtype !== "未分类" && !detail.includes(subtype.replace(/题$/, ""));
  return [category, showSubtype ? subtype : "", detail === category ? "" : detail].filter(Boolean).join(" · ");
}

// Counts include the search, status and error filters, but not the level
// itself. Keep existing selections even if a search currently matches nothing.
function typeOptions(control, title, available, matches, field, selected) {
  const counts = new Map();
  for (const entry of matches) counts.set(entry[field], (counts.get(entry[field]) || 0) + 1);
  const labels = [...new Set(available.map(item => item[field]))];
  labels.sort((a, b) => Number(a === "未分类") - Number(b === "未分类")
    || (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b, "zh-CN"));
  control.replaceChildren(el("option", {value: ""}, title), ...labels.map(key =>
    el("option", {value: key, disabled: !counts.has(key) && selected !== key},
      typeLabel(key) + " (" + (counts.get(key) || 0) + ")")));
  control.disabled = !labels.length;
  control.value = labels.includes(selected) ? selected : "";
  return control.value;
}

async function libraryPage(view, {scope, params, signal}) {
  let items = [];
  const list = el("div");
  const meta = el("div", {class: "library-meta-bar"});
  const chips = el("div", {class: "chip-group", role: "group", "aria-label": "按掌握状态筛选"});
  let state = params.get("state") || "all";
  const query = input(params.get("q") || "", render, {type: "search", placeholder: "搜索题目", "aria-label": "搜索题目",
    title: "搜索题干、选项、文章、来源、题型或知识点"});
  let family = params.get("type") || "", subtype = params.get("subtype") || "";
  let mechanism = params.get("mechanism") || "";
  const subject = select(params.get("subject") || "", [["", "全部科目"], ...SUBJECTS, ["unclassified", "未分类"]], () => {
    family = subtype = mechanism = "";
    render();
  }, {"aria-label": "科目"});
  const typeFilter = select("", [], value => {
    family = value;
    subtype = mechanism = "";
    render();
  }, {"aria-label": "题型"});
  const subtypeFilter = select("", [], value => {
    subtype = value;
    mechanism = "";
    render();
  }, {"aria-label": "细分题型", class: "library-subtype"});
  const mechanismFilter = select("", [], value => {
    mechanism = value;
    render();
  }, {"aria-label": "逻辑机制", class: "library-mechanism"});
  const reason = select(params.get("error") || "", [["", "全部错因"], ...ERRORS], render, {"aria-label": "错因"});
  const sort = select(params.get("sort") || "newest", [
    ["newest", "最新入库"], ["weakest", "正确率最低"], ["least", "复习最少"], ["recent", "最近复习"],
  ], render, {"aria-label": "排序方式"});
  const moreFilters = el("div", {id: "library-filters"}, subject, typeFilter, subtypeFilter,
    el("div", {class: "library-options"}, mechanismFilter, reason, sort));
  const toggleFilters = button("筛选", () => {
    toggleFilters.setAttribute("aria-expanded", String(moreFilters.classList.toggle("expanded")));
  }, "filter-toggle", {"aria-controls": moreFilters.id, "aria-expanded": "false"});
  if (params.get("topic") && !query.value) query.value = params.get("topic");
  const filters = {
    all: ["全部", () => true],
    unseen: ["未做过", item => !item.attemptCount],
    wrong: ["曾做错", item => item.correctCount < item.attemptCount],
    mastered: ["已全对", item => item.attemptCount && item.correctCount === item.attemptCount],
  };
  if (!Object.hasOwn(filters, state)) state = "all";
  function renderChips() {
    chips.replaceChildren(...Object.entries(filters).map(([key, [label]]) =>
      button(label, () => {state = key; renderChips(); render();},
        state === key ? "chip active" : "chip", {"aria-pressed": String(state === key)})));
  }
  function render() {
    if (signal.aborted) return;
    const q = query.value.trim().toLowerCase().replace(/\s+/g, " ");
    const pool = items.filter(item => !subject.value || subject.value === (item.subject || "unclassified"));
    const matches = pool.filter(item => {
      if (reason.value && ![item.primaryError, ...item.secondaryErrors].includes(reason.value)) return false;
      if (!filters[state][1](item)) return false;
      const text = [item.searchText || item.stem, item.subject, item.type, item.topic, typeLabel(item.family),
        item.subtype, item.mechanism, item.primaryError, ...item.secondaryErrors];
      return !q || text.join(" ").replace(/\s+/g, " ").toLowerCase().includes(q);
    });
    family = typeOptions(typeFilter, "全部题型", pool, matches, "family", family);
    const inFamily = item => item.family === family;
    const within = family ? matches.filter(inFamily) : matches;
    subtype = typeOptions(subtypeFilter, family ? "全部细分题型" : "细分题型", pool.filter(inFamily),
      within, "subtype", subtype);
    const inSubtype = item => !subtype || item.subtype === subtype;
    const candidates = within.filter(inSubtype);
    const showMechanisms = subject.value === "Verbal" || family === "CR" || family === "RC";
    const tagged = showMechanisms ? pool.filter(item =>
      item.mechanism && (!family || inFamily(item)) && inSubtype(item)) : [];
    mechanism = typeOptions(mechanismFilter, "逻辑机制", tagged, candidates, "mechanism", mechanism);
    mechanismFilter.hidden = !tagged.length;
    mechanismFilter.title = mechanism || "按已核对的主机制筛选";
    const filtered = mechanism ? candidates.filter(item => item.mechanism === mechanism) : candidates;
    const current = route("/library", {scope, q: query.value.trim(), subject: subject.value,
      type: family, subtype, mechanism, error: reason.value, state: state === "all" ? "" : state,
      sort: sort.value === "newest" ? "" : sort.value});
    if (location.hash !== current) history.replaceState(null, "", current);
    const active = [subject.value, family, subtype, mechanism, reason.value, sort.value !== "newest"].filter(Boolean).length;
    toggleFilters.textContent = active ? "筛选 " + active : "筛选";
    const accuracy = item => item.attemptCount ? item.correctCount / item.attemptCount : -1;
    if (sort.value === "weakest") filtered.sort((a, b) => accuracy(a) - accuracy(b) || b.attemptCount - a.attemptCount);
    if (sort.value === "least") filtered.sort((a, b) => a.attemptCount - b.attemptCount);
    if (sort.value === "recent") filtered.sort((a, b) => (b.lastAt || "").localeCompare(a.lastAt || ""));
    const reset = () => {
      query.value = subject.value = reason.value = family = subtype = mechanism = "";
      sort.value = "newest";
      state = "all";
      renderChips();
      render();
    };
    const groupSize = normalizeGroupSize(getPrefs().groupSize);
    const filteredGroups = splitIntoGroups(filtered, groupSize);
    const drillLabel = filteredGroups.length > 1 ? `分组练习 · 每组 ${groupSize} 题` : "全部练习";
    mount(meta, el("div", {class: "line-items"}, chips,
      el("span", {class: "result-count", role: "status"}, filtered.length + " 题"),
      q || active || state !== "all" ? button("重置", reset, "text") : null),
      filtered.length > 1 ? button(drillLabel, () => {
        const allIds = filtered.map(item => item.id);
        const built = makeBatchMeta(allIds, groupSize, 0);
        const queue = saveCustomQueue(built.ids, {
          subject: SUBJECTS.includes(subject.value) ? subject.value : "", label: "题库筛选", batch: built.batch, noSplit: groupSize === 0, from: current,
        });
        location.hash = route("/practice", {scope, queue, run: 1});
      }, "quiet") : null);
    if (!filtered.length) {
      list.replaceChildren(pane("题目", items.length ? empty("没有匹配的题目", "试试其他关键词，或重置筛选。")
        : empty("还没有题目", scope === "sample" ? "先导入自拟样例。" : "可直接在此粘贴截图。",
          scope === "sample" ? link("导入样例", route("/imports", {scope}), "primary") : null)));
      return;
    }
    const single = savedSingle(scope);
    list.replaceChildren(el("div", {class: "library-list"}, filtered.map(item => {
      const status = summaryStatus(item);
      const from = current + "&focus=" + encodeURIComponent(item.id);
      return el("article", {class: "library-card", id: "card-" + item.id},
        el("div", {class: "library-main"},
          el("div", {class: "line-items muted"},
            item.subject ? pill(item.subject, item.subject.toLowerCase()) : null,
            el("span", {title: item.topic || null}, libraryTopic(item)),
            item.primaryError ? pill(item.primaryError, "error-pill") : null),
          cardPreview(item, q)),
        el("div", {class: "library-end"},
          item.attemptCount ? el("small", {class: "muted"}, "已练 " + item.attemptCount + " 次 · " + status.label) : null,
          el("div", {class: "actions"},
            link("复盘笔记", route("/library/" + item.id, {scope, from}), "text"),
            single?.ids[0] === item.id
              ? link("继续此题", route("/practice", {scope, run: 1, resume: 1, session: single.token, from}), "primary")
              : link("做这题", route("/practice/" + item.id, {scope, subject: item.subject, from}), "primary"))));
    })));
  }
  let revision = 0;
  async function refresh() {
    const current = ++revision;
    const data = await api("/library?searchable=1&scope=" + scope);
    if (signal.aborted || current !== revision) return;
    items = data.items.map(item => {
      const [family, subtype] = classify(item);
      return {...item, stem: item.stem.slice(0, 280), family, subtype};
    });
    render();
  }
  renderChips();
  await refresh();
  if (signal.aborted) return;
  mount(view, heading("错题库", shelves("/library", scope)),
    el("div", {class: "filter-bar"},
      el("div", {class: "library-search"}, query), toggleFilters, moreFilters,
      scope === "personal" ? createPasteImportPanel({signal, compact: true, inline: true, onImport: refresh}) : null, meta),
    list);
  const target = params.get("focus");
  if (target) document.getElementById("card-" + target)?.scrollIntoView({block: "nearest"});
}

async function notesPage(view, {scope, id, params, signal}) {
  const [data, front] = await Promise.all([api("/cards/" + id + "/notes"), api("/cards/" + id + "/front")]);
  const result = data.attemptCount ? await api("/cards/" + id + "/explanation") : null;
  if (signal.aborted) return;
  const back = libraryReturn(params.get("from"), scope);
  const summary = el("div", {}, notesSummary(data.review, data.type, data.subject));
  const editor = reviewEditor(id, data, summary, signal);
  const scheduleLine = el("div", {class: "line-items"});
  const renderSchedule = () => {
    const sched = scheduleFor(data);
    mount(scheduleLine, data.subject ? pill(data.subject, data.subject.toLowerCase()) : null,
      data.type ? pill(data.type) : null, masteryPill(MASTERY_META[sched.mastery]),
      sched.mastery ? pill(sched.dueLabel, sched.due ? "review" : "published") : null,
      sched.mastery ? el("span", {class: "muted"}, retentionLabel(sched.retrievability)) : null);
  };
  renderSchedule();
  window.addEventListener("gmat-exam-date", renderSchedule, {signal});

  mount(view,
    heading("复盘笔记", link("做这题", route("/practice/" + id, {scope, subject: data.subject, from: back}), "primary"),
      el("a", {class: "crumb", href: back || route("/library", {scope})}, "← 错题库")),
    scheduleLine,
    el("div", {class: "dashboard-panes notes-layout"},
      el("div", {class: "form-stack"},
        el("section", {class: "question-paper"}, face(front,
          el("div", {class: "options"}, front.options.map(option =>
            optionRow(option, null, result?.answer.optionId === option.id ? "is-key" : ""))),
          {passageCollapsible: true, passageOpen: false})),
        result ? originalSourceDrawer(id, scope) : null),
      el("div", {class: "form-stack"},
        result ? pane("正确答案 " + result.answer.optionId,
          result.officialExplanation ? el("p", {class: "prose"}, rich(result.officialExplanation)) : null,
          result.agentSuggestion ? details("解题建议", el("p", {class: "prose"}, rich(result.agentSuggestion)), !result.officialExplanation) : null,
          details("答案依据", el("p", {class: "prose"}, rich(result.answer.evidence))),
          aiReview(id, signal)) : null,
        pane("个人复盘", summary, editor.drawer),
        result ? details("作答记录 · " + data.attemptCount + " 次", historyList(data.history)) : null)));

}

function readLocation() {
  const [path, query] = (location.hash.startsWith("#/") ? location.hash.slice(1) : "/").split("?", 2);
  const [, segment = "", id] = path.split("/");
  const params = new URLSearchParams(query);
  const scope = params.get("scope") === "sample" ? "sample" : "personal";
  const page = segment === "draft" ? "imports" : segment || "home";
  return {page, segment, id, params, scope};
}

async function showPage() {
  if (!(await guardReviewNavigation())) return;
  lifecycle?.abort();
  lifecycle = new AbortController();
  const context = {...readLocation(), signal: lifecycle.signal};
  const {page, id, scope, segment} = context;
  for (const item of navigation.querySelectorAll("a")) {
    item.href = route(navPaths[item.dataset.page], {scope});
    if (item.dataset.page === (page === "practice" ? "home" : page)) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
  syncNavIndicator();
  document.querySelector("#brand").href = route("/", {scope});
  const view = el("div", {class: "view " + page + "-view"}, el("p", {class: "loading", role: "status"}, "正在读取…"));
  screen.replaceChildren(view);
  window.scrollTo(0, 0);
  screen.focus({preventScroll: true});
  try {
    if (segment === "draft" && id) await draftPage(view, context);
    else if (page === "home") await homePage(view, context);
    else if (page === "library") await (id ? notesPage : libraryPage)(view, context);
    else if (page === "analytics") await analyticsPage(view, context);
    else if (page === "imports") await (id ? sourcePage : importsPage)(view, context);
    else if (page === "practice") await practicePage(view, context);
    else view.replaceChildren(heading("找不到该页面", null), link("返回首页", route("/", {scope}), "primary"));
    if (!context.signal.aborted && !view.querySelector(".exam-shell")) revealHeading(view);
  } catch (error) {
    if (!context.signal.aborted) view.replaceChildren(heading("无法打开页面"),
      pane("本机服务", empty(errorText(error), null, button("重试", showPage, "primary"))));
  }
}

document.querySelector(".skip-link")?.addEventListener("click", event => {
  event.preventDefault();
  screen.focus();
});

document.querySelector("#shortcut-trigger")?.addEventListener("click", () => {
  if (shortcutDialog && !shortcutDialog.open) shortcutDialog.showModal();
});
document.querySelector("#shortcut-close")?.addEventListener("click", () => shortcutDialog?.close());
shortcutDialog?.addEventListener("click", event => {
  if (event.target === shortcutDialog) shortcutDialog.close();
});
window.addEventListener("keydown", event => {
  if (event.key === "?" && !isTypingTarget(event.target) && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (shortcutDialog?.open) shortcutDialog.close();
    else if (!document.querySelector("dialog[open]")) shortcutDialog?.showModal();
  }
});

renderCountdown();
window.addEventListener("hashchange", showPage);
window.addEventListener("resize", () => syncNavIndicator(true));
document.fonts?.ready?.then(() => syncNavIndicator(true));
showPage();
