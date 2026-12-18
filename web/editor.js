import {ANSWER_SOURCES, api, button, check, dateLabel, details, el, errorText, face, feedback, field, flash,
  heading, input, LETTERS, link, loadFrontOnOpen, notesFields, optionRow, pane, pill, rich, route, select, sourceImage, statusPill,
  SUBJECTS, textarea} from "./ui.js";
import {needsReview} from "./paste.js";
import {cropTool} from "./crop.js";

const TYPES = ["Problem Solving", "CR", "RC", "Data Sufficiency", "Table Analysis", "Graphics Interpretation",
  "Multi-Source Reasoning", "Two-Part Analysis"];
const FORMATS = [["unknown", "待确认"], ["single", "单选"], ["multi", "多选"], ["blanks", "多空"]];
const TABS = [["front", "题面"], ["back", "答案依据"], ["preview", "预览"]];
const ZOOMS = [["fit", "整图"], ["150", "放大 1.5 倍"], ["200", "放大 2 倍"], ["100", "原尺寸"]];

const FEEDBACK_LINE = /^[ \t]*(?:(?:correct|your|selected|official|standard)\s+answer\b.*|(?:official\s+)?(?:explanation|solution)\s*:.*|(?:correct|incorrect)\s*$|正确答案[：:].*|你的答案[：:].*|官方解析[：:].*)$/gim;
const FEEDBACK_MARKS = /[✓✔☑✕✖✗✘❌✅❎⭕]/g;

function preview(data, id) {
  const front = data.front;
  return face({
    ...front, material: front.material ? {text: front.material} : null,
    figures: front.figures.map(figure => figure.kind === "image"
      ? {...figure, src: "/api/drafts/" + id + "/figures/" + figure.assetId} : figure),
  }, el("div", {class: "options"}, front.options.map(option => optionRow(option))));
}

function fillOptionRows(data) {
  const max = data.subject === "DI" ? data.optionCount : 5;
  const existing = data.front.options;
  const missing = LETTERS.slice(0, max).filter(id => !existing.some(option => option.id === id));
  const naturalOrder = existing.every((option, index) => index === 0 || existing[index - 1].id < option.id);
  if (missing.length) {
    const rows = [...existing, ...missing.map(id => ({id, text: ""}))];
    data.front.options = naturalOrder ? rows.sort((left, right) => left.id.localeCompare(right.id)) : rows;
  }
}

function wrapSelection(control, before, after, placeholder, onUpdate) {
  const start = control.selectionStart ?? control.value.length;
  const end = control.selectionEnd ?? control.value.length;
  const selected = control.value.slice(start, end) || placeholder;
  const next = control.value.slice(0, start) + before + selected + after + control.value.slice(end);
  control.value = next;
  control.focus();
  const selStart = start + before.length;
  control.setSelectionRange(selStart, selStart + selected.length);
  onUpdate(next);
}

function cleanFeedbackText(text) {
  if (!text) return text;
  return text
    .replace(FEEDBACK_MARKS, "")
    .replace(FEEDBACK_LINE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function missingField(data) {
  if (data.format !== "single") return ["front", data.format === "unknown"
    ? "请核实原题是否只需选择一个答案。" : "多选和多空已暂存，暂不支持练习。"];
  if (!data.front.stem.trim()) return ["front", "请补齐英文题干。"];
  const count = ["Quant", "Verbal"].includes(data.subject) ? 5 : data.optionCount;
  const missing = LETTERS.slice(0, count).filter(id => !data.front.options.some(o => o.id === id && o.text.trim()));
  if (missing.length) return ["front", "请补齐选项 " + missing.join("、") + " 的原文。"];
  if (data.type.toUpperCase() === "RC" && !data.front.material.trim()) return ["front", "请补齐阅读文章。"];
  if (data.expectsFigure && !data.front.figures.length) return ["front", "请裁出题图或补齐表格。"];
  if (data.front.figures.some(f => f.kind === "image" && !f.alt.trim())) return ["front", "请补充图表说明。"];
  if (!data.answer.optionId || !data.answer.kind || !data.answer.evidence.trim())
    return ["back", "请补充标准答案和原图反馈或官方依据。"];
  return null;
}

function figureFields(figures, change, remove) {
  return figures.map((figure, index) => {
    const body = figure.kind === "image" ? field("图表说明（英文，不含提示）", input(figure.alt, value => {
      figure.alt = value;
      change();
    }), "客观说明图表主题与坐标轴单位。")
      : [
        field("表格标题（英文）", input(figure.title, value => {figure.title = value; change();})),
        field("表头", input(figure.headers.join(" | "), value => {
          figure.headers = value.split("|").map(cell => cell.trim());
          change();
        }), "用 | 分列，在表头保留单位。"),
        field("表格行", textarea(figure.rows.map(row => row.join(" | ")).join("\n"), value => {
          figure.rows = value.split("\n").filter(row => row.trim()).map(row => row.split("|").map(cell => cell.trim()));
          change();
        }, {rows: 4}), "每行一条，用 | 分列。"),
      ];
    return el("div", {class: "figure-editor form-stack"},
      el("div", {class: "pane-title-row"},
        el("strong", {}, figure.kind === "image" ? "裁图 #" + (index + 1) : "网页表格 #" + (index + 1)),
        button("移除", () => remove(index), "text")),
      body,
    );
  });
}

export async function draftPage(view, {id, signal}) {
  let [model, imports] = await Promise.all([api("/drafts/" + id), api("/imports")]);
  const scope = model.sources[0].sample ? "sample" : "personal";
  let data = structuredClone(model.data);
  let source = model.sources[0];
  let file = source.files.find(item => item.sha256 === source.sha256);
  let active = missingField(data)?.[0] || (model.matches.length ? "preview" :
    data.confirmed.front && !data.confirmed.answer ? "back" : "front");
  let zoom = "auto";
  let wideReading = false;
  let darkStage = false;
  let busy = false, cropping = false, clearProposal = false, stagedSourceIds;
  let dirty = false;
  const notice = feedback();
  const sourcePane = el("div", {class: "source-pane"});
  const edit = el("div", {class: "editor-main"});
  const nav = el("div", {class: "editor-tabs", role: "group", "aria-label": "校对步骤"});
  const fields = el("fieldset", {class: "editor-fields"});
  const optionsBox = el("div", {class: "edit-options form-stack"});
  const actions = el("div", {class: "editor-actions"});
  const readinessBar = el("div", {class: "readiness-bar"});
  const allowed = model.status !== "duplicate";
  const back = route("/imports", {scope, status: model.status === "review" ? "review" : ""});

  const refreshReadiness = () => {
    const missing = missingField(data);
    const check = data.checks.find(item => !item.resolved);
    const conflict = model.matches.some(match => match.sameFront && !match.exact);
    const summary = missing?.[1] || check?.note || (conflict ? "题面相同但答案不同，请比对原图反馈。" :
      model.matches.length ? "请比对是否为同一道题。" : "");
    const message = summary || (dirty ? "确认后自动保存。" : "题面与答案已齐全。");
    readinessBar.replaceChildren(el("span", {}, message));
    const primary = actions.querySelector("[data-publish]");
    if (primary) {
      primary.textContent = missing && missing[0] !== active ? (missing[0] === "back" ? "补充答案" : "补充题面") :
        model.matches.length ? "比对重复题" : model.status === "published" ? "确认并应用修订" : "核实并入库";
      primary.disabled = !!missing && active === missing[0];
    }
  };

  const frontModified = () => {
    data.confirmed.front = false;
    dirty = true;
    refreshReadiness();
  };
  const answerModified = () => {
    data.confirmed.answer = false;
    dirty = true;
    refreshReadiness();
  };
  const markDirty = () => {
    dirty = true;
    refreshReadiness();
  };

  view.replaceChildren(
    heading("核实题目", statusPill(model.status), el("a", {class: "crumb", href: back}, "← 导入记录")),
    notice,
    el("div", {class: "editor-layout"},
      sourcePane,
      el("section", {class: "editor-shell pane"}, nav, edit, actions)),
  );

  const changeTab = tab => {
    active = tab;
    drawEditor();
  };

  const currentSources = () => model.sources.map(item => item.id);
  const persist = async (importIds = stagedSourceIds) => {
    const fresh = await api("/drafts/" + id, "PUT", {version: model.version, data, importIds, clearProposal});
    model = fresh;
    data = structuredClone(fresh.data);
    clearProposal = false;
    stagedSourceIds = undefined;
    dirty = false;
    source = model.sources.find(item => item.id === source.id) || model.sources[0];
    file = source.files.find(item => item.sha256 === file?.sha256) || source.files.find(item => item.sha256 === source.sha256);
    refreshReadiness();
  };
  const perform = async task => {
    if (busy || signal.aborted) return;
    busy = true;
    const layout = view.querySelector(".editor-layout");
    if (layout) layout.inert = true;
    flash(notice);
    try {
      await task();
    } catch (error) {
      flash(notice, errorText(error), "danger");
    } finally {
      busy = false;
      if (layout) layout.inert = false;
    }
  };

  const showPublishedNext = async result => {
    let nextDraft = null;
    let remainingCount = 0;
    try {
      const latest = await api("/imports");
      const pendingDrafts = latest.items
        .filter(item => item.sample === (scope === "sample"))
        .flatMap(item => item.drafts.filter(draft => needsReview(draft) && draft.id !== id));
      remainingCount = pendingDrafts.length;
      nextDraft = pendingDrafts[0] || null;
    } catch {
      // Non-critical lookup.
    }
    const isDup = result.status === "duplicate";
    view.replaceChildren(
      heading(isDup ? "已关联为重复题" : model.status === "published" ? "题面修订已应用" : "已发布到错题库",
        statusPill(result.status),
        el("a", {class: "crumb", href: route("/imports", {scope})}, "← 导入记录")),
      el("section", {class: "pane published-done form-stack"},
        el("div", {class: "actions"},
          link("做这题", route("/practice/" + result.questionId, {scope, subject: data.subject}), "primary"),
          nextDraft ? link(`核实下一题（余 ${remainingCount} 题）`, route("/draft/" + nextDraft.id, {scope}), "quiet") : null,
          link("打开错题库", route("/library", {scope}), "text"),
        ),
      ),
    );
    window.scrollTo(0, 0);
  };

  const publish = (decision, questionId) => perform(async () => {
    if (decision !== "link") {
      const missing = missingField(data);
      if (missing) {
        changeTab(missing[0]);
        throw new Error(missing[1]);
      }
      // A single direct confirmation replaces the old preview + blanket checkbox sequence.
      const outstanding = data.checks.filter(item => !item.resolved);
      if (outstanding.length > 1 || (active === "preview" && fields.querySelector(".checks input:not(:checked)"))) {
        changeTab("preview");
        throw new Error("请先完成列出的核实事项。");
      }
      if (outstanding.length) outstanding[0].resolved = true;
      data.confirmed = {front: true, answer: true};
      dirty = true;
    }
    if (dirty) await persist();
    try {
      const result = await api("/drafts/" + id + "/publish", "POST", {version: model.version, decision, questionId});
      if (!signal.aborted) await showPublishedNext(result);
    } catch (error) {
      if (error.data?.matches) model.matches = error.data.matches;
      if (error.data?.issues) model.issues = error.data.issues;
      changeTab(error.data?.matches ? "preview" : missingField(data)?.[0] || "front");
      window.scrollTo(0, 0);
      throw error;
    }
  });

  window.addEventListener("keydown", event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && allowed) {
      event.preventDefault();
      perform(async () => {
        await persist();
        drawSource();
        drawEditor();
        flash(notice, "草稿已保存（⌘S）。", "success");
      });
    }
  }, {signal});

  function drawSource() {
    const allFiles = model.sources.flatMap(item => item.files.map(version => ({source: item, ...version})));
    const current = allFiles.findIndex(item => item.source.id === source.id && item.sha256 === file.sha256);
    const available = imports.items.filter(item => item.sample === source.sample && !currentSources().includes(item.id));
    const add = select("", [["", "选择导入记录"], ...available.map(item => [item.id, item.name])]);
    const fileSelect = select(String(current), allFiles.map((item, index) =>
      [String(index), item.name + (allFiles.length > 1 ? " · " + dateLabel(item.createdAt) : "")]), value => {
      const match = allFiles[Number(value)];
      wideReading = false;
      zoom = "auto";
      source = match.source;
      file = match;
      cropping = false;
      drawSource();
    });
    const levels = wideReading ? [["left", "左栏"], ["right", "右栏"], ["fit", "整图"], ["100", "原尺寸"]] : ZOOMS;
    const zoomControls = !cropping ? el("div", {class: "source-toolbar"},
      el("div", {class: "zoom-group", role: "group", "aria-label": "原图缩放"},
        levels.map(([key, label]) => button(label, () => {
          zoom = key;
          drawSource();
        }, zoom === key ? "chip active" : "chip"))),
      button(darkStage ? "浅色底" : "深色底", () => {
        darkStage = !darkStage;
        drawSource();
      }, "chip"),
    ) : null;

    const stage = cropping ? cropTool(id, source.id, file, crop => {
      data.front.figures.push({kind: "image", assetId: crop.assetId, alt: ""});
      data.expectsFigure = true;
      frontModified();
      changeTab("front");
    }) : sourceImage(source, file);

    if (!cropping) {
      stage.addEventListener("load", () => {
        if (!stage.isConnected) return;
        if (zoom === "auto") {
          wideReading = data.type === "RC" && stage.naturalWidth > stage.naturalHeight * 1.6;
          zoom = wideReading ? "right" : "fit";
          drawSource();
        } else if (zoom === "right") {
          stage.parentElement.scrollLeft = stage.parentElement.scrollWidth;
        }
      }, {once: true});
    }
    const stageClass = cropping
      ? "source-stage cropping"
      : `source-stage zoom-${zoom}${darkStage ? " dark-stage" : ""}`;

    sourcePane.replaceChildren(pane("原始截图对照",
      allFiles.length > 1 ? field("查看关联截图", fileSelect) : el("p", {class: "muted source-path"}, file.name),
      zoomControls,
      el("div", {class: stageClass}, stage),
      allowed ? el("div", {class: "actions"},
        button(cropping ? "关闭裁图" : "裁图", () => {cropping = !cropping; drawSource();}, "quiet"),
        link("换图或重试", route("/imports/" + source.id, {scope}), "text")) : null,
      details("OCR 原始文字", el("pre", {class: "raw-text"}, source.rawText || "暂无文字。")),
      allowed && (available.length || model.sources.length > 1) ? details("管理关联截图", el("div", {class: "form-stack"},
        available.length ? field("添加同题截图", add) : null,
        el("div", {class: "actions"},
          available.length ? button("关联截图", () => perform(async () => {
            if (!add.value) throw new Error("请先选择要关联的截图。");
            frontModified();
            await persist([...currentSources(), add.value]);
            drawSource();
            drawEditor();
            flash(notice, "关联已保存。", "success");
          })) : null,
          model.sources.length > 1 ? button("取消关联当前截图", () => perform(async () => {
            frontModified();
            await persist(currentSources().filter(key => key !== source.id));
            cropping = false;
            drawSource();
            drawEditor();
          })) : null))) : null,
    ));
  }

  function drawOptions() {
    fillOptionRows(data);
    const hasRichOptions = () => data.front.options.some(opt => /\\\(|\\\[|\*\*/.test(opt.text));
    const optPreview = el("div", {class: "live-preview-list"});
    const updateOptPreview = () => {
      if (!hasRichOptions()) {
        optPreview.replaceChildren();
        return;
      }
      optPreview.replaceChildren(
        el("span", {class: "live-preview-label"}, "选项实时排版预览"),
        el("div", {class: "options compact-preview"},
          data.front.options.filter(opt => opt.text.trim()).map(opt => optionRow(opt))),
      );
    };
    updateOptPreview();

    optionsBox.replaceChildren(
      el("div", {class: "pane-title-row"},
        el("h3", {}, "选项（保持原题顺序）"),
        button("清理选项批注符号", () => {
          let changed = 0;
          for (const opt of data.front.options) {
            const cleaned = cleanFeedbackText(opt.text);
            if (cleaned !== opt.text) {
              opt.text = cleaned;
              changed += 1;
            }
          }
          if (changed) {
            frontModified();
            drawOptions();
            flash(notice, `已清理 ${changed} 个选项中的勾叉/批注文字。`, "success");
          } else {
            flash(notice, "选项中未发现常见批注符号。");
          }
        }, "text")),
      ...data.front.options.map((option, index) => {
        const move = offset => {
          const next = index + offset;
          const options = data.front.options;
          [options[index], options[next]] = [options[next], options[index]];
          frontModified();
          drawOptions();
        };
        return el("div", {class: "edit-option"},
          el("span", {class: "letter", "aria-hidden": "true"}, option.id),
          textarea(option.text, value => {
            option.text = value;
            frontModified();
            updateOptPreview();
          }, {"aria-label": "选项 " + option.id, lang: "en", rows: 1}),
          el("div", {class: "option-tools"},
            button("↑", () => move(-1), "text", {"aria-label": "上移选项 " + option.id, disabled: index === 0}),
            button("↓", () => move(1), "text", {"aria-label": "下移选项 " + option.id, disabled: index === data.front.options.length - 1}),
            !LETTERS.slice(0, data.subject === "DI" ? data.optionCount : 5).includes(option.id)
              ? button("×", () => {data.front.options.splice(index, 1); frontModified(); drawOptions();},
                "text", {"aria-label": "移除选项 " + option.id}) : null),
        );
      }),
      optPreview,
    );
  }

  function frontFields() {
    drawOptions();
    const relevantTypes = el("datalist", {id: "question-types"}, TYPES.map(type => el("option", {value: type})));
    const stemPreview = el("div", {class: "live-preview"},
      el("span", {class: "live-preview-label"}, "题干实时预览（公式与黑体）"),
      el("div", {class: "live-preview-body prose", lang: "en"}, rich(data.front.stem || "在上方输入英文题干，公式与 CR 黑体将实时渲染在这里。")),
    );
    const updateStemPreview = () => {
      stemPreview.querySelector(".live-preview-body").replaceChildren(
        rich(data.front.stem || "在上方输入英文题干，公式与 CR 黑体将实时渲染在这里。"),
      );
    };
    const stemControl = textarea(data.front.stem, value => {
      data.front.stem = value;
      frontModified();
      updateStemPreview();
    }, {rows: 5, lang: "en"});

    const applyStem = next => {
      data.front.stem = next;
      frontModified();
      updateStemPreview();
    };

    const toolbar = el("div", {class: "format-toolbar", role: "toolbar", "aria-label": "题干排版工具"},
      button("**CR 黑体**", () => wrapSelection(stemControl, "**", "**", "boldface sentence", applyStem), "chip"),
      button("\\(行内公式\\)", () => wrapSelection(stemControl, "\\(", "\\)", "x^2", applyStem), "chip"),
      button("\\[独立公式\\]", () => wrapSelection(stemControl, "\\[", "\\]", "\\frac{a}{b}", applyStem), "chip"),
      button("分数", () => wrapSelection(stemControl, "\\(\\frac{", "}{b}\\)", "a", applyStem), "chip"),
      button("根号", () => wrapSelection(stemControl, "\\(\\sqrt{", "}\\)", "x", applyStem), "chip"),
      button("≤ / ≥", () => wrapSelection(stemControl, "\\(", "\\)", "x \\le y", applyStem), "chip"),
      button("清理答题批注", () => {
        const cleanedStem = cleanFeedbackText(data.front.stem);
        let changed = cleanedStem !== data.front.stem ? 1 : 0;
        data.front.stem = cleanedStem;
        stemControl.value = cleanedStem;
        for (const opt of data.front.options) {
          const cleanedOpt = cleanFeedbackText(opt.text);
          if (cleanedOpt !== opt.text) {
            opt.text = cleanedOpt;
            changed += 1;
          }
        }
        if (changed) {
          frontModified();
          updateStemPreview();
          drawOptions();
          flash(notice, "已清理题面中的常见答题反馈文字与勾叉符号，请结合原图二次确认。", "success");
        } else {
          flash(notice, "未检测到常见勾叉或 Correct Answer 批注文字。");
        }
      }, "chip"),
    );

    return el("div", {class: "form-stack"},
      details("分类和作答方式（选填）", el("div", {class: "field-grid three"},
        field("科目", select(data.subject, [["", "请选择"], ...SUBJECTS], value => {
          data.subject = value;
          frontModified();
          drawEditor();
        })),
        field("题型", input(data.type, value => {data.type = value; frontModified();},
          {list: "question-types", placeholder: "例如 CR / RC / Problem Solving"})),
        field("作答方式", select(data.format, FORMATS, value => {data.format = value; frontModified();})),
        relevantTypes,
      ), data.format !== "single"),
      data.subject === "DI" ? field("原题选项数", select(String(data.optionCount),
        LETTERS.slice(1).map((_, i) => String(i + 2)), value => {
          data.optionCount = Number(value);
          frontModified();
          drawOptions();
        })) : null,
      el("div", {class: "form-stack tight-stack"},
        field("英文题干", stemControl),
        details("排版工具和预览", [toolbar, stemPreview])),
      details("共用阅读材料（RC 必填）", field("完整英文文章", textarea(data.front.material, value => {
        data.front.material = value;
        frontModified();
      }, {rows: 8, lang: "en"})), Boolean(data.front.material) || data.type.toUpperCase() === "RC"),
      optionsBox,
      details("图表与表格", el("div", {class: "form-stack"},
        check("原题需要图表（DI / 几何图必选）", data.expectsFigure, value => {data.expectsFigure = value; frontModified();}),
        figureFields(data.front.figures, frontModified, index => {
          data.front.figures.splice(index, 1);
          frontModified();
          drawEditor();
        }),
        el("div", {class: "actions"},
          button("添加网页表格", () => {
            data.front.figures.push({kind: "table", title: "", headers: [], rows: []});
            data.expectsFigure = true;
            frontModified();
            drawEditor();
          })),
      ), data.expectsFigure || !!data.front.figures.length),
    );
  }

  function answerFields() {
    return el("div", {class: "form-stack"},
      el("div", {class: "field-grid"},
        field("标准答案", select(data.answer.optionId, [["", "待确认"], ...data.front.options.map(item => item.id)], value => {
          data.answer.optionId = value;
          answerModified();
        })),
        field("答案来源", select(data.answer.kind, [["", "待确认"], ...Object.entries(ANSWER_SOURCES)], value => {
          data.answer.kind = value;
          answerModified();
        })),
      ),
      data.answer.suggestedOptionId ? el("p", {class: "feedback"}, "Agent 建议选项 " + data.answer.suggestedOptionId + "，请独立核实后填入上方标准答案。") : null,
      field("标准答案依据", textarea(data.answer.evidence, value => {data.answer.evidence = value; answerModified();}),
        "例如：原图绿色高亮标示 B、官方答案 B 或个人验算过程。"),
      model.status === "published" ? el("div", {class: "actions"},
        link("查看与编辑个人复盘", route("/library/" + model.questionId, {scope}))) : [
        details("补充解析", [
          field("参考解析（原图或官方）", textarea(data.review.officialExplanation, value => {data.review.officialExplanation = value; markDirty();})),
          field("解题建议", textarea(data.review.agentSuggestion, value => {data.review.agentSuggestion = value; markDirty();})),
        ]),
        details("补充个人复盘与错因", notesFields(data.review, data.type, data.subject, markDirty)),
      ],
    );
  }

  function compareExisting(match) {
    const names = {stem: "题干", options: "选项内容", optionOrder: "选项顺序", material: "阅读材料", figures: "图表"};
    const changed = match.differences?.map(key => names[key]);
    const description = dirty ? "请对照修改后的题面" : match.sameFront ? "题面相同" :
      changed?.length ? changed.join("、") + "不同" : "题面相似";
    const answer = match.answer;
    const body = el("div", {class: "preview-body"});
    const existing = details("查看已有题面与依据", [
      answer ? el("p", {class: "prose"}, (ANSWER_SOURCES[answer.kind] || answer.kind) + " · ", rich(answer.evidence)) : null,
      body,
    ]);
    loadFrontOnOpen(existing, body, match.questionId);
    return el("div", {class: "duplicate-row form-stack"},
      el("div", {class: "line-items"}, el("strong", {}, description),
        answer ? pill("已有答案 " + answer.optionId) : null,
        data.answer.optionId ? pill("本次答案 " + data.answer.optionId,
          answer && answer.optionId !== data.answer.optionId ? "review" : "") : null),
      el("p", {class: "prose", lang: "en"}, rich(match.stem)),
      existing,
      model.status === "review" ? el("div", {class: "actions"},
        button("关联为重复", () => publish("link", match.questionId)),
        el("small", {class: "muted"}, "保留已有题目、答案和复习记录")) : null);
  }

  function previewFields() {
    const unresolved = data.checks.filter(check => !check.resolved);
    const checks = unresolved.length > 1 ? el("fieldset", {class: "checks form-stack"},
      el("legend", {}, "逐项核实"),
      unresolved.map(item => check(item.note, false, value => {
        item.resolved = value;
        markDirty();
      }))) : null;
    const duplicates = model.matches.length ? el("div", {class: "duplicate-box form-stack"},
      el("h3", {}, "发现疑似重复题"),
      model.matches.map(compareExisting),
      el("div", {class: "actions"}, button(model.status === "published" ? "确认并应用修订" : "确认为不同题并发布",
        () => publish("keep"), "primary")),
    ) : null;
    return el("div", {class: "form-stack"},
      duplicates,
      el("div", {class: "question-paper preview-paper"}, preview(data, id)),
      checks,
      model.relatedDrafts.length ? details("相似的待审核草稿", el("div", {class: "form-stack"},
        model.relatedDrafts.map(item => el("div", {class: "duplicate-row"},
          el("p", {class: "prose", lang: "en"}, rich(item.stem)),
          link("核对另一份草稿", route("/draft/" + item.draftId, {scope})))))) : null,
    );
  }

  function proposalPanel() {
    if (!model.proposal || clearProposal) return null;
    const proposal = model.proposal.data;
    return details("收到 Agent 修订建议（点击展开比对）", el("div", {class: "form-stack"},
      preview(proposal, id),
      el("p", {class: "muted"}, "建议答案 · " + (proposal.answer.suggestedOptionId || proposal.answer.optionId || "待确认")),
      proposal.answer.evidence ? el("p", {class: "prose"}, rich(proposal.answer.evidence)) : null,
      proposal.review.agentSuggestion ? el("p", {class: "prose"}, rich(proposal.review.agentSuggestion)) : null,
      el("div", {class: "actions"}, button("把建议载入编辑器", () => {
        const previous = data;
        data = structuredClone(proposal);
        data.review = {...data.review, ...Object.fromEntries(Object.entries(previous.review)
          .filter(([, value]) => value !== "" && value !== null && (!Array.isArray(value) || value.length)))};
        data.confirmed = {front: false, answer: false};
        clearProposal = true;
        stagedSourceIds = [...new Set([...currentSources(), ...model.proposal.importIds])];
        dirty = true;
        changeTab("front");
        flash(notice, "建议已载入编辑器。核对并保存后，修订才会写入草稿。");
      }, "primary"), button("忽略并保留当前草稿", () => perform(async () => {
        clearProposal = true;
        await persist();
        drawEditor();
        flash(notice, "已保留当前草稿。", "success");
      }))),
    ), true);
  }

  function drawEditor() {
    if (!allowed) {
      nav.replaceChildren();
      actions.replaceChildren();
      edit.replaceChildren(el("p", {class: "muted"}, "这份截图已关联到题库中的同一道题。"),
        link("打开已有题目", route("/library/" + model.questionId, {scope}), "primary"));
      return;
    }
    nav.replaceChildren(...TABS.map(([key, label]) =>
      button(key === "preview" && model.matches.length ? "重复比对" : label, () => changeTab(key), "tab", {"aria-pressed": String(active === key)})));
    const tab = {front: frontFields, back: answerFields, preview: previewFields}[active];
    const key = data.answer;
    const summary = active !== "back" && key.optionId
      ? details("标准答案 " + key.optionId + " · " + (ANSWER_SOURCES[key.kind] || "待核实"),
        el("p", {class: "prose"}, rich(key.evidence)), !data.confirmed.answer) : null;
    const unverified = active === "back" && !data.confirmed.front
      ? details("核实题面", preview(data, id), true) : null;
    fields.replaceChildren(...[summary, tab(), unverified].filter(Boolean));
    const proposal = proposalPanel();
    edit.replaceChildren(...(proposal ? [proposal, fields] : [fields]));
    actions.replaceChildren(
      readinessBar,
      el("div", {class: "actions"},
        button("保存草稿", () => perform(async () => {
          await persist();
          drawSource();
          drawEditor();
          flash(notice, "草稿已保存。", "success");
        })),
        active === "preview" && model.matches.length && !missingField(data) ? null :
          button("核实并入库", () => {
            const missing = missingField(data);
            if (missing) changeTab(missing[0]);
            else if (model.matches.length) changeTab("preview");
            else publish();
          }, "primary", {"data-publish": "yes"}),
      ),
    );
    refreshReadiness();
  }
  drawSource();
  drawEditor();
}
