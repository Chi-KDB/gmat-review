import {cardSchedule} from "./schedule.js";

export const SUBJECTS = ["Quant", "Verbal", "DI"];
export const ERRORS = ["语言理解", "逻辑", "方法", "计算", "信息遗漏", "时间管理", "注意力", "其他"];
export const TAGS = ["记得答案", "蒙对", "超时", "不会", "能独立讲解"];
export const LETTERS = "ABCDEFGHIJKL".split("");
export const STATUS = {
  pending: "待处理", processing: "识别中", review: "待核实", published: "已发布", duplicate: "重复", failed: "失败",
};
export const ANSWER_SOURCES = {screenshot: "原图反馈", official: "官方来源", verified_solution: "人工验算"};

export const DEFAULT_PREFS = {
  examDate: "",
  pacingEnabled: true,
  pacingSec: {default: 120, Quant: 120, Verbal: 120, RC: 240, DI: 135},
  hideTimer: false,
  rcLayout: "split",
  rcFont: "md",
  groupSize: 5,
};

const PREFS_KEY = "gmat_sprint_prefs_v1";
const QUEUE_PREFIX = "gmat_custom_queue_";
let temporaryQueue = null;
let fieldNumber = 0;

export function getPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    return {
      ...DEFAULT_PREFS,
      ...saved,
      pacingSec: {...DEFAULT_PREFS.pacingSec, ...(saved.pacingSec || {})},
    };
  } catch {
    return structuredClone(DEFAULT_PREFS);
  }
}

export function savePrefs(patch) {
  const current = getPrefs();
  const next = {
    ...current,
    ...patch,
    pacingSec: {...current.pacingSec, ...(patch.pacingSec || {})},
  };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors in restricted browsing contexts.
  }
  return next;
}

export function pacingMsFor({subject = "", type = ""} = {}, prefs = getPrefs()) {
  const key = type.toUpperCase() === "RC" ? "RC" : subject;
  const sec = prefs.pacingSec[key] || prefs.pacingSec.default || 120;
  return Math.max(0, Number(sec) || 0) * 1000;
}

export function saveCustomQueue(ids, meta = {}) {
  const key = "q_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  try {
    sessionStorage.setItem(QUEUE_PREFIX + key, JSON.stringify({ids, ...meta}));
  } catch {
    temporaryQueue = {key, ids, ...meta};
  }
  return key;
}

export function loadCustomQueue(key) {
  if (!key) return null;
  if (temporaryQueue?.key === key) return temporaryQueue;
  try {
    const raw = sessionStorage.getItem(QUEUE_PREFIX + key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// Old servers may only supply last. An explicit empty history is authoritative.
export function scheduleFor(item, prefs = getPrefs(), now = new Date()) {
  const history = item.history ?? (item.last ? [item.last] : []);
  return cardSchedule(history, pacingMsFor(item, prefs), now, prefs.examDate);
}

export function summaryStatus(item) {
  if (!item.attemptCount) return {label: "待首练", tone: "mastery m0"};
  if (item.correctCount === 0) return {label: "待攻克", tone: "mastery m1"};
  if (item.correctCount < item.attemptCount) {
    return {label: `正确 ${Math.round(item.correctCount * 100 / item.attemptCount)}%`, tone: "mastery m2"};
  }
  return {label: "全对记录", tone: "mastery m3"};
}

export function mount(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

export function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  if (tag === "INPUT") return !["radio", "checkbox", "button", "submit", "reset"].includes(target.type);
  return tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function el(tag, attr = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attr)) {
    if (value === null || value === undefined || value === false) continue;
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (name === "checked" || name === "disabled" || name === "selected") node[name] = value;
    else if (name === "value") node.value = value;
    else node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

export function route(path = "/", params = {}) {
  const entries = Object.entries(params).filter(([, value]) => value !== "" && value !== null && value !== undefined);
  const query = new URLSearchParams(entries).toString();
  return "#" + path + (query ? "?" + query : "");
}

export function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function api(path, method = "GET", body, signal) {
  const response = await fetch("/api" + path, {
    method, signal,
    headers: body !== undefined ? {"Content-Type": "application/json"} : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (response.status === 401 && data.authRequired) {
    location.reload();
  }
  if (!response.ok) throw Object.assign(new Error(data.error || "本机服务暂不可用。"), {status: response.status, data});
  return data;
}

export function errorText(error) {
  return error instanceof TypeError ? "无法连接本机服务。请检查启动终端。" : error.message;
}

export function flash(node, message = "", tone = "") {
  node.replaceChildren(message);
  node.className = "feedback" + (tone ? " " + tone : "");
}

export function feedback() {
  return el("div", {class: "feedback", role: "status", "aria-live": "polite"});
}

export function button(label, action, tone = "quiet", attrs = {}) {
  return el("button", {type: "button", class: "button " + tone, onclick: action, ...attrs}, label);
}

export function link(label, href, tone = "quiet") {
  return el("a", {href, class: "button " + tone}, label);
}

export function pill(label, tone = "") {
  return el("span", {class: "pill" + (tone ? " " + tone : "")}, label);
}

export function statusPill(status) {
  return pill(STATUS[status] || status, status);
}

export function masteryPill(meta) {
  return pill(meta.code + " · " + meta.label, "mastery " + meta.tone);
}

export function heading(title, actions, crumbs, subtitle = "") {
  return el("header", {class: "page-head"},
    el("div", {class: "head-main"},
      crumbs,
      el("h1", {}, title),
      subtitle ? el("p", {class: "page-subtitle"}, subtitle) : null,
    ),
    actions ? el("div", {class: "head-actions"}, actions) : null,
  );
}

export function shelves(path, scope) {
  return el("nav", {class: "segments", "aria-label": "选择题库"},
    [["personal", "个人错题"], ["sample", "自拟样例"]].map(([id, name]) =>
      el("a", {href: route(path, {scope: id}), "aria-current": scope === id ? "true" : null}, name)),
  );
}

export function pane(title, ...children) {
  return el("section", {class: "pane"}, el("h2", {}, title), children);
}

export function empty(title, message, action) {
  return el("div", {class: "empty"},
    el("strong", {}, title), message ? el("p", {}, message) : null, action,
  );
}

export function field(label, control, hint) {
  const id = control.id || "field-" + (++fieldNumber);
  control.id = id;
  if (hint) control.setAttribute("aria-describedby", id + "-hint");
  return el("div", {class: "field"}, el("label", {class: "field-label", for: id}, label), control,
    hint ? el("small", {class: "field-hint", id: id + "-hint"}, hint) : null);
}

export function input(value, callback, attrs = {}) {
  return el("input", {type: "text", value, oninput: event => callback?.(event.target.value), ...attrs});
}

export function textarea(value, callback, attrs = {}) {
  return el("textarea", {rows: 3, oninput: event => callback?.(event.target.value), ...attrs}, value || "");
}

export function select(value, options, callback, attrs = {}) {
  const control = el("select", {onchange: event => callback?.(event.target.value), ...attrs},
    options.map(item => {
      const [id, label] = Array.isArray(item) ? item : [item, item];
      return el("option", {value: id}, label);
    }),
  );
  control.value = value;
  return control;
}

export function check(text, checked, callback) {
  return el("label", {class: "check"},
    el("input", {type: "checkbox", checked, onchange: event => callback(event.target.checked)}),
    el("span", {}, text),
  );
}

export function details(label, content, open = false) {
  return el("details", {class: "disclosure", open}, el("summary", {}, label), el("div", {class: "disclosure-body"}, content));
}

export function rich(text) {
  const fragment = document.createDocumentFragment();
  const tokens = /\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]|\*\*([^\n]+?)\*\*/g;
  let cursor = 0;
  for (const match of (text || "").matchAll(tokens)) {
    fragment.append(text.slice(cursor, match.index));
    if (match[3]) {
      fragment.append(el("strong", {class: "cr-bold"}, rich(match[3])));
    } else {
      const math = el("span", {class: match[2] ? "math-display" : "math-inline"});
      try {
        if (globalThis.katex?.render) {
          globalThis.katex.render(match[1] || match[2], math, {
            output: "mathml", displayMode: Boolean(match[2]), trust: false, maxExpand: 200, maxSize: 12,
          });
        } else {
          math.append(match[0]);
        }
      } catch {
        math.append(match[0]);
      }
      fragment.append(math);
    }
    cursor = match.index + match[0].length;
  }
  fragment.append((text || "").slice(cursor));
  return fragment;
}

export function clockLabel(ms) {
  const seconds = Math.max(0, Math.floor((ms || 0) / 1000));
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, "0")).join(":");
}

export function dateLabel(iso) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("zh-CN", {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false}).format(new Date(iso));
}

export function sourceImage(source, file) {
  return el("img", {
    class: "source-image", src: "/api/imports/" + source.id + "/files/" + file.sha256, alt: "原始截图 " + file.name,
    onerror: event => {
      event.target.replaceWith(el("p", {class: "feedback danger"}, "无法预览此图片。可在原导入记录中更换截图。"));
    },
  });
}

export async function renderLocalImagePreview(file, canvas, maxW = 360, maxH = 220) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxW / bitmap.width, maxH / bitmap.height);
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return {width: bitmap.width, height: bitmap.height};
  } finally {
    bitmap.close?.();
  }
}

export function originalSourceDrawer(cardId, scope) {
  const body = el("div", {class: "form-stack"});
  let loaded = false;
  const wrap = el("details", {
    class: "disclosure source-compare-drawer",
    ontoggle: async event => {
      if (!event.target.open || loaded) return;
      loaded = true;
      body.replaceChildren(el("p", {class: "muted", role: "status"}, "正在查找关联原始截图…"));
      try {
        const {items} = await api("/imports");
        const matched = items.filter(item => item.drafts.some(draft => draft.questionId === cardId));
        if (!matched.length) {
          body.replaceChildren(el("p", {class: "muted"}, "未找到与此题关联的原始截图记录。"));
          return;
        }
        const nodes = matched.map(item => el("div", {class: "compare-source-item form-stack"},
          el("div", {class: "pane-title-row"},
            el("strong", {}, item.name),
            link("打开导入记录", route("/imports/" + item.id, {scope}), "text")),
          el("div", {class: "source-stage compare-stage"}, sourceImage(item, {sha256: item.sha256, name: item.name})),
        ));
        body.replaceChildren(...nodes);
      } catch (error) {
        loaded = false;
        body.replaceChildren(el("p", {class: "feedback danger"}, errorText(error)));
      }
    },
  },
  el("summary", {}, "查看原图"),
  el("div", {class: "disclosure-body"}, body));
  return wrap;
}

function renderFigure(figure) {
  if (figure.kind === "image") {
    return el("figure", {class: "question-figure"}, el("img", {src: figure.src, alt: figure.alt || "题图"}));
  }
  return el("div", {class: "table-scroll"}, el("table", {class: "question-table"},
    figure.title ? el("caption", {lang: "en"}, rich(figure.title)) : null,
    el("thead", {}, el("tr", {}, figure.headers.map(header => el("th", {scope: "col"}, rich(header))))),
    el("tbody", {}, figure.rows.map(row => el("tr", {}, row.map(cell => el("td", {}, rich(cell)))))),
  ));
}

export function face(front, choices, {
  split = false, rcFont = "md", passageCollapsible = false, passageOpen = true,
  stemContent = null, passageContent = null, figuresFirst = false,
} = {}) {
  const passageText = front.material?.text;
  const fontClass = "rc-font-" + rcFont;
  const figures = (front.figures || []).map(renderFigure);
  const stem = el("div", {class: "stem", lang: "en"}, stemContent ?? rich(front.stem || "…"));
  const stemBlock = el("div", {class: "question-right"},
    figuresFirst ? [figures, stem] : [stem, figures],
    choices,
  );
  if (!passageText) {
    return el("section", {class: "question"}, stemBlock);
  }
  const passageNode = passageCollapsible
    ? el("details", {class: "passage passage-disclosure " + fontClass, open: passageOpen},
      el("summary", {}, "阅读材料"),
      el("div", {class: "prose", lang: "en"}, rich(passageText)))
    : el("section", {class: "passage " + fontClass, "aria-label": "阅读材料"},
      el("div", {class: "passage-head"}, el("h2", {}, "阅读材料 · PASSAGE")),
      el("div", {class: "prose", lang: "en"}, passageContent ?? rich(passageText)));
  return el("section", {class: "question" + (split ? " question-split" : "")}, passageNode, stemBlock);
}

// Both the library and duplicate review need a clean question, never a
// practice attempt. Read it only once, on the first expansion.
export function loadFrontOnOpen(preview, body, questionId) {
  let loaded = false;
  async function load() {
    loaded = true;
    body.replaceChildren(el("p", {role: "status", class: "muted"}, "正在读取题面…"));
    try {
      const front = await api("/cards/" + questionId + "/front");
      body.replaceChildren(face(front, el("div", {class: "options"},
        front.options.map(option => optionRow(option, null))), {passageCollapsible: true}));
    } catch (error) {
      loaded = false;
      body.replaceChildren(empty(errorText(error), null, button("重试", load)));
    }
  }
  preview.addEventListener("toggle", () => {
    if (preview.open && !loaded) load();
  });
}

export function optionRow(option, control, extra = "", trailing = null) {
  const content = [control, el("span", {class: "letter", "aria-hidden": "true"}, option.id),
    el("span", {class: "option-text", lang: "en"}, rich(option.text || "…")), trailing];
  return el(control ? "label" : "div", {
    class: "option-row" + (extra ? " " + extra : ""), "aria-label": option.id + ". " + option.text,
  }, content);
}

export function historyList(records) {
  return records.length ? el("ul", {class: "history"},
    records.map(record => el("li", {},
      el("time", {datetime: record.submittedAt}, dateLabel(record.submittedAt)),
      el("span", {class: record.correct ? "good-text" : "bad-text"}, record.correct ? "做对" : "做错"),
      el("span", {}, "所选 ", el("strong", {}, record.selectedOptionId), " · 正确 ", el("strong", {}, record.correctOptionId)),
      el("span", {class: "mono"}, clockLabel(record.elapsedMs)),
      record.tags.length ? el("span", {class: "history-tags"}, record.tags.map(tag => pill(tag, "tag-mini"))) : null,
    )),
  ) : el("p", {class: "muted"}, "还没有复习记录。");
}

export const NOTE_LABELS = {
  topic: "知识点", source: "题目来源", difficulty: "难度", logic: "逻辑分析", quickMethod: "考场快解",
  cues: "识别信号", transfer: "可迁移方法", conclusion: "结论", evidenceChain: "证据链",
  traps: "选项陷阱", locator: "定位句", misreading: "误读", dataLocation: "数据定位", units: "单位",
  calculation: "计算路径", originalApproach: "原始思路", translation: "翻译", vocabulary: "生词",
  difficultSentences: "长难句",
};

function typeNotes(type = "", subject = "") {
  if (type.toUpperCase() === "CR") return ["conclusion", "evidenceChain", "traps"];
  if (type.toUpperCase() === "RC") return ["locator", "misreading"];
  if (subject === "DI") return ["dataLocation", "units", "calculation"];
  return [];
}

export function notesFields(notes, type, subject, onChange = () => {}) {
  const set = (key, value) => {
    notes[key] = value;
    onChange();
  };
  const oneLine = key => field(NOTE_LABELS[key], input(notes[key] || "", value => set(key, value)));
  const long = (key, rows = 3) => field(NOTE_LABELS[key], textarea(notes[key] || "", value => set(key, value), {rows}));

  const primaryBox = el("div", {class: "chip-group", role: "group", "aria-label": "主要错因"});
  const secondaryBox = el("div", {class: "chip-group", role: "group", "aria-label": "次要错因"});

  const drawErrorPickers = () => {
    primaryBox.replaceChildren(
      ...[["", "不选"], ...ERRORS.map(reason => [reason, reason])].map(([value, label]) =>
        el("button", {
          type: "button",
          class: "chip" + (notes.primaryError === value ? " active" : ""),
          "aria-pressed": String(notes.primaryError === value),
          onclick: () => {
            notes.primaryError = value;
            if (value) notes.secondaryErrors = notes.secondaryErrors.filter(item => item !== value);
            onChange();
            drawErrorPickers();
          },
        }, label)),
    );
    secondaryBox.replaceChildren(
      ...ERRORS.map(reason => {
        const isPrimary = notes.primaryError === reason;
        const active = !isPrimary && notes.secondaryErrors.includes(reason);
        return el("button", {
          type: "button",
          class: "chip" + (active ? " active" : ""),
          disabled: isPrimary,
          "aria-pressed": String(active),
          onclick: () => {
            notes.secondaryErrors = active
              ? notes.secondaryErrors.filter(item => item !== reason)
              : [...notes.secondaryErrors, reason];
            onChange();
            drawErrorPickers();
          },
        }, reason);
      }),
    );
  };
  drawErrorPickers();

  const specialtyKeys = typeNotes(type, subject);
  const specialtyTitle = type?.toUpperCase() === "CR" ? "CR 逻辑结构与陷阱"
    : type?.toUpperCase() === "RC" ? "RC 定位与误读"
      : subject === "DI" ? "DI 图表定位与路径"
        : "核心解法与复盘";

  return el("div", {class: "form-stack notes-editor"},
    el("div", {class: "field"},
      el("span", {class: "field-label"}, "主要错因"),
      primaryBox),
    long("originalApproach", 2),
    long("quickMethod", 2),
    details("更多复盘与题目信息", el("div", {class: "form-stack"},
      el("div", {class: "field"}, el("span", {class: "field-label"}, "次要错因"), secondaryBox),
      el("div", {class: "notes-section"},
        el("h3", {class: "notes-section-title"}, specialtyTitle),
        el("div", {class: "field-grid"}, ["logic", ...specialtyKeys, "cues", "transfer"].map(key => long(key, 3)))),
      el("div", {class: "field-grid three"}, ["topic", "source", "difficulty"].map(oneLine)),
      el("div", {class: "field-grid"},
        field("首次选择", select(notes.firstChoice, [["", "待确认"], ...LETTERS], value => set("firstChoice", value))),
        field("首次用时（秒）", input(notes.firstTimeSeconds ?? "", value => set("firstTimeSeconds", value === "" ? null : Number(value)),
          {type: "number", min: 0, max: 86400, step: 1, placeholder: "待确认"})),
      ),
    )),
    details("语言笔记（翻译 / 生词 / 长难句）", el("div", {class: "field-grid"}, ["translation", "vocabulary", "difficultSentences"].map(key => long(key, 2)))),
  );
}

export function notesSummary(notes, type, subject) {
  const core = ["quickMethod", "logic", ...typeNotes(type, subject), "cues", "transfer"].filter(key => notes[key]);
  const language = ["translation", "vocabulary", "difficultSentences"].filter(key => notes[key]);
  const cards = keys => el("div", {class: "notes-cards"}, keys.map(key =>
    el("section", {class: "note-card"}, el("h3", {}, NOTE_LABELS[key]),
      el("p", {class: "prose"}, rich(notes[key])))));
  return el("div", {class: "review-notes"},
    el("dl", {class: "definition-grid"},
      [
        ["知识点", notes.topic],
        ["首次选择", notes.firstChoice],
        ["首次用时", notes.firstTimeSeconds === null ? "" : clockLabel(notes.firstTimeSeconds * 1000)],
        ["主要错因", notes.primaryError],
        ["次要错因", notes.secondaryErrors.join("、")],
        ["原始思路", notes.originalApproach],
      ].filter(([, value]) => value).map(([label, value]) => el("div", {}, el("dt", {}, label),
        el("dd", {}, rich(value)))),
    ),
    core.length ? cards(core) : null,
    language.length ? details(language.map(key => NOTE_LABELS[key]).join(" · "), cards(language)) : null,
  );
}

// Only return to this library's own list. Saved progress may outlive the tab.
export function libraryReturn(value, scope) {
  if (typeof value !== "string" || !value.startsWith("#/library?")) return "";
  const query = new URLSearchParams(value.slice("#/library?".length));
  if (query.get("scope") !== scope) return "";
  return route("/library", {scope, q: query.get("q"), subject: query.get("subject"),
    type: query.get("type"), subtype: query.get("subtype"), mechanism: query.get("mechanism"),
    error: query.get("error"),
    state: query.get("state"), sort: query.get("sort"), focus: query.get("focus")});
}
