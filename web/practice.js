import {ANSWER_SOURCES, api, button, clockLabel, DEFAULT_PREFS, details, el, empty, errorText, face, feedback, field,
  flash, getPrefs, heading, historyList, input, isTypingTarget, link, loadCustomQueue, mount,
  libraryReturn, notesSummary, optionRow, originalSourceDrawer, pacingMsFor, pane, pill, randomId, rich, route,
  saveCustomQueue, savePrefs, scheduleFor, shelves, SUBJECTS, TAGS} from "./ui.js";
import {scheduleHint as describeSchedule} from "./schedule.js";
import {GROUP_SIZES, makeBatchMeta, normalizeGroupSize, splitIntoGroups} from "./plan.js";
import {reviewEditor} from "./notes.js";
import {aiReview} from "./ai.js";
import {examFace} from "./exam.js";
import {clearSession, savedSession, sessionWriter} from "./session.js";

export {savedSession};

const SECTIONS = {Quant: "Quantitative Reasoning", Verbal: "Verbal Reasoning", DI: "Data Insights"};

function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function sessionBudgetMs(items, prefs) {
  if (!prefs.pacingEnabled) return 0;
  return items.reduce((total, item) => total + pacingMsFor(item, prefs), 0);
}

function defaultQueueOrder(items) {
  return [...items].sort((a, b) => {
    if (!a.lastAt && !b.lastAt) return 0;
    if (!a.lastAt) return -1;
    if (!b.lastAt) return 1;
    return a.lastAt.localeCompare(b.lastAt);
  });
}

function setup(view, scope, libraryItems) {
  let prefs = getPrefs();
  let mode = "default"; // default | unseen | wrong | shuffle
  let shuffledPool = [];
  const modes = [
    ["default", "标准顺序", "先练新题，再按上次复习时间排序"],
    ["unseen", "未做过", "只练新题"],
    ["wrong", "曾做错", "按正确率从低到高"],
    ["shuffle", "随机乱序", "打乱题目顺序"],
  ];

  const filterForMode = subject => {
    const base = mode === "shuffle" ? shuffledPool : libraryItems;
    let items = subject ? base.filter(item => item.subject === subject) : [...base];
    if (mode === "default") items = defaultQueueOrder(items);
    else if (mode === "unseen") items = items.filter(item => item.attemptCount === 0);
    else if (mode === "wrong") {
      items = items
        .filter(item => item.attemptCount > 0 && item.correctCount < item.attemptCount)
        .sort((a, b) => (a.correctCount / a.attemptCount) - (b.correctCount / b.attemptCount));
    }
    return items;
  };

  const startRange = (subject, label, batchIndex = 0) => {
    const items = filterForMode(subject);
    if (!items.length) return;
    const groupSize = normalizeGroupSize(prefs.groupSize);
    const allIds = items.map(item => item.id);
    if (groupSize === 0) {
      const queueKey = saveCustomQueue(allIds, {subject, label, noSplit: true});
      location.hash = route("/practice", {scope, subject, queue: queueKey, run: "1"});
      return;
    }
    const built = makeBatchMeta(allIds, groupSize, batchIndex);
    const queueKey = saveCustomQueue(built.ids, {subject, label, batch: built.batch});
    location.hash = route("/practice", {scope, subject, queue: queueKey, run: "1"});
  };

  const rangeGrid = el("div", {class: "practice-ranges"});
  const modeGroup = el("div", {class: "mode-grid", role: "radiogroup", "aria-label": "出题策略"});
  const groupSizeChips = el("div", {class: "chip-group", role: "radiogroup", "aria-label": "每组题数"});

  const renderModes = () => {
    modeGroup.replaceChildren(...modes.map(([key, title, desc]) =>
      el("button", {
        type: "button",
        class: "mode-card" + (mode === key ? " active" : ""),
        role: "radio",
        "aria-checked": String(mode === key),
        onclick: () => {
          mode = key;
          if (key === "shuffle") shuffledPool = shuffle(libraryItems);
          renderModes();
          renderRanges();
        },
      }, el("strong", {}, title), el("small", {class: "muted"}, desc)),
    ));
  };

  const renderGroupSizes = () => {
    const activeSize = normalizeGroupSize(prefs.groupSize);
    groupSizeChips.replaceChildren(...GROUP_SIZES.map(size => {
      const active = activeSize === size;
      const label = size > 0 ? `${size} 题/组` : "全部连做";
      return el("button", {
        type: "button",
        class: "chip" + (active ? " active" : ""),
        role: "radio",
        "aria-checked": String(active),
        onclick: () => {
          prefs = savePrefs({groupSize: size});
          renderGroupSizes();
          renderRanges();
        },
      }, label);
    }));
  };

  const renderRanges = () => {
    const entries = [["", "全部科目"], ...SUBJECTS.map(subject => [subject, subject])];
    const groupSize = normalizeGroupSize(prefs.groupSize);
    const modeLabel = modes.find(m => m[0] === mode)[1];
    rangeGrid.replaceChildren(...entries.map(([subject, name]) => {
      const items = filterForMode(subject);
      const count = items.length;
      const groups = splitIntoGroups(items, groupSize);
      const firstBudgetMs = groups.length ? sessionBudgetMs(groups[0], prefs) : 0;
      const duration = firstBudgetMs ? (groups.length > 1 ? "首组 " : "") + clockLabel(firstBudgetMs) : "";
      const summaryText = [count + " 题", duration].filter(Boolean).join(" · ");
      const label = `${name} · ${modeLabel}`;
      const groupPicker = groups.length > 1
        ? el("details", {class: "group-picker"},
          el("summary", {}, `自选分组 · 共 ${groups.length} 组`),
          el("div", {class: "group-chip-grid"}, groups.map((group, idx) => {
            const startNum = idx * groupSize + 1;
            const endNum = startNum + group.length - 1;
            const gBudget = sessionBudgetMs(group, prefs);
            return button(
              `第 ${idx + 1} 组 (${startNum}–${endNum})`,
              () => startRange(subject, label, idx),
              "chip",
              {title: `第 ${idx + 1} 组 · ${group.length} 题${gBudget ? ` · 限时 ${clockLabel(gBudget)}` : ""}`},
            );
          })))
        : null;
      return el("div", {class: "practice-range" + (groups.length > 1 ? " has-groups" : "")},
        el("div", {class: "practice-range-head"},
          el("div", {},
            el("strong", {}, name),
            count ? el("small", {}, summaryText) : null),
          count
            ? button(groups.length > 1 ? "开始第 1 组" : "开始", () => startRange(subject, label, 0), "primary")
            : el("span", {class: "muted"}, "暂无题目")),
        groupPicker,
      );
    }));
  };

  const pacingNotice = feedback();
  const pacingCheck = el("label", {class: "check"},
    el("input", {
      type: "checkbox",
      checked: prefs.pacingEnabled,
      onchange: event => {
        prefs = savePrefs({pacingEnabled: event.target.checked});
        renderRanges();
      },
    }),
    el("span", {}, "启用本组倒计时（合计各题参考时长）"),
  );
  const hideCheck = el("label", {class: "check"},
    el("input", {
      type: "checkbox",
      checked: prefs.hideTimer,
      onchange: event => {
        prefs = savePrefs({hideTimer: event.target.checked});
      },
    }),
    el("span", {}, "默认隐藏时间（可按 T 切换）"),
  );
  const splitCheck = el("label", {class: "check"},
    el("input", {
      type: "checkbox",
      checked: prefs.rcLayout === "split",
      onchange: event => {
        prefs = savePrefs({rcLayout: event.target.checked ? "split" : "stack"});
      },
    }),
    el("span", {}, "RC 共用文章默认采用左右分屏布局（左文右题）"),
  );

  const pacingInputs = el("div", {class: "field-grid"}, [
    ["Quant", "Quant 参考（秒）"],
    ["Verbal", "Verbal 非 RC（秒）"],
    ["RC", "RC 参考（秒）"],
    ["DI", "DI 参考（秒）"],
  ].map(([key, label]) => field(label,
    input(String(prefs.pacingSec[key]), value => {
      const num = Math.max(30, Math.min(900, Number(value) || DEFAULT_PREFS.pacingSec[key]));
      prefs = savePrefs({pacingSec: {[key]: num}});
      renderRanges();
      flash(pacingNotice, "考场节奏配置已自动保存。", "success");
    }, {type: "number", min: 30, max: 900, step: 5}))));

  renderModes();
  renderGroupSizes();
  renderRanges();

  const saved = savedSession(scope);
  const savedBatch = saved?.batch ? `（第 ${saved.batch.index + 1}/${saved.batch.total} 组）` : "";
  const groupSizeRow = el("div", {class: "group-size-row"},
    el("span", {class: "field-label"}, "每组题数 · 各组独立计时"),
    groupSizeChips);
  mount(view,
    heading("自选练习", shelves("/practice", scope)),
    saved ? link(`继续复习 · 第 ${saved.index + 1} / ${saved.ids.length} 题${savedBatch}`, route("/practice", {scope, run: "1", resume: "1"}), "primary") : null,
    libraryItems.length ? [
      pane("选择范围与出题策略", modeGroup, groupSizeRow, rangeGrid),
      details("计时与阅读设置", el("div", {class: "form-stack"}, pacingCheck, hideCheck, splitCheck, pacingInputs, pacingNotice)),
    ] : pane("题目", empty("暂无可复习的题目", "贴入第一张错题截图后即可开始。", link("导入截图", route("/imports", {scope}), "primary"))),
  );
}

function reveal(view, card, state, session, signal, next) {
  const {attempt, answer, review} = state;
  const verdict = attempt.correct ? "回答正确" : "回答错误";
  const tone = attempt.correct ? "good" : "bad";
  const history = el("div", {}, historyList(state.history));
  const reading = el("div", {}, notesSummary(review, state.type, state.subject));
  const tagStatus = el("span", {class: "save-indicator muted", role: "status", "aria-live": "polite"});
  const scheduleHint = el("div", {class: "schedule-hint", role: "status"});
  const notice = feedback();

  let tags = [...attempt.tags];
  let desiredKey = tags.join("|");
  let inflight = null;

  const prefs = session.pacing;
  const targetMs = pacingMsFor(state, prefs);
  const isOvertime = targetMs > 0 && attempt.elapsedMs > targetMs;
  const deltaSec = targetMs > 0 ? Math.round(Math.abs(attempt.elapsedMs - targetMs) / 1000) : 0;
  const pacingBadge = prefs.pacingEnabled && targetMs > 0
    ? pill(isOvertime ? `超时 +${clockLabel(deltaSec * 1000)}` : `限时内 · 余 ${clockLabel(deltaSec * 1000)}`,
      isOvertime ? "failed" : "published")
    : null;

  const updateScheduleHint = () => {
    // The submit response already includes this attempt. Overlay unsaved tags
    // by ID, even if a newer attempt exists in another tab.
    const preview = state.history.map(old => old.id === attempt.id ? {...old, tags} : old);
    const schedule = scheduleFor({...state, history: preview});
    scheduleHint.replaceChildren(pill(describeSchedule(schedule), schedule.mastery === 1 ? "review" : "published"));
  };
  updateScheduleHint();

  const flushTags = async () => {
    if (inflight) return inflight;
    const run = async () => {
      while (attempt.tags.join("|") !== desiredKey) {
        const snapshot = [...tags];
        tagStatus.textContent = "保存中…";
        try {
          const record = await api("/attempts/" + attempt.id, "PATCH", {tags: snapshot});
          Object.assign(attempt, record);
          state.history = state.history.map(old => old.id === record.id ? record : old);
          history.replaceChildren(historyList(state.history));
          tagStatus.textContent = "已自动保存";
          flash(notice);
        } catch (error) {
          tagStatus.textContent = "保存失败";
          flash(notice, errorText(error), "danger");
          return false;
        }
      }
      return true;
    };
    inflight = run().finally(() => {inflight = null;});
    return inflight;
  };

  const tagWrap = el("div", {class: "chip-group", role: "group", "aria-label": "本次自评标签（点击即时保存）"});
  const renderTagChips = () => {
    tagWrap.replaceChildren(...TAGS.map(tag => {
      const active = tags.includes(tag);
      const suggestOvertime = tag === "超时" && isOvertime && !active;
      return el("button", {
        type: "button",
        class: "chip tag-chip" + (active ? " active" : "") + (suggestOvertime ? " suggested" : ""),
        "aria-pressed": String(active),
        onclick: () => {
          tags = active ? tags.filter(old => old !== tag) : [...tags, tag];
          desiredKey = tags.join("|");
          renderTagChips();
          updateScheduleHint();
          flushTags();
        },
      }, suggestOvertime ? `${tag}（建议）` : tag);
    }));
  };
  renderTagChips();

  const revealController = new AbortController();
  signal.addEventListener("abort", () => revealController.abort(), {once: true, signal: revealController.signal});
  window.addEventListener("gmat-exam-date", updateScheduleHint, {signal: revealController.signal});
  const editor = reviewEditor(card.id, state, reading, revealController.signal);
  const leave = async home => {
    advance.disabled = exit.disabled = true;
    const [savedTags, savedNotes] = await Promise.all([flushTags(), editor.flush()]);
    if (signal.aborted) return;
    if (!savedTags || !savedNotes) {
      advance.disabled = exit.disabled = false;
      (savedNotes ? notice : editor.drawer).scrollIntoView({block: "center"});
      return;
    }
    revealController.abort();
    if (home) location.hash = route("/", {scope: session.scope});
    else next(attempt);
  };
  const nextLabel = session.size === 1 && !session.batch
    ? (session.from ? "返回错题库" : "完成复习")
    : session.index + 1 < session.size ? "下一题 →" : "完成本组复习";
  const advance = button(nextLabel, () => leave(false), "primary");
  const exit = button("返回首页", () => leave(true), "text");

  const onRevealKey = event => {
    if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
    if (event.key === "ArrowRight" || event.key.toLowerCase() === "n") {
      event.preventDefault();
      advance.click();
    }
  };
  window.addEventListener("keydown", onRevealKey, {signal: revealController.signal});

  const correction = attempt.correctOptionId !== answer.optionId
    ? el("p", {class: "muted"}, "题库现行答案已更新为 " + answer.optionId + "。")
    : null;

  const explanation = review.officialExplanation || review.agentSuggestion
    ? el("div", {class: "review-explanation"},
      review.officialExplanation ? el("h3", {}, "参考解析") : null,
      review.officialExplanation ? el("p", {class: "prose"}, rich(review.officialExplanation)) : null,
      review.agentSuggestion ? el("h3", {}, "解题建议") : null,
      review.agentSuggestion ? el("p", {class: "prose"}, rich(review.agentSuggestion)) : null)
    : null;

  const rightLabel = [
    session.label || state.subject,
    session.batch ? `第 ${session.batch.index + 1} / ${session.batch.total} 组` : "",
  ].filter(Boolean).join(" · ");
  const comparison = !attempt.correct && !correction ? el("div", {class: "answer-comparison"},
    [attempt.selectedOptionId, attempt.correctOptionId].map(id => {
      const option = card.options.find(item => item.id === id);
      if (!option) return null;
      const correct = id === attempt.correctOptionId;
      return el("div", {class: "option-row " + (correct ? "answer-correct" : "answer-wrong")},
        el("span", {class: "letter"}, id),
        el("div", {class: "option-text"},
          el("span", {class: "answer-label"}, correct ? "正确答案" : "本次选择"),
          el("span", {lang: "en"}, rich(option.text))));
    })) : null;

  view.replaceChildren(
    el("div", {class: "practice-stack reveal-stack"},
      session.size === 1 && !session.batch ? null : el("header", {class: "session-bar"},
        exit,
        el("div", {class: "session-progress"},
          el("span", {class: "mono"}, (session.index + 1) + " / " + session.size),
          el("progress", {value: session.index + 1, max: session.size, "aria-label": "本组复习进度"})),
        el("span", {class: "session-right muted"}, rightLabel)),
      el("section", {class: "verdict " + tone, tabindex: -1, id: "verdict"},
        el("div", {class: "verdict-main"},
          el("div", {class: "line-items"},
            el("h1", {}, verdict),
            el("span", {class: "mono verdict-time"}, clockLabel(attempt.elapsedMs)), pacingBadge),
          el("p", {class: comparison ? "comparison-summary" : ""}, `本次选择 ${attempt.selectedOptionId} · 标准答案 ${attempt.correctOptionId}`)),
        advance),
      el("div", {class: "reveal-grid"},
        el("div", {class: "form-stack"},
          el("div", {class: "question-paper reveal-paper"}, face(card,
            el("div", {class: "options"}, card.options.map(option => optionRow(option, null,
              option.id === attempt.correctOptionId ? "answer-correct"
                : option.id === attempt.selectedOptionId ? "answer-wrong" : ""))),
            {passageCollapsible: true, passageOpen: false})),
          originalSourceDrawer(card.id, session.scope),
          details(`复习历史 · 共 ${state.attemptCount} 次，正确 ${state.correctCount} 次`, history)),
        el("div", {class: "form-stack review-column"},
          el("section", {class: "pane"},
            el("div", {class: "line-items"},
              el("h2", {}, "解析与复盘"),
              state.type ? pill(state.type) : null,
              review.difficulty ? pill(review.difficulty) : null,
              review.source ? el("span", {class: "muted"}, review.source) : null),
            correction,
            comparison,
            explanation,
            details("标准答案依据", el("p", {class: "prose"}, (ANSWER_SOURCES[answer.kind] || answer.kind) + " · ", rich(answer.evidence))),
            aiReview(card.id, revealController.signal),
            reading,
            editor.drawer),
          el("section", {class: "pane self-rating-pane"},
            el("div", {class: "pane-title-row"},
              el("h2", {}, "本次自评"), tagStatus),
            tagWrap, scheduleHint, notice))),
    ),
  );
  window.scrollTo(0, 0);
  view.querySelector("#verdict").focus({preventScroll: true});
}

function completed(view, scope, attempts, {ended, batch, subject, label, from}) {
  const correctCount = attempts.filter(item => item.correct).length;
  const totalMs = attempts.reduce((total, item) => total + item.elapsedMs, 0);
  const avgMs = attempts.length ? Math.round(totalMs / attempts.length) : 0;
  const accuracy = attempts.length ? Math.round(correctCount * 100 / attempts.length) + "%" : "—";
  const wrongIds = [...new Set(attempts.filter(item => !item.correct).map(item => item.questionId))];

  const nextGroups = batch ? splitIntoGroups(batch.allIds || [], batch.size) : [];
  const nextIndex = batch ? batch.index + 1 : -1;
  const nextIds = batch && nextIndex >= 0 && nextIndex < nextGroups.length ? nextGroups[nextIndex] : null;
  const nextGroupBtn = nextIds?.length
    ? button(`开始下一组（第 ${nextIndex + 1} / ${nextGroups.length} 组 · ${nextIds.length} 题）→`, () => {
      const queueKey = saveCustomQueue(nextIds, {
        subject,
        label, from,
        batch: {...batch, index: nextIndex, total: nextGroups.length},
      });
      location.hash = route("/practice", {scope, subject, queue: queueKey, run: "1"});
    }, "primary")
    : null;

  const retryWrongBtn = wrongIds.length
    ? button(`重练本组错题（${wrongIds.length} 题）→`, () => {
      const queueKey = saveCustomQueue(wrongIds, {label: "本组错题重练", from, noSplit: true});
      location.hash = route("/practice", {scope, queue: queueKey, run: "1"});
    }, nextGroupBtn ? "quiet" : "primary")
    : null;

  const titleText = batch
    ? `第 ${batch.index + 1} / ${batch.total} 组${ended ? "练习已结束" : "复习完成"}`
    : (ended ? "本组练习已结束" : "本组复习完成");

  view.replaceChildren(
    heading(titleText, null, null, label ? `练习范围：${label}` : ""),
    el("dl", {class: "metrics"},
      [
        ["已提交", attempts.length],
        ["正确率", accuracy],
        ["总用时", clockLabel(totalMs)],
        ["题均用时", clockLabel(avgMs)],
      ].map(([metricLabel, value]) => el("div", {}, el("dt", {}, metricLabel), el("dd", {}, String(value))))),
    pane("本组记录", el("ul", {class: "history"}, attempts.map((item, idx) => el("li", {},
      el("span", {}, "第 " + (idx + 1) + " 题"),
      el("span", {class: item.correct ? "good-text" : "bad-text"}, item.correct ? "做对" : "做错"),
      el("span", {class: "mono"}, clockLabel(item.elapsedMs)),
      link("查看记录", route("/library/" + item.questionId, {scope}), "text")))),
      el("div", {class: "actions"},
        nextGroupBtn,
        retryWrongBtn,
        link("查看学习分析", route("/analytics", {scope}), nextGroupBtn || retryWrongBtn ? "quiet" : "primary"),
        from ? link("返回错题库", from, "quiet") : link("返回首页", route("/", {scope}), "quiet"),
        link("自选练习", route("/practice", {scope}), "text"))),
  );
  window.scrollTo(0, 0);
  view.querySelector("h1").setAttribute("tabindex", "-1");
  view.querySelector("h1").focus({preventScroll: true});
}

function examClock(ms) {
  if (ms < 3_600_000) return clockLabel(ms);
  const hours = Math.floor(ms / 3_600_000);
  return hours + ":" + clockLabel(ms % 3_600_000);
}

export async function practicePage(view, {scope, id, params, signal}) {
  const choose = async () => {
    const {items} = await api("/library?scope=" + scope);
    if (!signal.aborted) setup(view, scope, items);
  };
  if (!id && !params.has("run")) return choose();

  const summary = history.state?.summary;
  if (summary && summary.scope === scope && summary.token === params.get("session")) {
    return completed(view, scope, summary.attempts, summary);
  }
  const resuming = params.has("resume") || params.has("session");
  const prior = resuming ? savedSession(scope, params.get("session")) : null;
  const customQueue = loadCustomQueue(params.get("queue"));
  if ((resuming && !prior) || (params.has("queue") && !customQueue)) {
    location.replace(route("/", {scope}));
    return;
  }
  const requestedSubject = prior?.subject || params.get("subject") || customQueue?.subject;
  const subjectHint = SUBJECTS.includes(requestedSubject) ? requestedSubject : "";
  const sessionLabel = prior?.label || customQueue?.label || (!id && subjectHint ? subjectHint + " 专项" : "");
  const requestedIds = prior?.ids || (id ? [id] : customQueue?.ids);
  const queue = await api("/queue?" + new URLSearchParams({
    scope, subject: requestedIds?.length ? "" : subjectHint, includeRc: "1", includeSubjects: "1",
  }));
  if (signal.aborted) return;
  const rawIds = requestedIds?.length ? requestedIds : queue.ids;
  const available = new Set(queue.ids);
  if (rawIds.some(questionId => !available.has(questionId))) {
    if (prior) clearSession(scope, prior);
    view.replaceChildren(heading("练习中的题目已不在当前题库"), link("返回首页", route("/", {scope}), "primary"));
    return;
  }

  if (!rawIds.length) return choose();

  const sessionPrefs = {...getPrefs(), ...prior?.pacing};
  const from = libraryReturn(params.get("from") || prior?.from || customQueue?.from, scope);
  let ids = rawIds;
  let initialBatch = prior?.batch || customQueue?.batch || null;
  if (!prior && !initialBatch && !id && !customQueue?.noSplit && rawIds.length > 1) {
    const groupSize = normalizeGroupSize(sessionPrefs.groupSize);
    if (groupSize > 0 && rawIds.length > groupSize) {
      const built = makeBatchMeta(rawIds, groupSize, 0);
      ids = built.ids;
      initialBatch = built.batch;
    }
  }

  const rcIds = new Set(queue.rcIds);
  const budgetMs = sessionBudgetMs(ids.map(questionId => ({
    type: rcIds.has(questionId) ? "RC" : "", subject: queue.subjects?.[questionId] || subjectHint,
  })), sessionPrefs);
  const timeScope = ids.length === 1 ? "本题" : "本组";
  const progress = prior || {
    token: randomId(), ids, index: 0, label: sessionLabel, subject: subjectHint, attempts: [],
    batch: initialBatch,
  };
  progress.from = from;
  progress.pacing = {pacingEnabled: sessionPrefs.pacingEnabled, pacingSec: sessionPrefs.pacingSec};
  const save = sessionWriter(scope, progress, resuming);
  const {attempts} = progress;
  let index = progress.index;
  let cardController = null;
  let timerInterval = null;
  let ownsFullscreen = false;

  const stopCardLifecycle = () => {
    clearInterval(timerInterval);
    timerInterval = null;
    cardController?.abort();
    cardController = null;
  };
  const leaveFullscreen = () => {
    if (ownsFullscreen && document.fullscreenElement === document.documentElement) {
      document.exitFullscreen().catch(() => {});
    }
    ownsFullscreen = false;
  };
  signal.addEventListener("abort", () => {
    stopCardLifecycle();
    if (progress.current?.submitted && index === ids.length - 1) clearSession(scope, progress);
    leaveFullscreen();
  }, {once: true});
  const finishSession = ended => {
    stopCardLifecycle();
    leaveFullscreen();
    clearSession(scope, progress);
    if ((ids.length === 1 && !progress.batch) || (ended && !attempts.length)) {
      location.hash = from || route("/", {scope});
      return;
    }
    // Keep the result on this history entry only. It is no longer an active set.
    const summary = {scope, token: progress.token, attempts, ended, batch: progress.batch, subject: subjectHint,
      label: sessionLabel, from};
    history.replaceState({summary}, "");
    completed(view, scope, attempts, summary);
  };

  const load = async () => {
    stopCardLifecycle();
    cardController = new AbortController();
    const cardSignal = cardController.signal;
    view.replaceChildren(el("p", {role: "status", class: "loading"}, "正在读取题面…"));
    try {
      const card = await api("/cards/" + ids[index] + "/front");
      if (signal.aborted || cardSignal.aborted) return;

      let prefs = getPrefs();
      const hasPassage = Boolean(card.material?.text);
      const session = {scope, index, size: ids.length, label: sessionLabel, batch: progress.batch, from, pacing: progress.pacing};
      const previousMs = attempts.reduce((total, attempt) => total + attempt.elapsedMs, 0);
      const current = progress.current || {attemptId: randomId()};
      const showResult = state => {
        current.submitted = true;
        stopCardLifecycle();
        reveal(view, card, state, session, signal, record => {
          const {questionId, correct, elapsedMs} = record;
          attempts.push({questionId, correct, elapsedMs});
          progress.current = null;
          progress.index = ++index;
          if (index === ids.length) finishSession(false);
          else {
            save();
            load();
          }
        });
      };
      const grade = () => api("/cards/" + card.id + "/submit", "POST", {
        attemptId: current.attemptId, optionId: current.selected, elapsedMs: current.elapsedMs,
      });
      if (current.submitted) {
        // Replaying the exact request is idempotent. No answer key, explanation
        // or review text needs to be copied into browser storage.
        const state = await grade();
        if (!signal.aborted && !cardSignal.aborted) showResult(state);
        return;
      }

      let timerHidden = current.timerHidden ?? prefs.hideTimer;
      let manualPaused = false;
      let tabPaused = false;
      let ready = false;
      let accumulatedMs = current.elapsedMs || 0;
      let runStarted = null;
      let busy = false;
      let selected = card.options.some(option => option.id === current.selected) ? current.selected : "";
      let frozen = current.pending && selected ? accumulatedMs : undefined;
      const eliminated = new Set(current.eliminated);

      const currentElapsed = () => {
        if (frozen !== undefined) return frozen;
        const active = runStarted === null ? 0 : performance.now() - runStarted;
        return Math.min(86_400_000, Math.max(0, Math.round(accumulatedMs + active)));
      };
      const pauseClock = () => {
        if (runStarted !== null) {
          accumulatedMs += performance.now() - runStarted;
          runStarted = null;
        }
      };
      const resumeClock = () => {
        if (ready && frozen === undefined && !manualPaused && !tabPaused && runStarted === null) {
          runStarted = performance.now();
        }
      };
      const checkpoint = () => {
        if (!ready) return false;
        progress.current = Object.assign(current, {
          elapsedMs: currentElapsed(), selected, eliminated: [...eliminated],
          timerHidden, paused: manualPaused, pending: frozen !== undefined && !current.submitted,
        });
        return save();
      };

      const cardSubject = queue.subjects?.[card.id] || subjectHint;
      const cardTargetMs = sessionPrefs.pacingEnabled
        ? pacingMsFor({type: rcIds.has(card.id) ? "RC" : "", subject: cardSubject}, sessionPrefs)
        : 0;
      const showCardClock = ids.length > 1 || budgetMs > 0;

      const timerLabel = el("span", {class: "exam-stat-label"});
      const timerText = el("span", {class: "exam-stat-number mono"});
      const timer = el("div", {class: "exam-clock", role: "timer", "aria-live": "off"}, timerLabel, timerText);

      const cardTimerLabel = showCardClock ? el("span", {class: "exam-stat-label"}) : null;
      const cardTimerText = showCardClock ? el("span", {class: "exam-stat-number mono"}) : null;
      const cardTimer = showCardClock
        ? el("div", {class: "exam-card-clock", role: "timer", "aria-live": "off"}, cardTimerLabel, cardTimerText)
        : null;

      const updateTimer = () => {
        const cardElapsed = currentElapsed();
        const elapsed = previousMs + cardElapsed;
        const remaining = budgetMs - elapsed;
        let state = "";
        let label = timeScope + (budgetMs ? "剩余" : "用时");
        let text = budgetMs ? examClock(Math.ceil(Math.max(0, remaining) / 1000) * 1000) : examClock(elapsed);
        if (manualPaused || tabPaused) {
          state = "paused";
          text = "已暂停";
        } else if (timerHidden) {
          state = "hidden";
          text = "已隐藏";
        } else if (budgetMs && remaining <= 0) {
          state = "overtime";
          label = timeScope + "超时";
          text = "+" + examClock(-remaining);
        } else if (budgetMs && remaining <= budgetMs * .15) {
          state = "warning";
        }
        timer.dataset.state = state;
        if (timerLabel.textContent !== label) timerLabel.textContent = label;
        if (timerText.textContent !== text) timerText.textContent = text;

        if (cardTimer) {
          let cardState = "";
          let cLabel = cardTargetMs && ids.length > 1 ? `本题用时 · ${examClock(cardTargetMs)}` : "本题用时";
          let cText = examClock(cardElapsed);
          if (manualPaused || tabPaused) {
            cardState = "paused";
            cText = "已暂停";
          } else if (timerHidden) {
            cardState = "hidden";
            cText = "已隐藏";
          } else if (cardTargetMs && cardElapsed > cardTargetMs) {
            cardState = "overtime";
            cLabel = ids.length > 1 ? `本题超时 · ${examClock(cardTargetMs)}` : "本题超时";
          } else if (cardTargetMs && cardElapsed >= cardTargetMs * .85) {
            cardState = "warning";
          }
          cardTimer.dataset.state = cardState;
          if (cardTimerLabel.textContent !== cLabel) cardTimerLabel.textContent = cLabel;
          if (cardTimerText.textContent !== cText) cardTimerText.textContent = cText;
        }
      };

      let resetFeedbackTimer = null;
      cardSignal.addEventListener("abort", () => clearTimeout(resetFeedbackTimer), {once: true});
      const resetTimerBtn = button("重置计时", () => {
        if (!ready || frozen !== undefined || manualPaused || busy) return;
        accumulatedMs = 0;
        runStarted = tabPaused ? null : performance.now();
        checkpoint();
        updateTimer();
        resetTimerBtn.textContent = "已重置";
        clearTimeout(resetFeedbackTimer);
        resetFeedbackTimer = setTimeout(() => {
          if (!cardSignal.aborted) resetTimerBtn.textContent = "重置计时";
        }, 1200);
      }, "exam-time-toggle", {
        disabled: true,
        title: "将当前题目的计时清零重新开始（不影响本组已完成题目用时）",
        "aria-label": "重置本题计时",
      });

      const hideBtn = button(timerHidden ? "显示时间" : "隐藏时间", () => {
        timerHidden = !timerHidden;
        checkpoint();
        hideBtn.textContent = timerHidden ? "显示时间" : "隐藏时间";
        updateTimer();
      }, "exam-time-toggle");

      const notice = feedback();
      const fullscreenBtn = document.fullscreenEnabled
        ? button(document.fullscreenElement ? "退出全屏" : "全屏", async () => {
          try {
            if (document.fullscreenElement) {
              await document.exitFullscreen();
              ownsFullscreen = false;
            } else {
              await document.documentElement.requestFullscreen();
              ownsFullscreen = true;
              if (signal.aborted) leaveFullscreen();
            }
          } catch {
            flash(notice, "当前浏览器无法切换全屏。", "danger");
          }
        }, "exam-control exam-fullscreen")
        : null;
      if (fullscreenBtn) {
        document.addEventListener("fullscreenchange", () => {
          fullscreenBtn.textContent = document.fullscreenElement ? "退出全屏" : "全屏";
        }, {signal: cardSignal});
      }

      const submit = button("提交答案", null, "primary exam-submit", {type: "submit", disabled: true});
      const radios = card.options.map(option => el("input", {
        type: "radio", name: "selected-option", value: option.id, disabled: true, checked: option.id === selected,
        "aria-label": option.id + ". " + option.text,
        onchange: () => {
          selected = option.id;
          submit.disabled = false;
          checkpoint();
        },
      }));
      const optionNodes = card.options.map((option, i) => {
        const strikeBtn = button("划除", event => {
          event.preventDefault();
          event.stopPropagation();
          toggleStrike(option.id);
        }, "strike-toggle", {"aria-label": "划除选项 " + option.id, title: "Shift + " + option.id});
        const row = optionRow(option, radios[i], "", strikeBtn);
        row.addEventListener("contextmenu", event => {
          event.preventDefault();
          toggleStrike(option.id);
        });
        return {id: option.id, row, strikeBtn};
      });

      const drawStrike = entry => {
        const isEliminated = eliminated.has(entry.id);
        entry.row.classList.toggle("option-eliminated", isEliminated);
        entry.strikeBtn.textContent = isEliminated ? "恢复" : "划除";
        entry.strikeBtn.setAttribute("aria-label", (isEliminated ? "恢复选项 " : "划除选项 ") + entry.id);
      };
      optionNodes.forEach(drawStrike);
      const toggleStrike = optId => {
        if (!ready || frozen !== undefined || manualPaused) return;
        if (eliminated.has(optId)) eliminated.delete(optId);
        else eliminated.add(optId);
        drawStrike(optionNodes.find(item => item.id === optId));
        checkpoint();
      };

      const choices = el("fieldset", {class: "options"},
        el("legend", {class: "visually-hidden"}, "选择一个答案"),
        optionNodes.map(item => item.row));
      const content = el("div", {class: "exam-content", tabindex: 0, role: "region", "aria-label": "题目"});
      const pauseBtn = button("暂停作答", () => togglePause(), "exam-control");
      const resumeBtn = button("继续作答", () => togglePause(), "primary");
      const pauseOverlay = el("div", {class: "pause-veil", hidden: true},
        el("div", {class: "pause-box"}, el("strong", {}, "计时已暂停"), resumeBtn,
          button("放弃本题并结束练习", () => finishSession(true), "text")));

      const layoutSwitch = hasPassage ? button("", () => {
        prefs = savePrefs({rcLayout: prefs.rcLayout === "split" ? "stack" : "split"});
        drawQuestion();
      }, "exam-control exam-layout-switch") : null;
      const fontSizes = hasPassage ? [["sm", "A−", "缩小文章字号"], ["md", "A", "恢复文章字号"], ["lg", "A+", "放大文章字号"]]
        .map(([key, label, title]) => ({
          key,
          node: button(label, () => {
            prefs = savePrefs({rcFont: key});
            drawQuestion();
          }, "exam-font", {"aria-label": title, title}),
        })) : [];
      const readingControls = hasPassage ? el("div", {class: "exam-reading"},
        layoutSwitch, el("div", {class: "exam-fonts", role: "group", "aria-label": "文章字号"},
          fontSizes.map(item => item.node))) : null;

      const drawQuestion = () => {
        const split = hasPassage && prefs.rcLayout === "split";
        content.classList.toggle("exam-split", split);
        const question = examFace(card, choices, {subject: cardSubject, split, rcFont: prefs.rcFont});
        if (split) question.querySelector(".passage").tabIndex = 0;
        content.replaceChildren(question);
        if (layoutSwitch) layoutSwitch.textContent = split ? "上下排布" : "左右分屏";
        for (const {key, node} of fontSizes) node.setAttribute("aria-pressed", String(prefs.rcFont === key));
      };

      const togglePause = () => {
        if (!ready || frozen !== undefined) return;
        manualPaused = !manualPaused;
        if (manualPaused) pauseClock();
        else resumeClock();
        pauseBtn.hidden = manualPaused;
        pauseOverlay.hidden = !manualPaused;
        content.inert = manualPaused;
        if (readingControls) readingControls.inert = manualPaused;
        submit.disabled = manualPaused || !selected;
        resetTimerBtn.disabled = manualPaused;
        (manualPaused ? resumeBtn : pauseBtn).focus();
        checkpoint();
        updateTimer();
      };

      document.addEventListener("visibilitychange", () => {
        tabPaused = document.hidden;
        if (tabPaused) pauseClock();
        else resumeClock();
        checkpoint();
        updateTimer();
      }, {signal: cardSignal});
      cardSignal.addEventListener("abort", checkpoint, {once: true});
      window.addEventListener("pagehide", checkpoint, {signal: cardSignal});

      const help = button("帮助", () => {
        const dialog = document.querySelector("#shortcut-dialog");
        if (dialog && !dialog.open) dialog.showModal();
      }, "exam-control");
      const exitBtn = button("保存退出", () => {
        if (checkpoint() || exitBtn.textContent === "退出练习") location.hash = from || route("/", {scope});
        else {
          exitBtn.textContent = "退出练习";
          flash(notice, "无法保存本组进度。退出后仍保留已提交的记录。", "danger");
        }
      }, "exam-control", {disabled: true});

      const sectionName = SECTIONS[cardSubject] || (hasPassage ? SECTIONS.Verbal : "");
      const batchBadge = progress.batch
        ? el("span", {class: "exam-batch-badge mono", lang: "zh-Hans"},
          `第 ${progress.batch.index + 1} / ${progress.batch.total} 组`)
        : null;
      const title = el("h1", {tabindex: -1, lang: "en"}, "GMAT Practice");
      const header = el("header", {class: "exam-header"},
        el("div", {class: "exam-head"},
          title,
          el("div", {class: "exam-time-actions"}, cardTimer, resetTimerBtn, hideBtn),
          el("div", {class: "exam-status"}, timer,
            el("div", {class: "exam-position", lang: "en"},
              el("span", {class: "exam-stat-number mono"}, (index + 1) + " of " + ids.length)))),
        el("div", {class: "exam-context"},
          el("div", {class: "exam-section-wrap"},
            el("span", {class: "exam-section", lang: sectionName ? "en" : null}, sectionName || sessionLabel || "错题复习"),
            batchBadge),
          el("div", {class: "exam-context-actions"}, readingControls, fullscreenBtn)));

      const form = el("form", {class: "exam-shell", onsubmit: async event => {
        event.preventDefault();
        if (!selected || busy || !ready || manualPaused) return;
        busy = true;
        if (frozen === undefined) {
          frozen = currentElapsed();
          pauseClock();
          clearInterval(timerInterval);
          timerInterval = null;
          updateTimer();
        }
        submit.disabled = true;
        submit.textContent = "正在提交…";
        pauseBtn.disabled = exitBtn.disabled = resetTimerBtn.disabled = true;
        for (const radio of radios) radio.disabled = true;
        checkpoint();
        try {
          const state = await grade();
          if (!signal.aborted && !cardSignal.aborted) showResult(state);
        } catch (error) {
          flash(notice, errorText(error), "danger");
          submit.textContent = "重试提交";
          submit.disabled = exitBtn.disabled = false;
        } finally {
          busy = false;
        }
      }},
      header,
      el("div", {class: "exam-stage"}, content, pauseOverlay),
      el("footer", {class: "exam-footer"}, notice,
        el("div", {class: "exam-actions"},
          el("div", {class: "exam-tools"}, help, pauseBtn, exitBtn), submit)));

      drawQuestion();
      updateTimer();
      view.replaceChildren(form);
      window.scrollTo(0, 0);
      await Promise.all([...content.querySelectorAll("img")].map(image => image.decode()));
      if (signal.aborted || cardSignal.aborted) return;

      ready = true;
      tabPaused = document.hidden;
      submit.disabled = !selected;
      exitBtn.disabled = false;
      if (frozen !== undefined) {
        submit.textContent = "重试提交";
        pauseBtn.disabled = resetTimerBtn.disabled = true;
        flash(notice, "上次提交未收到结果，重试不会重复计数。");
      } else {
        resetTimerBtn.disabled = false;
        for (const radio of radios) radio.disabled = false;
        if (current.paused && !params.has("resume")) togglePause();
        else resumeClock();
      }
      if (!checkpoint()) {
        exitBtn.textContent = "退出练习";
        flash(notice, "本组无法保存进度，已提交的答题记录仍会保留。", "danger");
      }
      updateTimer();
      timerInterval = setInterval(updateTimer, 250);
      if (!form.contains(document.activeElement)) title.focus({preventScroll: true});

      window.addEventListener("keydown", event => {
        if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
        const key = event.key.toLowerCase();
        if (key === "p") {
          event.preventDefault();
          togglePause();
          return;
        }
        if (key === "t") {
          event.preventDefault();
          hideBtn.click();
          return;
        }
        if (manualPaused || busy) return;
        if (key === "enter" && selected && !event.target.closest?.("button, a, summary")) {
          event.preventDefault();
          form.requestSubmit();
          return;
        }
        if (frozen !== undefined) return;
        let targetIdx = card.options.findIndex(option => option.id.toLowerCase() === key);
        if (targetIdx === -1 && /^[1-9]$/.test(key)) targetIdx = Number(key) - 1;
        if (targetIdx >= 0 && targetIdx < card.options.length) {
          event.preventDefault();
          const optId = card.options[targetIdx].id;
          if (event.shiftKey) {
            toggleStrike(optId);
          } else {
            radios[targetIdx].click();
            radios[targetIdx].focus({preventScroll: true});
          }
        }
      }, {signal: cardSignal});
    } catch (error) {
      if (!signal.aborted && !cardSignal.aborted) {
        stopCardLifecycle();
        view.replaceChildren(heading("无法加载题面"),
          pane("重试本题", empty(errorText(error), null, button("重新加载", load))));
      }
    }
  };
  await load();
}
