import {api, button, clockLabel, el, empty, ERRORS, getPrefs, heading, link,
  masteryPill, pacingMsFor, scheduleFor, pane, pill, rich, route, saveCustomQueue, shelves,
  SUBJECTS} from "./ui.js";
import {MASTERY_META, overtime, retentionLabel, reviewPriority} from "./schedule.js";
import {makeBatchMeta, normalizeGroupSize} from "./plan.js";

export async function analyticsPage(view, {scope, signal}) {
  const prefs = getPrefs();
  const {items} = await api("/library?activity=1&scope=" + scope);
  if (signal.aborted) return;

  if (!items.length) {
    view.replaceChildren(
      heading("学习分析与间隔复习", shelves("/analytics", scope), null,
        "做题后可查看限时表现、错因和复习安排。"),
      pane("暂无数据", empty(
        scope === "sample" ? "样例库还没有已发布的题目" : "个人错题库还是空的",
        "发布卡片并完成重做后，这里会自动生成限时表现、高频错因与今日间隔复习队列。",
        link("导入截图", route("/imports", {scope}), "primary"),
      )),
    );
    return;
  }

  const now = new Date();
  const enriched = items.map(item => {
    const pacingMs = pacingMsFor(item, prefs);
    const sched = scheduleFor(item, prefs, now);
    return {item, pacingMs, sched};
  });

  // Aggregate real attempt metrics
  let totalAttempts = 0;
  let totalCorrect = 0;
  let timedCorrect = 0;
  let overtimeCorrect = 0;
  let totalElapsed = 0;

  const bySubject = Object.fromEntries(SUBJECTS.map(subject => [subject, {
    cards: 0, attempts: 0, correct: 0, timedCorrect: 0, elapsedSum: 0, due: 0,
  }]));

  const masteryCounts = [0, 0, 0, 0];
  const errorMap = new Map(ERRORS.map(err => [err, {primary: 0, secondary: 0, ids: new Set()}]));

  for (const entry of enriched) {
    const {item, pacingMs, sched} = entry;
    const bucket = bySubject[item.subject];
    if (bucket) {
      bucket.cards += 1;
      if (item.attemptCount && sched.due) bucket.due += 1;
    }
    masteryCounts[sched.mastery] += 1;

    if (item.primaryError || item.secondaryErrors.length) {
      if (item.primaryError && errorMap.has(item.primaryError)) {
        const rec = errorMap.get(item.primaryError);
        rec.primary += 1;
        rec.ids.add(item.id);
      }
      for (const sec of (item.secondaryErrors || [])) {
        if (errorMap.has(sec)) {
          const rec = errorMap.get(sec);
          rec.secondary += 1;
          rec.ids.add(item.id);
        }
      }
    }

    for (const attempt of (item.history || [])) {
      totalAttempts += 1;
      totalElapsed += attempt.elapsedMs || 0;
      const overTarget = overtime(attempt, pacingMs);
      if (attempt.correct) {
        totalCorrect += 1;
        if (overTarget) overtimeCorrect += 1;
        else timedCorrect += 1;
      }
      if (bucket) {
        bucket.attempts += 1;
        bucket.elapsedSum += attempt.elapsedMs || 0;
        if (attempt.correct) {
          bucket.correct += 1;
          if (!overTarget) bucket.timedCorrect += 1;
        }
      }
    }
  }

  const reviewed = enriched.filter(entry => entry.sched.mastery > 0);
  const dueEntries = reviewed.filter(entry => entry.sched.due)
    .sort((a, b) => reviewPriority(a.sched, b.sched));
  const upcomingEntries = reviewed.filter(entry => !entry.sched.due)
    .sort((a, b) => a.sched.daysUntilDue - b.sched.daysUntilDue);
  const meanRecall = reviewed.length
    ? Math.round(100 * reviewed.reduce((sum, entry) => sum + entry.sched.retrievability, 0) / reviewed.length)
    : null;

  const timedAccuracy = totalAttempts ? Math.round(timedCorrect * 100 / totalAttempts) + "%" : "—";
  const overtimeShare = totalCorrect ? Math.round(overtimeCorrect * 100 / totalCorrect) + "%" : "—";
  const avgTime = totalAttempts ? clockLabel(Math.round(totalElapsed / totalAttempts)) : "—";

  const launchQueue = (ids, label, subject = "") => {
    if (!ids.length) return;
    const groupSize = normalizeGroupSize(getPrefs().groupSize);
    const built = makeBatchMeta(ids, groupSize, 0);
    const queueKey = saveCustomQueue(built.ids, {label, subject, batch: built.batch, noSplit: groupSize === 0});
    location.hash = route("/practice", {scope, subject, queue: queueKey, run: "1"});
  };

  // Top metrics
  const metrics = el("dl", {class: "metrics"}, [
    ["今日到期", `${dueEntries.length} / ${items.length}`],
    ["限时正确率", timedAccuracy],
    ["做对但超时占比", overtimeShare],
    ["平均作答用时", avgTime],
  ].map(([label, value]) => el("div", {}, el("dt", {}, label), el("dd", {}, String(value)))));

  // Due queue banner
  const dueBanner = el("section", {class: "pane due-banner"},
    el("div", {class: "pane-title-row"},
      el("div", {},
        el("h2", {}, dueEntries.length ? `今天有 ${dueEntries.length} 题到期` : "今天没有到期题"),
        el("details", {}, el("summary", {}, "复习间隔怎么算？"),
          el("p", {class: "muted"}, "FSRS 根据每次作答、用时和自评估算现在还能记住的概率。平均留存率只计已练过的题。到期题中先练留存率低的。目标为 90%，最长间隔 14 天，临近考试会提前复查。"))),
      dueEntries.length
        ? button("复习到期题", () => launchQueue(
          dueEntries.map(e => e.item.id),
          "今日间隔复习",
        ), "primary")
        : link("回到今日复习", route("/", {scope}), "quiet")),
    dueEntries.length ? el("ul", {class: "due-list"}, dueEntries.slice(0, 8).map(entry =>
      el("li", {},
        el("div", {class: "due-main"},
          el("div", {class: "line-items"},
            pill(entry.item.subject, entry.item.subject.toLowerCase()),
            masteryPill(MASTERY_META[entry.sched.mastery]),
            pill(entry.sched.dueLabel, entry.sched.daysUntilDue < 0 ? "failed" : "review")),
          el("p", {class: "row-text", lang: "en"}, rich(entry.item.stem)),
          el("small", {class: "muted"}, retentionLabel(entry.sched.retrievability) + " · " + entry.sched.reason)),
        link("立即重做", route("/practice/" + entry.item.id, {scope, subject: entry.item.subject}), "quiet"))))
      : upcomingEntries.length
        ? el("p", {class: "muted"}, `下一道题${upcomingEntries[0].sched.dueLabel}。`)
        : null,
  );

  // Subject breakdown
  const subjectBars = el("div", {class: "bar-list"}, SUBJECTS.map(subject => {
    const stat = bySubject[subject];
    const acc = stat.attempts ? Math.round(stat.correct * 100 / stat.attempts) : 0;
    const timedAcc = stat.attempts ? Math.round(stat.timedCorrect * 100 / stat.attempts) : 0;
    const avg = stat.attempts ? clockLabel(Math.round(stat.elapsedSum / stat.attempts)) : "—";
    return el("div", {class: "bar-row"},
      el("div", {class: "bar-head"},
        el("div", {class: "line-items"},
          pill(subject, subject.toLowerCase()),
          el("strong", {}, `${stat.cards} 题`),
          stat.due ? el("span", {class: "muted"}, `到期 ${stat.due}`) : null),
        el("div", {class: "line-items"},
          el("span", {class: "mono"}, stat.attempts ? `正确 ${acc}% · 限时 ${timedAcc}% · 均时 ${avg}` : "尚无作答"),
          stat.cards ? link("开练", route("/practice", {scope, subject, run: "1"}), "text") : null)),
      el("progress", {class: "stat-progress", value: stat.attempts ? acc : 0, max: 100, "aria-label": `${subject} 正确率`}),
    );
  }));

  // Error ranking
  const errorRows = [...errorMap.entries()]
    .map(([name, info]) => ({name, total: info.ids.size, primary: info.primary, secondary: info.secondary, ids: [...info.ids]}))
    .filter(row => row.total > 0)
    .sort((a, b) => b.primary - a.primary || b.total - a.total);
  const maxErr = errorRows[0]?.total || 1;

  const errorPanel = errorRows.length
    ? el("div", {class: "bar-list"}, [
      ...errorRows.map(row => el("div", {class: "bar-row"},
        el("div", {class: "bar-head"},
          el("div", {class: "line-items"},
            el("strong", {}, row.name),
            el("span", {class: "muted"}, `主因 ${row.primary} · 次因 ${row.secondary}`)),
          el("div", {class: "actions"},
            button(`专项练这 ${row.total} 题`, () => launchQueue(row.ids, `错因专项 · ${row.name}`), "text"),
            link("题库筛选", route("/library", {scope, error: row.name}), "text"))),
        el("progress", {class: "stat-progress error-progress", value: row.total, max: maxErr, "aria-label": `${row.name} 出现次数`}),
      )),
    ])
    : empty("还没有错因记录", "复盘时可选填错因。");
  // Mastery distribution
  const masteryPanel = el("div", {class: "mastery-grid"}, [
    ...MASTERY_META.map(meta => {
      const count = masteryCounts[meta.level];
      const pct = Math.round(count * 100 / items.length);
      return el("div", {class: "mastery-card"},
        masteryPill(meta),
        el("strong", {class: "mastery-num mono"}, String(count)),
        el("small", {class: "muted"}, `占 ${pct}%`),
        el("progress", {class: "stat-progress", value: pct, max: 100}),
      );
    }),
  ]);

  view.replaceChildren(
    heading("学习分析", shelves("/analytics", scope), null, `${items.length} 道题 · ${totalAttempts} 次作答`),
    metrics,
    dueBanner,
    el("div", {class: "dashboard-panes"},
      pane("各科目表现", subjectBars),
      pane("高频错因", errorPanel)),
    pane("掌握程度分布",
      meanRecall === null ? null : el("p", {class: "muted"}, `已练 ${reviewed.length} 题 · 平均留存率 ${meanRecall}%`),
      masteryPanel),
  );
}
