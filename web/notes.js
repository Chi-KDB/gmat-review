import {api, button, details, el, errorText, feedback, flash, NOTE_LABELS, notesFields, notesSummary} from "./ui.js";

const labels = {...NOTE_LABELS, firstTimeSeconds: "首次用时（秒）", firstChoice: "首次选择",
  primaryError: "主要错因", secondaryErrors: "次要错因"};

let editor;
let navigation = 0;

// A hash change has already happened when the router runs. Only the latest
// destination should mount, and an unsaved editor must stay visible.
export async function guardReviewNavigation() {
  const request = ++navigation;
  const active = editor;
  if (!active) return true;
  const saved = await active.flush();
  if (request !== navigation) return false;
  if (saved || active !== editor) return true;
  history.replaceState(null, "", active.url);
  active.notice.scrollIntoView({block: "center"});
  return false;
}

function same(a, b) {
  return typeof a === "string" ? a.trim() === b : JSON.stringify(a) === JSON.stringify(b);
}

export function reviewEditor(cardId, state, reading, signal) {
  const path = "/cards/" + cardId + "/notes";
  const draft = structuredClone(state.review);
  const notice = feedback();
  const fields = el("fieldset");
  const drawer = details("编辑错因与笔记", el("div", {class: "form-stack"}, fields, notice));
  let inflight, debounce;

  // Send only the fields actually edited. Keep checking after each request so
  // that typing during a save (including undoing a change) is never dropped.
  const edits = () => Object.keys(labels).filter(key => !same(draft[key], state.review[key]));
  const pending = () => inflight || edits().length || fields.querySelector(":invalid");
  const changed = () => {
    clearTimeout(debounce);
    if (!pending()) return flash(notice);
    flash(notice, "即将自动保存…");
    debounce = setTimeout(flush, 650);
  };
  const draw = () => fields.replaceChildren(notesFields(draft, state.type, state.subject, changed));
  draw();

  function valid() {
    const invalid = fields.querySelector(":invalid");
    const long = edits().find(key => typeof draft[key] === "string" && [...draft[key].trim()].length > 20000);
    if (!invalid && !long) return true;
    drawer.open = true;
    if (invalid) invalid.closest("details").open = true;
    flash(notice, invalid ? "首次用时请填 0 至 86400 之间的整数，或留空。" : labels[long] + "最多可填 20000 字。", "danger");
    return false;
  }

  function update(updated) {
    state.reviewVersion = updated.reviewVersion;
    Object.assign(state.review, updated.review);
    reading.replaceChildren(notesSummary(state.review, state.type, state.subject));
  }

  function reconcile(latest) {
    const mine = edits();
    const theirs = latest.review;
    const clashes = mine.filter(key => !same(theirs[key], state.review[key]) && !same(draft[key], theirs[key]));
    // Neither conflict choice may repeat the main error in the secondary list.
    const merged = {...theirs, ...Object.fromEntries(mine.map(key => [key, draft[key]]))};
    const remoteChoice = key => clashes.includes(key) ? theirs[key] : merged[key];
    if (merged.secondaryErrors.includes(merged.primaryError) ||
        remoteChoice("secondaryErrors").includes(remoteChoice("primaryError"))) {
      for (const key of ["primaryError", "secondaryErrors"]) if (!clashes.includes(key)) clashes.push(key);
    }
    const resolve = preferMine => {
      for (const key of clashes) merged[key] = preferMine ? draft[key] : theirs[key];
      update(latest);
      Object.assign(draft, merged);
      fields.disabled = false;
      draw();
      flash(notice, "已同步其他页面的修改。", "success");
    };
    if (!clashes.length) {
      resolve(true);
      return true;
    }
    const show = value => (Array.isArray(value) ? value.join("、") : String(value ?? "")) || "（空）";
    fields.disabled = true;
    drawer.open = true;
    flash(notice, "两个页面修改了同一项。请选择要保留的内容，其他修改会自动合并。", "danger");
    for (const key of clashes) notice.append(el("div", {class: "prose"},
      el("strong", {}, labels[key]), el("p", {}, "本页 · " + show(draft[key])), el("p", {}, "其他页 · " + show(theirs[key]))));
    notice.append(el("div", {class: "actions"},
      button("保留本页修改", () => { resolve(true); flush(); }),
      button("采用其他页修改", () => { resolve(false); flush(); })));
    return false;
  }

  async function save() {
    let rebased = false;
    while (valid()) {
      const keys = edits();
      if (!keys.length) return true;
      const review = Object.fromEntries(keys.map(key => [key, draft[key]]));
      flash(notice, "保存中…");
      try {
        update(await api(path, "PUT", {version: state.reviewVersion, review}));
        // Take the server's normalized values only for fields left untouched during this save.
        for (const key of keys) if (draft[key] === review[key]) draft[key] = state.review[key];
        flash(notice, "个人复盘已保存。", "success");
        rebased = false;
      } catch (error) {
        if (error.status !== 409 || rebased) throw error;
        const latest = await api(path);
        if (!valid() || !reconcile(latest)) return false;
        rebased = true;
      }
    }
    return false;
  }

  function flush() {
    clearTimeout(debounce);
    if (fields.disabled) {
      drawer.open = true;
      return false;
    }
    if (inflight) return inflight;
    if (!pending()) return true;
    inflight = save().catch(error => {
      drawer.open = true;
      flash(notice, errorText(error), "danger");
      notice.append(button("重试保存", flush, "quiet"));
      return false;
    }).finally(() => { inflight = null; });
    return inflight;
  }

  drawer.addEventListener("toggle", () => { if (!drawer.open) flush(); });
  editor = {flush, notice, url: location.href};
  signal.addEventListener("abort", () => {
    if (editor?.flush === flush) editor = null;
    flush();
  }, {once: true});
  document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); }, {signal});
  window.addEventListener("beforeunload", event => {
    if (pending()) {
      flush();
      event.preventDefault();
      event.returnValue = true;
    }
  }, {signal});
  return {drawer, flush};
}
