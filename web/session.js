// One bookmarked set per library. Looking at an individual card should never
// replace the set, even if that card is also in it.
function key(scope, single) {
  return "gmat_practice_v1_" + scope + (single ? "_single" : "_set");
}

function standalone(item) {
  return item.ids.length === 1 && !item.batch;
}

function read(scope, single) {
  try {
    const item = JSON.parse(localStorage.getItem(key(scope, single)));
    if (!item || !Array.isArray(item.ids) || !item.ids.length ||
        !Number.isInteger(item.index) || item.index < 0 || item.index >= item.ids.length ||
        !Array.isArray(item.attempts) || item.attempts.length !== item.index ||
        !item.token || (single ? item.ids.length !== 1 : standalone(item))) return null;
    return item;
  } catch {
    return null;
  }
}

export function savedSession(scope, token = "") {
  return [read(scope, false), read(scope, true)].find(item => item && (!token || token === item.token)) || null;
}

export function savedSingle(scope) {
  const item = read(scope, true);
  return item && standalone(item) ? item : null;
}

function singleSlot(scope, progress) {
  // Also honor a one-card tail already saved by the first grouping release.
  return standalone(progress) || (progress.ids.length === 1 && read(scope, true)?.token === progress.token);
}

export function clearSession(scope, progress) {
  const single = singleSlot(scope, progress);
  const stored = read(scope, single);
  if (stored?.token === progress.token && stored.index <= progress.index) localStorage.removeItem(key(scope, single));
}

export function sessionWriter(scope, progress, resuming) {
  const single = singleSlot(scope, progress);
  let started = resuming;
  const bindSession = () => {
    const params = new URLSearchParams({scope, run: "1", session: progress.token});
    history.replaceState(null, "", "#/practice?" + params);
  };
  // "Resume" is a one-time request to unpause. Reloads must keep a new pause.
  if (resuming) bindSession();
  return () => {
    try {
      // A different tab may have started a fresh set or finished this one.
      if (started) {
        const stored = read(scope, single);
        if (stored?.token !== progress.token || stored.index > progress.index) return false;
        if (stored.index === progress.index && stored.current?.submitted && !progress.current?.submitted) return false;
      }
      localStorage.setItem(key(scope, single), JSON.stringify(progress));
      if (!started) {
        started = true;
        // The token makes refresh unambiguous even for a shuffled queue.
        bindSession();
      }
      return true;
    } catch {
      return false;
    }
  };
}
