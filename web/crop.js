import {api, button, el, errorText, feedback, field, flash, input} from "./ui.js";

const MIN_CROP = 8;

export function cropTool(draftId, importId, file, onCrop) {
  const area = el("div", {class: "form-stack crop-tool"});
  const picture = new Image();
  picture.src = "/api/imports/" + importId + "/files/" + file.sha256;
  const notice = feedback();
  area.append(el("p", {class: "muted", role: "status"}, "正在载入原图…"));
  picture.decode().then(() => {
    const box = {x: 0, y: 0, width: 0, height: 0};
    const naturalWidth = picture.naturalWidth;
    const naturalHeight = picture.naturalHeight;
    const scale = Math.min(1, 1000 / naturalWidth);
    const canvas = el("canvas", {
      class: "crop-canvas",
      width: Math.round(naturalWidth * scale), height: Math.round(naturalHeight * scale),
      "aria-label": "在原图上拖动选择图表，可拖动四角或边缘微调，也可用下方像素字段操作",
    });
    const ctx = canvas.getContext("2d");
    const sizeReadout = el("span", {class: "mono crop-size muted"}, "尚未框选");

    const fields = {x: "左", y: "上", width: "宽", height: "高"};
    const values = new Map();
    const syncFields = () => {
      for (const [key, control] of values) control.value = String(box[key]);
      sizeReadout.textContent = box.width && box.height
        ? `${box.width} × ${box.height} px（${box.x}, ${box.y}）`
        : "尚未框选";
    };

    const clampBox = () => {
      box.x = Math.max(0, Math.min(naturalWidth - 1, Math.round(box.x)));
      box.y = Math.max(0, Math.min(naturalHeight - 1, Math.round(box.y)));
      box.width = Math.max(0, Math.min(naturalWidth - box.x, Math.round(box.width)));
      box.height = Math.max(0, Math.min(naturalHeight - box.y, Math.round(box.height)));
    };

    const redraw = () => {
      ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
      if (!box.width || !box.height) return;
      const [x, y, width, height] = [box.x, box.y, box.width, box.height].map(value => value * scale);
      ctx.fillStyle = "rgba(20, 20, 20, 0.44)";
      ctx.fillRect(0, 0, canvas.width, y);
      ctx.fillRect(0, y + height, canvas.width, canvas.height - y - height);
      ctx.fillRect(0, y, x, height);
      ctx.fillRect(x + width, y, canvas.width - x - width, height);

      // Subtle guide grid inside selection
      ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i += 1) {
        ctx.beginPath();
        ctx.moveTo(x + width * i / 3, y);
        ctx.lineTo(x + width * i / 3, y + height);
        ctx.moveTo(x, y + height * i / 3);
        ctx.lineTo(x + width, y + height * i / 3);
        ctx.stroke();
      }

      // Crisp border
      ctx.strokeStyle = "#1F3FB0";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(x, y, width, height);

      // 8 draggable handles
      const handlePoints = [
        [x, y], [x + width / 2, y], [x + width, y],
        [x, y + height / 2], [x + width, y + height / 2],
        [x, y + height], [x + width / 2, y + height], [x + width, y + height],
      ];
      ctx.fillStyle = "#F4F2ED";
      ctx.strokeStyle = "#1F3FB0";
      ctx.lineWidth = 2;
      for (const [hx, hy] of handlePoints) {
        ctx.beginPath();
        ctx.rect(hx - 4.5, hy - 4.5, 9, 9);
        ctx.fill();
        ctx.stroke();
      }
    };

    const coordinates = el("div", {class: "field-grid four"}, Object.entries(fields).map(([key, label]) => {
      const control = input("0", value => {
        box[key] = Number(value) || 0;
        clampBox();
        syncFields();
        redraw();
      }, {type: "number", min: 0, max: key === "x" || key === "width" ? naturalWidth : naturalHeight, step: 1});
      values.set(key, control);
      return field(label + "（px）", control);
    }));

    const point = event => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(naturalWidth, Math.round((event.clientX - rect.left) * naturalWidth / rect.width))),
        y: Math.max(0, Math.min(naturalHeight, Math.round((event.clientY - rect.top) * naturalHeight / rect.height))),
      };
    };

    const hitTolerance = () => {
      const rect = canvas.getBoundingClientRect();
      return Math.max(12, Math.round(14 * naturalWidth / Math.max(1, rect.width)));
    };

    const hitTest = pt => {
      if (!box.width || !box.height) return "new";
      const tol = hitTolerance();
      const left = box.x, right = box.x + box.width, top = box.y, bottom = box.y + box.height;
      const nearL = Math.abs(pt.x - left) <= tol;
      const nearR = Math.abs(pt.x - right) <= tol;
      const nearT = Math.abs(pt.y - top) <= tol;
      const nearB = Math.abs(pt.y - bottom) <= tol;
      const inX = pt.x >= left - tol && pt.x <= right + tol;
      const inY = pt.y >= top - tol && pt.y <= bottom + tol;
      if (nearL && nearT) return "nw";
      if (nearR && nearT) return "ne";
      if (nearL && nearB) return "sw";
      if (nearR && nearB) return "se";
      if (nearT && inX) return "n";
      if (nearB && inX) return "s";
      if (nearL && inY) return "w";
      if (nearR && inY) return "e";
      if (pt.x > left && pt.x < right && pt.y > top && pt.y < bottom) return "move";
      return "new";
    };

    const CURSORS = {
      new: "crosshair", move: "grab", nw: "nwse-resize", se: "nwse-resize",
      ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize",
    };

    let drag = null;

    const applyDrag = pt => {
      if (!drag) return;
      const {mode, start, origin} = drag;
      if (mode === "new") {
        box.x = Math.min(start.x, pt.x);
        box.y = Math.min(start.y, pt.y);
        box.width = Math.abs(start.x - pt.x);
        box.height = Math.abs(start.y - pt.y);
      } else if (mode === "move") {
        const dx = pt.x - start.x;
        const dy = pt.y - start.y;
        box.x = Math.max(0, Math.min(naturalWidth - origin.width, origin.x + dx));
        box.y = Math.max(0, Math.min(naturalHeight - origin.height, origin.y + dy));
        box.width = origin.width;
        box.height = origin.height;
      } else {
        let left = origin.x;
        let top = origin.y;
        let right = origin.x + origin.width;
        let bottom = origin.y + origin.height;
        if (mode.includes("w")) left = Math.min(right - MIN_CROP, Math.max(0, pt.x));
        if (mode.includes("e")) right = Math.max(left + MIN_CROP, Math.min(naturalWidth, pt.x));
        if (mode.includes("n")) top = Math.min(bottom - MIN_CROP, Math.max(0, pt.y));
        if (mode.includes("s")) bottom = Math.max(top + MIN_CROP, Math.min(naturalHeight, pt.y));
        box.x = left;
        box.y = top;
        box.width = right - left;
        box.height = bottom - top;
      }
      clampBox();
      syncFields();
      redraw();
    };

    canvas.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      const pt = point(event);
      const mode = hitTest(pt);
      drag = {mode, start: pt, origin: {...box}};
      canvas.setPointerCapture(event.pointerId);
      if (mode === "new") applyDrag(pt);
      canvas.dataset.cursor = mode === "move" ? "grabbing" : mode;
    });

    canvas.addEventListener("pointermove", event => {
      const pt = point(event);
      if (drag) {
        applyDrag(pt);
      } else {
        const hover = hitTest(pt);
        canvas.dataset.cursor = hover;
        canvas.style.cursor = CURSORS[hover] || "crosshair";
      }
    });

    const endDrag = event => {
      if (!drag) return;
      if (event) applyDrag(point(event));
      drag = null;
      canvas.dataset.cursor = "";
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", () => {drag = null;});

    const save = button("添加裁图", async () => {
      if (!box.width || !box.height) {
        flash(notice, "请先在原图上拖出图表区域。", "danger");
        return;
      }
      save.disabled = true;
      try {
        const item = await api("/drafts/" + draftId + "/crop", "POST", {importId, sha256: file.sha256, ...box});
        onCrop(item);
        flash(notice, "裁图已添加。请补充中性的英文图表说明（含轴单位）。", "success");
      } catch (error) {
        flash(notice, errorText(error), "danger");
      } finally {
        save.disabled = false;
      }
    }, "primary");

    const reset = button("重选区域", () => {
      Object.assign(box, {x: 0, y: 0, width: 0, height: 0});
      syncFields();
      redraw();
    }, "quiet");

    redraw();
    area.replaceChildren(
      el("div", {class: "pane-title-row"},
        el("p", {class: "field-hint"}, "拖拽框选图表区域，可拖动四角/四边微调，保留表头与单位、避开勾叉批注。"),
        sizeReadout),
      canvas,
      coordinates,
      el("div", {class: "actions"}, save, reset),
      notice,
    );
  }).catch(() => area.replaceChildren(el("p", {class: "feedback danger"}, "无法载入原图。请在导入记录中更换截图。")));
  return area;
}
