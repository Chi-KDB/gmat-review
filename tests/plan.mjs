import assert from "node:assert/strict";
import {makeBatchMeta, reviewPlan, splitIntoGroups} from "../web/plan.js";
import {DEFAULT_PREFS, scheduleFor} from "../web/ui.js";
import {cardSchedule, daysUntilDate, FSRS_OPTIONS, MASTERY_META, Rating, ratingFor,
  reviewPriority, scheduleHint} from "../web/schedule.js";

const date = (day, hour = 9, minute = 0) => new Date(2026, 11, day, hour, minute);
const now = date(13);
const attempt = (day, correct = true, tags = [], elapsedMs = 5000, at = date(day, 23)) =>
  ({submittedAt: at.toISOString(), correct, tags, elapsedMs});
const card = (id, ...history) => ({
  id, subject: "Quant", type: "Problem Solving", history, last: history[0] || null,
});
const replay = (history, when = now, exam = "") => cardSchedule(history, 120_000, when, exam);

assert.deepEqual(FSRS_OPTIONS, {
  request_retention: 0.9, maximum_interval: 14, enable_fuzz: false, enable_short_term: false,
});
assert.equal(DEFAULT_PREFS.groupSize, 5);
assert.equal(ratingFor(attempt(1, false, ["能独立讲解"])), Rating.Again);
for (const bad of ["不会", "蒙对", "记得答案"]) {
  assert.equal(ratingFor(attempt(1, true, [bad, "超时", "能独立讲解"])), Rating.Again);
}
assert.equal(ratingFor(attempt(1, true, ["超时", "能独立讲解"])), Rating.Hard);
assert.equal(ratingFor(attempt(1, true, ["能独立讲解"], 120001)), Rating.Hard);
assert.equal(ratingFor(attempt(1, true, [], 120000)), Rating.Good);
assert.equal(ratingFor(attempt(1, true, ["能独立讲解"], 120000)), Rating.Easy);
const rc = {...card("rc", attempt(12, true, [], 240000)), subject: "Verbal", type: "RC"};
assert.equal(scheduleFor(rc, DEFAULT_PREFS, now).rating, Rating.Good);
assert.equal(scheduleFor({...rc, type: "CR"}, DEFAULT_PREFS, now).rating, Rating.Hard);

const fresh = replay([]);
assert.equal(fresh.mastery, 0);
assert.equal(MASTERY_META[0].label, "新题待首练");
assert.equal(fresh.due, false);
assert.equal(fresh.retrievability, null);
assert.deepEqual(scheduleFor({...card("new"), last: attempt(2)}, DEFAULT_PREFS, now), fresh);
assert.deepEqual(scheduleFor({last: attempt(2)}, DEFAULT_PREFS, now), replay([attempt(2)]));

const wins = [attempt(1), attempt(4), attempt(18)];
const one = replay(wins.slice(0, 1));
const two = replay(wins.slice(0, 2));
const three = replay(wins, date(19));
assert.ok(one.intervalDays < two.intervalDays && two.intervalDays <= three.intervalDays);
assert.equal(three.intervalDays, 14);
assert.ok(three.stability > two.stability && two.stability > one.stability);
assert.equal(two.mastery, 3);
const miss = replay([attempt(18, false), wins[1], wins[0]], date(21));
const relapse = replay([...wins.slice(0, 2), attempt(18, false), attempt(20, false)], date(21));
assert.ok(relapse.difficulty > miss.difficulty && miss.difficulty > two.difficulty);
assert.ok(relapse.intervalDays < miss.intervalDays && miss.intervalDays < two.intervalDays);
assert.equal(relapse.lapses, 2);
assert.equal(relapse.mastery, 1);
assert.deepEqual(replay([wins[1], wins[0]]), two);
assert.deepEqual(replay([wins[2], wins[0], wins[1]], date(19)), three);

// A PATCH can affect any attempt. No cached card may survive a tag edit.
const edited = [attempt(4), attempt(1)];
edited[1].tags.push("不会");
assert.notEqual(replay(edited).stability, two.stability);
edited[1].tags.pop();
assert.deepEqual(replay(edited), two);
const current = attempt(13, true, [], 5000, now);
const good = replay([current]);
current.tags.push("能独立讲解");
assert.ok(replay([current]).intervalDays > good.intervalDays);
current.tags.push("蒙对");
assert.match(scheduleHint(replay([current])), /^明日重练 · 蒙对/);
current.tags.length = 0;
assert.deepEqual(replay([current]), good);

// Ties come from SQL in reverse insertion order. A one-ms gap must give
// the same FSRS state as a tie, with no additional elapsed day.
const tied = [attempt(13, false), attempt(13)];
const near = [tied[0], {...tied[1], submittedAt: new Date(+date(13, 23) - 1).toISOString()}];
const saved = structuredClone(tied);
const same = replay(tied);
assert.equal(same.rating, Rating.Again);
assert.equal(same.retrievability, 1);
assert.equal(replay([attempt(13), attempt(13, true, ["能独立讲解"])]).mastery, 2);
assert.deepEqual(same, replay(near));
assert.deepEqual(tied, saved);
const repeats = Array.from({length: 45}, (_, i) => attempt(13, i % 3 !== 0));
for (const result of [same, replay(repeats), replay(repeats, date(14)), three, relapse]) {
  for (const key of ["stability", "difficulty", "lapses", "retrievability", "intervalDays"]) {
    assert.ok(Number.isFinite(result[key]) && result[key] >= 0, key);
  }
  assert.ok(result.retrievability <= 1 && result.intervalDays >= 1 && result.intervalDays <= 14);
}
const midnight = [attempt(12, false, [], 5000, date(12, 23, 59))];
assert.equal(replay(midnight, date(12, 23, 59)).due, false);
const after = replay(midnight, date(13, 0, 1));
assert.equal(after.due, true);
assert.deepEqual(after.dueDate, date(13, 0));
assert.ok(after.retrievability < 1);
assert.deepEqual(after, replay(midnight, date(13, 23, 59)));
assert.deepEqual(replay([{submittedAt: "invalid"}]), fresh);
assert.equal(daysUntilDate("2026-02-30", now), null);
assert.equal(daysUntilDate("2026-12-15", now), 2);
const sprint = replay([current], now, "2026-12-16");
assert.equal(sprint.intervalDays, 2);
assert.equal(sprint.limitedByExam, true);
assert.equal(sprint.stability, good.stability);
assert.match(scheduleHint(sprint), /考前调整/);
assert.equal(replay([current], now, "2026-12-14").intervalDays, 1);
assert.deepEqual(replay([current], now, "2026-12-12"), good);
assert.deepEqual(replay([current], date(17), "2026-12-15"), replay([current], date(17)));

const candidates = [
  card("easy", attempt(10, true, ["能独立讲解"])), card("recent", attempt(12)),
  card("new1"), card("new2"), card("due", attempt(9)),
  card("guess", attempt(12, true, ["蒙对"])), card("wrong", attempt(11, false)),
];
// The more recent guess is less retrievable than the overdue Good. The
// future Good is less retrievable than the older Easy.
const plan = reviewPlan(candidates, DEFAULT_PREFS, now);
assert.deepEqual(plan.ids, ["wrong", "guess", "due", "new1", "new2", "recent", "easy"]);
assert.equal(plan.groupSize, 10);
assert.equal(plan.due, 3);
assert.equal(plan.unseen, 2);
assert.equal(plan.minutes, 14);
assert.ok(reviewPriority({...after, daysUntilDue: -1}, after) < 0);
assert.ok(reviewPriority({...after, lastAt: after.lastAt - 1}, after) < 0);
const more = Array.from({length: 20}, (_, index) => card(index));
for (const groupSize of [5, 10, 15, 0]) {
  const ten = reviewPlan([...more, ...candidates], {...DEFAULT_PREFS, groupSize}, now);
  assert.deepEqual(ten.ids, ["wrong", "guess", "due", 0, 1, 2, 3, 4, 5, 6]);
  assert.equal(ten.unseen, 7);
  assert.equal(ten.allIds.length, 27);
  assert.deepEqual(splitIntoGroups(ten.allIds, ten.groupSize).map(g => g.length), [10, 10, 7]);
}
assert.equal(reviewPlan([], DEFAULT_PREFS, now).ids.length, 0);

// 35 Quant cards split cleanly into 7 groups of 5; 12 into [5, 5, 2]; 0 keeps all together.
const quant35 = Array.from({length: 35}, (_, i) => "q_" + (i + 1));
const groups35 = splitIntoGroups(quant35, 5);
assert.equal(groups35.length, 7);
assert.ok(groups35.every(group => group.length === 5));
assert.deepEqual(splitIntoGroups(quant35.slice(0, 12), 5).map(g => g.length), [5, 5, 2]);
assert.equal(splitIntoGroups(quant35, 0).length, 1);
assert.equal(splitIntoGroups(quant35, 0)[0].length, 35);

const third = makeBatchMeta(quant35, 5, 2);
assert.deepEqual(third.ids, ["q_11", "q_12", "q_13", "q_14", "q_15"]);
assert.equal(third.batch.index, 2);
assert.equal(third.batch.total, 7);
assert.equal(third.batch.size, 5);
assert.equal(third.batch.allIds.length, 35);
assert.equal(makeBatchMeta(quant35.slice(0, 5), 5, 0).batch, null);

console.log("PASS FSRS replay, ratings, edits, day boundaries, exam cap, retention order, daily 10 + custom groups");
