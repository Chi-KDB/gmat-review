import {api, button, el, errorText, feedback, flash, link, pill, mount, saveCustomQueue, renderLocalImagePreview, route,
  statusPill} from "./ui.js";

const ACCEPTED_MIMES = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
]);
const MAX_BYTES = 24 * 1024 * 1024;

function stampName(ext = ".png", index = 0) {
  const now = new Date();
  const pad = value => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const suffix = index ? `-${index + 1}` : "";
  return `screenshot-${date}-${time}${suffix}${ext}`;
}

export function normalizeImageFile(file, index = 0) {
  if (!file) return null;
  let ext = ACCEPTED_MIMES.get(file.type);
  if (!ext && file.name) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".png")) ext = ".png";
    else if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) ext = ".jpg";
    else if (lower.endsWith(".webp")) ext = ".webp";
  }
  if (!ext) return {error: `${file.name || "剪贴板图片"} 不是 PNG、JPEG 或 WebP 格式。`};
  if (file.size > MAX_BYTES) return {error: `${file.name || "图片"} 超过 24 MiB 限制。`};
  const safeName = file.name && file.name !== "image.png" && file.name !== "blob"
    ? file.name.replace(/[/\\]/g, "_")
    : stampName(ext, index);
  return {file, name: safeName, size: file.size, ext};
}

export function extractClipboardImages(event) {
  const files = [];
  const items = event.clipboardData?.items;
  if (items) {
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length && event.clipboardData?.files?.length) {
    for (const file of event.clipboardData.files) {
      if (file.type.startsWith("image/")) files.push(file);
    }
  }
  return files;
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result).split(",", 2)[1]), {once: true});
    reader.addEventListener("error", () => reject(new Error("无法读取选中的图片。")), {once: true});
    reader.readAsDataURL(file);
  });
}

function sizeLabel(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

export function deferred(draft) {
  return draft.status === "review" && ["multi", "blanks"].includes(draft.format);
}

export function needsReview(draft) {
  return draft.status === "review" && !deferred(draft);
}

export function createPasteImportPanel({onImport, signal, compact = false, inline = false}) {
  const pending = [];
  // Finish a batch even if the learner navigates from home to the library mid-OCR.
  window.addEventListener("gmat-imported", event => {
    Promise.resolve().then(() => onImport(event.detail)).catch(() => {
      if (!signal.aborted) flash(notice, "截图已接收。刷新页面可重新读取题库。");
    });
  }, {signal});
  const results = el("div", {class: "upload-results", role: "status", "aria-live": "polite"});
  const completed = el("div", {class: "upload-results"});
  const summary = el("summary");
  const archive = el("details", {class: "disclosure", hidden: true}, summary,
    el("div", {class: "disclosure-body"}, completed));
  const published = new Set();
  const batch = el("div", {class: "import-batch"}, archive);
  let duplicateCount = 0;
  const notice = feedback();
  let uploading = false;
  const fileInput = el("input", {
    type: "file", accept: "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp",
    multiple: true, hidden: true,
    onchange: event => {
      enqueue(Array.from(event.target.files || []));
      event.target.value = "";
    },
  });

  const showResult = (entry, response) => {
    const {item, duplicate, issues} = response;
    const scope = item.sample ? "sample" : "personal";
    const ids = [...new Set(item.drafts.map(draft => draft.questionId).filter(Boolean))];
    const review = item.drafts.filter(needsReview);
    const deferredOnly = item.drafts.some(deferred) && !review.length && !ids.length;
    const hasError = item.status === "failed" || item.error;
    // A screenshot can contain both a new question and a recapture. Only
    // include newly published personal cards in the one-click drill.
    const added = item.drafts.filter(d => !duplicate && !item.sample && d.status === "published" && d.questionId);
    for (const draft of added) published.add(draft.questionId);
    if (duplicate || item.drafts.some(d => d.status === "duplicate")) duplicateCount++;
    const detail = item.error || review[0]?.issues[0] || issues?.[0];
    const status = hasError ? statusPill("failed") :
      deferredOnly ? pill("已留存 · 暂不支持此题型") :
      review.length ? pill("待核实", "review") :
      duplicate ? pill("已匹配原记录") :
      added.length ? pill(added.length + " 题已入库", "published") : statusPill(item.status);
    mount(entry.actions, status,
      ids.length > 1 ? button("练习这 " + ids.length + " 题", () => {
        const queue = saveCustomQueue(ids, {label: "新入库"});
        location.hash = route("/practice", {scope, run: 1, queue});
      }, "primary") : ids.length ? link("做这题", route("/practice/" + ids[0], {scope}), "primary") : null,
      review.length ? link("核实", route("/draft/" + review[0].id, {scope}), "quiet")
        : hasError || !ids.length ? link("查看记录", route("/imports/" + item.id, {scope})) : null);
    entry.detail.textContent = deferredOnly ? "" : detail ||
      (added.some(d => ["queued", "running"].includes(d.aiStatus)) ? "AI 解析将在后台生成，可直接作答。" : "");
    if (!hasError && !review.length && ids.length) {
      const previous = results.querySelector(".finished");
      if (previous) completed.prepend(previous);
      entry.actions.parentElement.classList.add("finished");
      if (completed.childElementCount) {
        archive.hidden = false;
        completed.prepend(entry.actions.parentElement);
      }
    }
    if (!archive.hidden) {
      summary.textContent = [published.size && `本次入库 ${published.size} 题`,
        duplicateCount && `匹配已有记录 ${duplicateCount} 份`, "查看明细"].filter(Boolean).join(" · ");
      mount(batch, archive, published.size ? button(`练习新入库的 ${published.size} 题`, () => {
        const queue = saveCustomQueue([...published], {label: "新入库"});
        location.hash = route("/practice", {scope: "personal", run: 1, queue});
      }, "quiet") : null);
    }
    if (compact && !signal.aborted && results.children.length) results.scrollIntoView({block: "nearest"});
  };

  const drain = async () => {
    if (uploading) return;
    uploading = true;
    while (pending.length) {
      const entry = pending.shift();
      entry.actions.replaceChildren(statusPill("processing"));
      entry.detail.textContent = "";
      const reminder = setTimeout(() => {
        entry.detail.textContent = "仍在识别，可继续复习。结果会保存在导入记录。";
      }, 6500);
      try {
        const contentBase64 = await fileToBase64(entry.image.file);
        const response = await api("/imports/upload", "POST", {
          name: entry.image.name, contentBase64,
        });
        showResult(entry, response);
        window.dispatchEvent(new CustomEvent("gmat-imported", {detail: response.item}));
      } catch (error) {
        entry.detail.textContent = errorText(error);
        entry.actions.replaceChildren(statusPill("failed"), button("重试上传", () => {
          pending.push(entry);
          entry.actions.replaceChildren(statusPill("pending"));
          drain();
        }));
      } finally {
        clearTimeout(reminder);
      }
    }
    uploading = false;
  };

  const enqueue = files => {
    const errors = [];
    for (const [index, file] of files.entries()) {
      const image = normalizeImageFile(file, index);
      if (image.error) {
        errors.push(image.error);
        continue;
      }
      const actions = el("div", {class: "actions"}, statusPill("pending"));
      const detail = el("small", {class: "muted"});
      results.prepend(el("div", {class: "upload-result"},
        el("div", {class: "upload-result-name"}, el("strong", {}, image.name), detail), actions));
      pending.push({image, actions, detail});
    }
    flash(notice, errors.join(" "), errors.length ? "danger" : "");
    drain();
  };

  const dropzone = el("div", {
    class: compact ? "dropzone quick-import" : "dropzone",
    onclick: event => {if (!event.target.closest("button,input")) fileInput.click();},
    ondragover: event => {
      event.preventDefault();
      dropzone.classList.add("drag-over");
    },
    ondragleave: () => dropzone.classList.remove("drag-over"),
    ondrop: event => {
      event.preventDefault();
      dropzone.classList.remove("drag-over");
      enqueue(Array.from(event.dataTransfer?.files || []));
    },
  },
  inline ? null : el("div", {class: "dropzone-copy"},
    el("strong", {}, compact ? [el("kbd", {}, "⌘ V"), "粘贴或拖入错题截图"] : "拖入截图，或按 ⌘V / Ctrl+V 粘贴"),
    compact ? null : el("span", {class: "muted"}, "PNG、JPEG 或 WebP · 单张 ≤ 24 MiB")),
  button(inline ? "添加截图" : [el("span", {class: "desktop-copy"}, "选择图片"), el("span", {class: "touch-copy"}, "从相册选择截图")],
    () => fileInput.click(), compact ? "quiet" : "primary", {title: "选择、拖入或粘贴截图"}),
  fileInput);

  window.addEventListener("paste", event => {
    const images = extractClipboardImages(event);
    if (!images.length) return;
    event.preventDefault();
    enqueue(images);
  }, {signal});

  return el("div", {class: "paste-panel form-stack"},
    dropzone, results, batch, notice,
  );
}

export function createReplacementPicker({onSelect, signal}) {
  const previewWrap = el("div", {class: "replace-preview"});
  const status = feedback();
  const fileInput = el("input", {
    type: "file",
    accept: "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp",
    hidden: true,
    onchange: event => {
      handleFile(event.target.files?.[0]);
      event.target.value = "";
    },
  });

  const handleFile = file => {
    const normalized = normalizeImageFile(file);
    if (!normalized) return;
    if (normalized.error) {
      flash(status, normalized.error, "danger");
      return;
    }
    const canvas = el("canvas", {class: "staged-thumb", "aria-label": "替换截图预览"});
    const info = el("small", {class: "muted"}, `${normalized.name} · ${sizeLabel(normalized.size)}`);
    previewWrap.replaceChildren(
      el("div", {class: "replace-staged"},
        canvas,
        el("div", {}, el("strong", {}, "已就绪待替换"), info)),
    );
    renderLocalImagePreview(normalized.file, canvas, 240, 130).then(({width, height}) => {
      info.textContent = `${normalized.name} · ${width} × ${height} · ${sizeLabel(normalized.size)}`;
    }).catch(() => {});
    flash(status);
    onSelect(normalized);
  };

  const zone = el("div", {
    class: "dropzone compact",
    tabindex: 0,
    role: "button",
    "aria-label": "拖入、选择或粘贴替换截图",
    onclick: () => fileInput.click(),
    onkeydown: event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        fileInput.click();
      }
    },
    ondragover: event => {
      event.preventDefault();
      zone.classList.add("drag-over");
    },
    ondragleave: () => zone.classList.remove("drag-over"),
    ondrop: event => {
      event.preventDefault();
      zone.classList.remove("drag-over");
      handleFile(event.dataTransfer?.files?.[0]);
    },
  },
  el("span", {}, "拖拽、点击选图，或按 ⌘V 粘贴替换截图"),
  fileInput);

  window.addEventListener("paste", event => {
    const images = extractClipboardImages(event);
    if (!images.length) return;
    event.preventDefault();
    handleFile(images[0]);
  }, {signal});

  return el("div", {class: "form-stack"}, zone, previewWrap, status);
}
