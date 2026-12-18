import {api, button, dateLabel, details, el, empty, errorText, feedback, field, flash, heading, input,
  link, mount, pane, pill, route, select, shelves, sourceImage, statusPill} from "./ui.js";
import {createPasteImportPanel, createReplacementPicker, fileToBase64, deferred, needsReview} from "./paste.js";
import {aiSettings} from "./ai.js";
export {draftPage} from "./editor.js";

const reports = new Map();
const importPath = id => "/imports/" + id;
const draftHref = (id, scope) => route("/draft/" + id, {scope});
const FILTER_STATES = [["", "全部"], ["review", "待核实"], ["deferred", "暂存"], ["failed", "失败"], ["published", "已发布"], ["duplicate", "重复"]];

function displayStatus(item) {
  if (item.status === "failed" || item.error) return "failed";
  if (item.drafts.some(needsReview)) return "review";
  return item.drafts.some(deferred) ? "deferred" : item.status;
}

function importList(items, scope, hasFilter) {
  if (!items.length) {
    if (hasFilter) {
      return empty("没有匹配的导入记录", "切换上方状态标签或清空文件名关键词再试。");
    }
    return empty(scope === "sample" ? "还没有导入样例" : "还没有导入截图",
      scope === "sample"
        ? "点「导入自拟样例」后即可练习。"
        : "可从上方导入截图。");
  }
  return el("div", {class: "import-list"}, items.map(item => {
    const linked = item.drafts.find(needsReview);
    const pending = item.drafts.filter(needsReview).length;
    const status = displayStatus(item);
    const published = item.drafts.find(draft => draft.questionId);
    const href = route(importPath(item.id), {scope});
    return el("article", {class: "import-row"},
      el("div", {class: "file-icon", "aria-hidden": "true"}, item.name.split(".").at(-1).toUpperCase()),
      el("div", {class: "file-description"},
        el("a", {href: route(importPath(item.id), {scope})}, item.name),
        el("div", {class: "line-items muted"},
          item.subject ? pill(item.subject, item.subject.toLowerCase()) : null,
          pending > 1 ? el("span", {}, pending + " 道待核实") : null,
          item.scanCount > 1 ? el("span", {}, "匹配 " + item.scanCount + " 次") : null,
          el("time", {datetime: item.updatedAt}, dateLabel(item.updatedAt))),
        item.error ? el("p", {class: "file-error"}, item.error) :
          linked?.issues[0] ? el("p", {class: "field-hint"}, linked.issues[0]) : null,
      ),
      status === "deferred" ? pill("暂存 · 多选或多空") : statusPill(status),
      el("div", {class: "actions"},
        linked && pending === 1 ? link("核实", draftHref(linked.id, scope), "primary")
          : published && !pending && item.drafts.length === 1 && !item.error
            ? link("做这题", route("/practice/" + published.questionId, {scope}))
            : link(pending > 1 ? "查看草稿" : "打开记录", href, "quiet")),
    );
  }));
}

function reportBox(report, scope) {
  const duplicates = report.items.filter(item => item.status === "duplicate");
  const failed = report.items.filter(item => item.status === "failed");
  const errors = [...failed.map(item => ({path: item.name, error: item.error})), ...report.errors];
  const additions = report.items.length - duplicates.length - failed.length;
  return el("div", {class: "sync-summary", role: "status"},
    el("strong", {}, "同步完成"),
    el("span", {}, `新增 ${additions} · 重复 ${duplicates.length} · 失败 ${errors.length}`),
    report.items.length === 0 && errors.length === 0 ? el("p", {}, "目录中没有可导入的 PNG、JPEG 或 WebP 截图。") : null,
    duplicates.length ? el("ul", {},
      duplicates.map(item => el("li", {}, el("a", {href: route(importPath(item.id), {scope})}, item.scannedPath.split("/").at(-1)),
        " 已匹配原导入记录（跳过重复识别）"))) : null,
    errors.length ? el("ul", {}, errors.map(item => el("li", {}, item.path + " · " + item.error))) : null,
  );
}

export async function importsPage(view, {scope, signal, params}) {
  const [settings, data] = await Promise.all([api("/settings"), api("/imports")]);
  let allItems = data.items;
  let activeStatus = params.get("status") || "";
  let queryText = "";

  const list = el("div");
  const filterRow = el("div", {class: "imports-toolbar"});
  const queueAction = el("div", {class: "actions"});
  const status = el("div");
  const notice = feedback();
  const configNotice = feedback();
  const path = input(settings.inbox, null, {name: "inbox", spellcheck: "false", autocomplete: "off", placeholder: "本机截图目录的绝对路径"});
  const save = button("保存目录", null, "quiet", {type: "submit"});

  const scopedItems = () => allItems.filter(item => item.sample === (scope === "sample"));

  const renderRecords = () => {
    const base = scopedItems();
    const pendingDrafts = [...new Set(base.flatMap(item => item.drafts.filter(needsReview).map(draft => draft.id)))];
    mount(queueAction,
      pendingDrafts.length > 1
        ? link(`连续核实（${pendingDrafts.length}）→`, draftHref(pendingDrafts[0], scope), "primary")
        : null,
    );

    const counts = new Map();
    for (const item of base) {
      const status = displayStatus(item);
      counts.set(status, (counts.get(status) || 0) + 1);
    }

    if (activeStatus === "action" && !["failed", "processing", "pending"].some(key => counts.get(key)))
      activeStatus = "review";
    const chips = el("div", {class: "chip-group", role: "group", "aria-label": "按状态筛选导入记录"},
      FILTER_STATES.map(([key, label]) => {
        const count = key ? (counts.get(key) || 0) : base.length;
        return button(`${label} (${count})`, () => {
          activeStatus = key;
          renderRecords();
        }, activeStatus === key ? "chip active" : "chip");
      }),
    );

    const searchBox = input(queryText, value => {
      queryText = value.trim().toLowerCase();
      renderListOnly();
    }, {type: "search", placeholder: "按文件名筛选…", "aria-label": "按文件名筛选导入记录"});

    filterRow.replaceChildren(chips, el("div", {class: "inline-search"}, searchBox));
    renderListOnly();
  };

  const renderListOnly = () => {
    const base = scopedItems();
    const filtered = base.filter(item => {
      if (activeStatus === "action") {
        if (!["review", "pending", "processing", "failed"].includes(displayStatus(item))) return false;
      } else if (activeStatus && displayStatus(item) !== activeStatus) return false;
      if (queryText && !item.name.toLowerCase().includes(queryText) && !(item.subject || "").toLowerCase().includes(queryText)) return false;
      return true;
    });
    list.replaceChildren(importList(filtered, scope, Boolean(activeStatus || queryText)));
  };

  renderRecords();
  if (reports.has(scope)) status.append(reportBox(reports.get(scope), scope));

  let syncing = false;
  const sync = async sample => {
    if (syncing) return;
    syncing = true;
    personal.disabled = samples.disabled = true;
    flash(notice, "正在扫描目录并识别题目…");
    const refresh = async () => {
      try {
        const snapshot = await api("/imports");
        if (!signal.aborted && syncing) {
          allItems = snapshot.items;
          renderRecords();
        }
      } catch {
        // The scan response reports errors and remains the source of completion status.
      }
    };
    const poll = setInterval(refresh, 950);
    signal.addEventListener("abort", () => clearInterval(poll), {once: true});
    try {
      const report = await api("/imports/sync", "POST", {sample});
      const target = sample ? "sample" : "personal";
      reports.set(target, report);
      if (signal.aborted) return report;
      if (target !== scope) location.hash = route("/imports", {scope: target});
      else {
        status.replaceChildren(reportBox(report, scope));
        allItems = (await api("/imports")).items;
        renderRecords();
        flash(notice);
      }
      return report;
    } catch (error) {
      flash(notice, errorText(error), "danger");
    } finally {
      clearInterval(poll);
      syncing = false;
      personal.disabled = samples.disabled = false;
    }
  };

  const personal = button("同步 Inbox 截图", () => sync(false), scope === "personal" ? "primary" : "quiet");
  const samples = button("导入自拟样例", () => sync(true), scope === "sample" ? "primary" : "quiet");
  const copyPath = button("复制路径", async () => {
    try {
      await navigator.clipboard.writeText(path.value);
      flash(configNotice, "已复制 Inbox 路径。", "success");
    } catch {
      flash(configNotice, "当前环境不支持自动复制，请手动选择路径框。");
    }
  }, "text");

  const form = el("form", {class: "directory-form", onsubmit: async event => {
    event.preventDefault();
    save.disabled = true;
    try {
      const updated = await api("/settings", "PUT", {inbox: path.value});
      path.value = updated.inbox;
      flash(configNotice, "Inbox 目录已保存。", "success");
    } catch (error) {
      flash(configNotice, errorText(error), "danger");
    } finally {
      save.disabled = false;
    }
  }},
  field("本机 Inbox 目录", path, "支持 PNG、JPEG、WebP 及 Quant / Verbal / DI 子目录。清空并保存可恢复默认。"),
  el("div", {class: "actions dir-actions"}, save, copyPath));

  const uploadPanel = scope === "personal" ? pane("上传截图", createPasteImportPanel({
    onImport: item => {
      if (!signal.aborted) {
        allItems = [item, ...allItems.filter(previous => previous.id !== item.id)];
        renderRecords();
      }
    },
    signal,
  }), aiSettings(signal)) : null;
  const folderSync = el("section", {class: "pane inbox-pane"},
    el("div", {class: "pane-title-row"}, el("h2", {}, "文件夹同步与目录设置"),
      el("div", {class: "actions"}, personal)),
    form, configNotice);

  mount(view,
    heading("导入记录", shelves("/imports", scope)),
    uploadPanel,
    scope === "personal" ? details("Inbox 同步与目录设置", folderSync)
      : el("div", {class: "actions"}, samples, el("small", {class: "muted"}, "4 张自拟截图 · 5 道单选题")),
    notice,
    status,
    el("section", {class: "pane"},
      el("div", {class: "pane-title-row"}, el("h2", {}, "全部截图"), queueAction),
      filterRow,
      list),
  );
}

export async function sourcePage(view, {id, scope, signal}) {
  const notice = feedback();
  let current = await api(importPath(id));
  if (signal.aborted) return;
  let pickerController;
  signal.addEventListener("abort", () => pickerController?.abort(), {once: true});
  const draw = () => {
    pickerController?.abort();
    pickerController = new AbortController();
    let chosen = current.sha256;
    let replacement = null;
    const picture = el("div", {class: "source-stage"});
    const showPicture = () => picture.replaceChildren(sourceImage(current, current.files.find(file => file.sha256 === chosen)));
    showPicture();
    const versions = current.files.length > 1 ? field("截图版本", select(chosen, current.files.map(file =>
      [file.sha256, file.name + " · " + dateLabel(file.createdAt)]), value => {chosen = value; showPicture();})) : null;

    let retryButton, replaceButton;
    const retry = async item => {
      retryButton.disabled = replaceButton.disabled = true;
      flash(notice, "正在重新识别题面…");
      try {
        const payload = item ? {replacement: {name: item.name, contentBase64: await fileToBase64(item.file)}} : {};
        current = await api(importPath(id) + "/retry", "POST", payload);
        flash(notice, current.error || "已更新 OCR 结果。", current.error ? "danger" : "success");
        if (!signal.aborted) draw();
      } catch (error) {
        flash(notice, errorText(error), "danger");
      } finally {
        retryButton.disabled = replaceButton.disabled = !current.canRetry;
      }
    };
    retryButton = button("重试当前图片 OCR", () => retry(), "quiet", {disabled: !current.canRetry});
    replaceButton = button("使用所选图片替换并重试", () => {
      if (replacement) retry(replacement);
      else flash(notice, "请先拖入、粘贴或选择一张替换截图。", "danger");
    }, "primary", {disabled: !current.canRetry});

    const picker = createReplacementPicker({
      onSelect: item => {
        replacement = item;
        flash(notice, `已选中替换图 ${item.name}，点击下方按钮执行替换与重试。`);
      },
      signal: pickerController.signal,
    });

    const newDraft = async copyMaterialFrom => {
      try {
        const draft = await api(importPath(id) + "/drafts", "POST", copyMaterialFrom ? {copyMaterialFrom} : {});
        location.hash = draftHref(draft.id, scope);
      } catch (error) {
        flash(notice, errorText(error), "danger");
      }
    };
    const draftList = current.drafts.length ? el("div", {class: "source-drafts"}, current.drafts.map((draft, index) =>
      el("div", {class: "draft-list-row"},
        el("div", {class: "line-items"}, el("strong", {}, "题目 " + (index + 1)), statusPill(draft.status),
          draft.aiStatus && draft.aiStatus !== "none" ? el("small", {class: "muted"},
            ({queued: "AI 解析已排队", running: "AI 解析生成中", ready: "AI 解析已就绪",
              failed: "AI 解析未完成，作答后可重试"})[draft.aiStatus]) : null,
          deferred(draft) ? pill("暂不支持此题型") : draft.issues.length ? el("span", {class: "muted"}, draft.issues[0]) : null),
        el("div", {class: "actions"},
          link(draft.status === "review" ? "核对草稿" : "查看草稿", draftHref(draft.id, scope), draft.status === "review" ? "primary" : "quiet"),
          button("添加同材料题（RC）", () => newDraft(draft.id), "quiet")),
      ))) : empty("暂无草稿", "可重试识别，也可以直接对照原图手动新建草稿。");

    view.replaceChildren(
      heading(current.name, statusPill(current.status), el("a", {class: "crumb", href: route("/imports", {scope})}, "← 导入记录")),
      notice,
      el("div", {class: "source-layout"},
        pane("原始截图", versions, picture, details("OCR 原始文字", el("pre", {class: "raw-text"}, current.rawText || "暂无文字。"))),
        el("div", {class: "form-stack"},
          pane("关联题目", draftList, el("div", {class: "actions"}, button("手动新建草稿", () => newDraft(), "primary"))),
          pane("识别与换图恢复", current.error ? el("p", {class: "feedback danger"}, current.error) : null,
            current.engine ? el("p", {class: "muted"}, current.engine) : null,
            el("p", {class: "muted source-path"}, current.path),
            el("div", {class: "actions"}, retryButton),
            details("拖拽 / ⌘V 换图重试（保留原导入 ID 与历史）", el("div", {class: "form-stack"},
              picker,
              el("div", {class: "actions"}, replaceButton)), Boolean(current.error))),
        ),
      ),
    );
  };
  draw();
}
