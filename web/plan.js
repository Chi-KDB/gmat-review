import {DEFAULT_PREFS, getPrefs, pacingMsFor, scheduleFor} from "./ui.js";
import {reviewPriority} from "./schedule.js";

const DAILY_SIZE = 10;
export const GROUP_SIZES = [5, 10, 15, 0];

export function normalizeGroupSize(value, fallback = DEFAULT_PREFS.groupSize) {
  if (value === 0 || value === "0") return 0;
  const num = Number(value);
  if (Number.isInteger(num) && num > 0) return Math.min(100, num);
  return fallback;
}

export function splitIntoGroups(items, groupSize = DEFAULT_PREFS.groupSize) {
  const list = Array.isArray(items) ? [...items] : [];
  if (!list.length) return [];
  const size = normalizeGroupSize(groupSize);
  if (size <= 0 || list.length <= size) return [list];
  const groups = [];
  for (let i = 0; i < list.length; i += size) groups.push(list.slice(i, i + size));
  return groups;
}

export function makeBatchMeta(allIds, groupSize = DEFAULT_PREFS.groupSize, batchIndex = 0) {
  const cleanIds = Array.isArray(allIds) ? [...allIds] : [];
  const size = normalizeGroupSize(groupSize);
  const groups = splitIntoGroups(cleanIds, size);
  if (!groups.length) return {ids: [], batch: null, groups: []};
  const index = Math.max(0, Math.min(groups.length - 1, Number(batchIndex) || 0));
  const ids = groups[index];
  const batch = groups.length > 1
    ? {index, total: groups.length, size: size || ids.length, allIds: cleanIds}
    : null;
  return {ids, batch, groups};
}

// /home supplies newest-first candidates. Keep that order among unseen cards.
export function reviewPlan(candidates, prefs = getPrefs(), now = new Date()) {
  const due = [], unseen = [], later = [];
  for (const item of candidates) {
    const schedule = scheduleFor(item, prefs, now);
    if (!schedule.mastery) unseen.push(item);
    else (schedule.due ? due : later).push({item, schedule});
  }
  const byPriority = (a, b) => reviewPriority(a.schedule, b.schedule);
  const ordered = [
    ...due.sort(byPriority).map(entry => entry.item),
    ...unseen,
    ...later.sort(byPriority).map(entry => entry.item),
  ];
  // Custom drills can be shorter or longer without changing the daily routine.
  const limit = DAILY_SIZE;
  const group = ordered.slice(0, limit);
  return {
    ids: group.map(item => item.id),
    allIds: ordered.map(item => item.id),
    groupSize: limit,
    due: Math.min(group.length, due.length),
    unseen: Math.min(unseen.length, Math.max(0, group.length - due.length)),
    minutes: Math.ceil(group.reduce((sum, item) => sum + pacingMsFor(item, prefs), 0) / 60_000),
  };
}
