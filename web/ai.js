import {api, button, dateLabel, details, el, errorText, link, mount, NOTE_LABELS, rich, route} from "./ui.js";

function modelName(model) {
  const title = model === "gemini-4-neon-medium" ? "Gemini 4 Neon · Medium" : model;
  return title ? el("small", {class: "ai-model muted", title: model}, title) : null;
}

export function aiSettings(signal) {
  const state = el("small", {class: "muted", role: "status"}, "读取设置…");
  const toggle = button(null, () => update(toggle.getAttribute("aria-checked") !== "true"), "ai-toggle", {
    role: "switch", "aria-label": "Antigravity 自动解析与补识别", "aria-checked": "false",
    "aria-describedby": "ai-scope", disabled: true,
  });
  const panel = el("section", {class: "ai-settings"},
    el("div", {},
      el("div", {class: "line-items"}, el("h3", {}, "Antigravity"), state),
      el("small", {id: "ai-scope", class: "muted"},
        "新题自动生成解析，旧题按需生成。会使用账号额度，发送题面、已核实答案和必要图表。仅补识别时发送截图。个人笔记留在本机。")),
    toggle);

  async function update(enabled) {
    toggle.disabled = true;
    try {
      const data = enabled === undefined
        ? await api("/ai", "GET", undefined, signal)
        : await api("/ai", "PUT", {enabled});
      if (signal.aborted) return;
      toggle.setAttribute("aria-checked", String(data.enabled));
      toggle.disabled = !data.available && !data.enabled;
      mount(state, data.enabled ? "已开启" : "已关闭",
        data.available ? [" · ", modelName(data.model)] : " · 未找到 Antigravity CLI",
        enabled === false ? " · 已取消排队，保留已有解析" : null);
    } catch (error) {
      if (signal.aborted) return;
      mount(state, errorText(error), button("重新读取", () => update(), "text"));
    }
  }

  update();
  return panel;
}

function analysisContent(review) {
  const field = key => el("div", {}, el("h4", {}, NOTE_LABELS[key]), el("p", {class: "prose"}, rich(review[key])));
  const group = (label, keys) => {
    const filled = keys.filter(key => review[key]);
    return filled.length ? details(label, filled.map(field)) : null;
  };
  return el("div", {class: "ai-content"},
    review.topic ? el("small", {class: "muted"}, rich(review.topic)) : null,
    review.quickMethod ? field("quickMethod") : null,
    group("解题思路与选项分析", ["logic", "conclusion", "evidenceChain", "locator", "dataLocation", "units",
      "calculation", "traps", "misreading", "cues", "transfer"]),
    group("翻译与词句", ["translation", "vocabulary", "difficultSentences"]));
}

// Only mounted after an attempt. AI results never enter the editable notes object.
export function aiReview(id, signal) {
  const path = "/cards/" + id + "/ai";
  const header = el("div", {class: "ai-header"});
  const status = el("small", {class: "ai-status muted", role: "status"}, "正在读取 AI 解析…");
  const section = el("section", {class: "ai-review", "aria-label": "AI 解析"}, header, status);
  let timer;
  let content;
  let lastReview;
  signal.addEventListener("abort", () => clearTimeout(timer), {once: true});

  function render(data) {
    const {enabled, available, review, model, updatedAt} = data;
    const pending = data.status === "queued" || data.status === "running";
    const failed = data.status === "failed";
    section.dataset.status = data.status;
    const inactive = !enabled || !available;
    const compact = inactive && !review && !pending;
    const action = failed ? "重试" : review ? "重新生成" : "生成 AI 解析";
    mount(header,
      compact ? el("small", {class: "muted"}, enabled ? "Antigravity CLI 不可用" : "AI 解析已关闭")
        : el("div", {class: "line-items"}, el("h3", {}, "AI 解析"), modelName(model)),
      inactive ? link("导入设置", route("/imports"), "text")
        : pending ? null : button(action, () => load(true), "text ai-generate", {
          title: "发送本题、已核实答案和必要图表，使用 Antigravity 账号额度",
        }));
    status.classList.toggle("bad-text", failed);
    if (compact) {
      status.textContent = "";
    } else if (pending) {
      status.textContent = (data.status === "queued" ? "已排队" : "正在生成") + "，可继续做题，稍后在复盘笔记中查看。";
      timer = setTimeout(() => load(), 2200);
    } else if (inactive) {
      status.textContent = enabled ? "未找到 Antigravity CLI。" : "已关闭 Antigravity。";
    } else if (failed) {
      status.textContent = (data.error || "生成失败。") + (review ? " 已保留上次解析。" : "");
    } else {
      status.textContent = review ? "仅供参考" + (updatedAt ? " · " + dateLabel(updatedAt) : "")
        : "发送本题、已核实答案和必要图表，使用账号额度。";
    }
    // Don't collapse open explanations while polling a regeneration.
    const current = JSON.stringify(review);
    if (current !== lastReview) {
      content?.remove();
      content = review ? analysisContent(review) : null;
      if (content) section.append(content);
      lastReview = current;
    }
  }

  async function load(generate = false) {
    clearTimeout(timer);
    if (signal.aborted) return;
    const action = header.querySelector("button");
    if (action) action.disabled = true;
    try {
      const data = generate ? await api(path, "POST", {}) : await api(path, "GET", undefined, signal);
      if (!signal.aborted) render(data);
    } catch (error) {
      if (signal.aborted) return;
      // A POST with a lost response might have queued a job. Refresh first.
      section.dataset.status = "failed";
      mount(header, el("h3", {}, "AI 解析"), button("刷新状态", () => load(), "text"));
      status.textContent = errorText(error);
    }
  }

  load();
  return section;
}
