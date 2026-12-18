// Only attempts and the user's current pacing / exam settings are inputs.
// No FSRS card is persisted or shared between questions.
import {createEmptyCard, fsrs, Rating} from "./vendor/ts-fsrs.js";

export {Rating};
export const FSRS_OPTIONS = Object.freeze({
  request_retention: 0.90,
  maximum_interval: 14,
  enable_fuzz: false,
  enable_short_term: false,
});
const scheduler = fsrs(FSRS_OPTIONS);

export const MASTERY_META = [
  {level: 0, code: "L0", label: "新题待首练", tone: "m0"},
  {level: 1, code: "L1", label: "需要巩固", tone: "m1"},
  {level: 2, code: "L2", label: "逐步掌握", tone: "m2"},
  {level: 3, code: "L3", label: "稳定掌握", tone: "m3"},
];

export function overtime(attempt, pacingMs) {
  return attempt.tags?.includes("超时") || (pacingMs > 0 && attempt.elapsedMs > pacingMs);
}

export function ratingFor(attempt, pacingMs = 120_000) {
  const tags = attempt.tags || [];
  if (!attempt.correct || ["不会", "蒙对", "记得答案"].some(tag => tags.includes(tag))) return Rating.Again;
  if (overtime(attempt, pacingMs)) return Rating.Hard;
  return tags.includes("能独立讲解") ? Rating.Easy : Rating.Good;
}

// FSRS counts UTC dates for repeat() but full 24-hour periods for recall.
// Represent local calendar days on a UTC axis so both roll over at local
// midnight, even across daylight-saving changes.
const DAY = 86_400_000;
function localDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

function examDay(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const date = new Date(iso + "T00:00:00Z");
  return Number.isFinite(+date) && date.toISOString().startsWith(iso) ? +date / DAY : null;
}

export function daysUntilDate(iso, now = new Date()) {
  const day = examDay(iso);
  return day === null ? null : day - localDay(now);
}

function reviewReason(attempt, rating) {
  if (rating === Rating.Again) {
    if (!attempt.correct || attempt.tags?.includes("不会")) return "易错巩固";
    return attempt.tags?.includes("蒙对") ? "蒙对，换思路验证" : "记得答案，再验思路";
  }
  if (rating === Rating.Hard) return "答对但超时";
  return rating === Rating.Easy ? "能独立讲解" : "限时答对";
}

function masteryLevel(card, rating, repeatedRecall) {
  if (rating === Rating.Again) return 1;
  return rating !== Rating.Hard && repeatedRecall && card.stability >= 7 ? 3 : 2;
}

export function cardSchedule(records, pacingMs = 120_000, now = new Date(), examDate = "") {
  // All API histories are newest first, including rowid DESC on ties.
  // Reverse a copy before the stable sort so ties replay in insertion order.
  const ordered = (records || []).map(attempt => ({attempt, time: Date.parse(attempt.submittedAt)}))
    .filter(row => Number.isFinite(row.time)).reverse().sort((a, b) => a.time - b.time);
  if (!ordered.length) {
    return {
      due: false, dueDate: null, daysUntilDue: null, intervalDays: 0, lastAt: null,
      mastery: 0, dueLabel: "新题待首练", reason: "尚未作答", rating: null,
      stability: 0, difficulty: 0, lapses: 0, retrievability: null,
    };
  }

  let card, rating, lastDay, firstRecallDay;
  for (const [index, {attempt, time}] of ordered.entries()) {
    lastDay = localDay(new Date(time));
    // Millisecond offsets preserve the order of repeats without inventing days.
    const reviewDate = new Date(lastDay * DAY + index);
    rating = ratingFor(attempt, pacingMs);
    // A second success on the same day alone cannot establish stable recall.
    if (rating === Rating.Again) firstRecallDay = undefined;
    else if (rating !== Rating.Hard) firstRecallDay ??= lastDay;
    card = scheduler.repeat(card ?? createEmptyCard(reviewDate), reviewDate)[rating].card;
  }

  const today = localDay(now);
  const recallDate = new Date(Math.max(lastDay, today) * DAY + ordered.length - 1);
  const retrievability = scheduler.get_retrievability(card, recallDate, false);
  // LongTermScheduler can separate Hard/Good/Easy by adding days *after*
  // applying maximum_interval. Enforce the final limit here too.
  const interval = Math.min(card.scheduled_days, FSRS_OPTIONS.maximum_interval);
  const exam = examDay(examDate);
  const intervalDays = exam !== null && exam >= today && exam > lastDay
    ? Math.min(interval, Math.max(1, exam - lastDay - 1)) : interval;
  const daysUntilDue = lastDay + intervalDays - today;
  const last = ordered.at(-1);
  const dueDate = new Date(last.time);
  dueDate.setHours(0, 0, 0, 0);
  dueDate.setDate(dueDate.getDate() + intervalDays);
  const dueLabel = daysUntilDue < 0 ? "已逾期 " + -daysUntilDue + " 天"
    : daysUntilDue === 0 ? "今日到期" : daysUntilDue === 1 ? "明天到期" : daysUntilDue + " 天后到期";
  return {
    due: daysUntilDue <= 0, dueDate, daysUntilDue, intervalDays, lastAt: last.time, dueLabel,
    rating, mastery: masteryLevel(card, rating, firstRecallDay < lastDay), reason: reviewReason(last.attempt, rating),
    limitedByExam: intervalDays < interval, stability: card.stability, difficulty: card.difficulty,
    lapses: card.lapses, retrievability,
  };
}

export function reviewPriority(a, b) {
  return a.retrievability - b.retrievability || a.daysUntilDue - b.daysUntilDue || a.lastAt - b.lastAt;
}

export function scheduleHint(schedule) {
  if (!schedule.mastery) return schedule.dueLabel;
  const timing = schedule.daysUntilDue <= 0 ? "今日复查"
    : schedule.daysUntilDue === 1 ? "明日重练" : schedule.daysUntilDue + " 天后复查";
  return timing + " · " + schedule.reason + (schedule.limitedByExam ? " · 考前调整" : "");
}

export function retentionLabel(rate) {
  return "当前留存率 " + Math.round(100 * rate) + "%";
}
