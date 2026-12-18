import io
import os
import re
import shutil
import subprocess
import time
from dataclasses import dataclass, field

from PIL import Image, ImageOps, UnidentifiedImageError

from .db import AppError
from .draft_data import OPTION_IDS, draft_data, integer, object_value
from .ocr_layout import (bold_lines, bounds, confident, framed_crop, group_text,
                         radio_question, raised_digit, row_tint, split_reading, text_lines, text_mask)


IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
MAX_BYTES = 24 * 1024 * 1024
MAX_PIXELS = 28_000_000
OCR_TIMEOUT = 40

OPTION = re.compile(r"^\s*(?:\(\s*([A-L])\s*\)|([A-L])\s*[.)\]．、:])\s*(.*)$")
SECTION = re.compile(r"(?im)^[ \t]*Question\s+\d+[.:]?[ \t]*$")
PASSAGE = re.compile(r"(?im)^[ \t]*(?:(?:reading\s+)?passage|shared\s+material)[ \t]*:?[ \t]*$")
EXPLANATION = re.compile(r"(?im)^[ \t]*(?:official\s+)?(?:explanation|solution)(?:[ \t]*[:：][ \t]*|[ \t]*$)")
ANSWER_MARK = re.compile(r"(?im)^[ \t]*(?:correct|standard|official)[ \t]+answer\b.*$")
ANSWER_END = r"[ \t]+answer[ \t]*(?:[:：-]|is\b)?[ \t]*\(?([A-L])\)?[.]?[ \t]*$"
CORRECT = re.compile(r"(?im)^[ \t]*(?:correct|standard|official)" + ANSWER_END)
SELECTED = re.compile(r"(?im)^[ \t]*(?:your|selected)" + ANSWER_END)
ANSWER_CONTINUATION = re.compile(
    r"(?im)^[ \t]*(?:correct|standard|official)" + ANSWER_END
    + r"\n[ \t]*(?:and\b|or\b|[,&/])[ \t]*\(?[A-L]\b"
)
VERDICT = re.compile(r"(?im)^[ \t]*(correct|incorrect)[ \t]*$")
FEEDBACK = re.compile(
    r"(?i)^\s*(?:(?:correct|your|selected|official|standard)\s+answer\b"
    r"|(?:official\s+)?(?:explanation|solution)(?:\s*:|\s*$)|(?:correct|incorrect)\s*$)"
)
DECORATION = re.compile(r"^\s*[✓✔☑✕✖✗✘❌✅❎]+\s*|\s*[✓✔☑✕✖✗✘❌✅❎]+(?:\s.*)?$")
OPTION_FEEDBACK = re.compile(r"\s+\((?:correct|incorrect|correct answer|your answer)\)\s*$", re.I)
CHART = re.compile(r"\b(?:chart|graph|histogram|diagram|scatterplot|(?:the|this|a|following) (?:figure|table)|(?:figure|table) (?:above|below|\d+))\b", re.I)
FIGURE_START = re.compile(r"(?i)^\s*(?:figure|chart|table|graph)(?:\s+\d+)?\s*:")
EMPHASIS = re.compile(r"\b(?:highlighted|underlined|boldfaced?|bolded)\b", re.I)
RC_PROMPT = re.compile(r"\b(?:the passage|the author of the passage|the highlighted text)\b", re.I)
CR_PROMPT = re.compile(r"\b(?:the argument|the conclusion|the reasoning|assumptions?|weakens?|strengthens?|boldface|if true)\b", re.I)
QUANT_PROMPT = re.compile(r"\b(?:what is the (?:value|sum|difference|ratio|probability|area|perimeter)|what percent|how many (?:integers|numbers|ways|values))\b", re.I)
TOPICS = {
    "RC": [(r"main (?:idea|purpose)|primarily concerned", "主旨"),
           (r"infer(?:red)?|implies", "推断"), (r"according to|explicitly", "细节定位"),
           (r"function|in order to", "段落作用")],
    "CR": [(r"weakens?", "削弱"), (r"strengthens?", "加强"), (r"assumptions?", "假设"),
           (r"boldface", "黑体逻辑"), (r"resolve|explain the discrepancy", "解释矛盾")],
    "Quant": [(r"probability", "概率"), (r"percent(?:age)?", "百分比"),
              (r"ratio", "比例"), (r"remainder", "余数"), (r"integers?", "整数"),
              (r"area|perimeter|triangle", "几何"), (r"median|average", "统计")],
}


def infer_labels(stem, material="", subject="", question_type=""):
    """Fill only missing metadata. A subject or topic is never evidence of an answer."""
    reading = material or RC_PROMPT.search(stem)
    sufficiency = re.search(r"\b(?:data sufficiency|statement \(?1\)? alone is sufficient)\b", stem, re.I)
    if not subject:
        if question_type in ("RC", "CR") or reading:
            subject = "Verbal"
        elif question_type == "Problem Solving":
            subject = "Quant"
        elif question_type in ("Data Sufficiency", "Graphics Interpretation", "Table Analysis") or sufficiency or CHART.search(stem):
            subject = "DI"
        elif CR_PROMPT.search(stem):
            subject = "Verbal"
        elif QUANT_PROMPT.search(stem):
            subject = "Quant"
    if not question_type:
        if subject == "Verbal":
            question_type = "RC" if reading else "CR"
        elif subject == "Quant":
            question_type = "Problem Solving"
        elif subject == "DI":
            if sufficiency:
                question_type = "Data Sufficiency"
            elif CHART.search(stem):
                question_type = "Table Analysis" if re.search(r"\btable\b", stem, re.I) else "Graphics Interpretation"
    topic = next((name for pattern, name in TOPICS.get(question_type, TOPICS.get(subject, ()))
                  if re.search(rf"\b(?:{pattern})\b", stem, re.I)), "")
    if not topic and subject == "Quant" and re.search(r"\\frac|\d\s*/\s*\d", stem):
        topic = "分数运算"
    if not topic and question_type in ("Graphics Interpretation", "Table Analysis"):
        topic = "图表读数"
    return subject, question_type, topic


@dataclass(frozen=True)
class Recognition:
    raw_text: str
    drafts: list[dict]
    automatic: frozenset[int] = frozenset()
    verified_fronts: frozenset[int] = frozenset()
    crops: dict[int, dict] = field(default_factory=dict)


def decoded_image(content):
    try:
        with Image.open(io.BytesIO(content), formats=("PNG", "JPEG", "WEBP")) as original:
            if original.width * original.height > MAX_PIXELS:
                raise AppError("图片尺寸过大。请分图后重试。")
            if getattr(original, "n_frames", 1) != 1:
                raise AppError("请使用单帧截图。")
            image = ImageOps.exif_transpose(original).convert("RGBA")
            white = Image.new("RGB", image.size, "white")
            white.paste(image, mask=image.getchannel("A"))
            return white
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as error:
        raise AppError("图片无法解码。请替换为有效的 PNG、JPEG 或 WebP。") from error


def encode_png(image):
    output = io.BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


def crop_image(content, box):
    box = object_value(box, "裁图范围")
    image = decoded_image(content)
    x = integer(box.get("x"), "裁图 X", 0, image.width - 1)
    y = integer(box.get("y"), "裁图 Y", 0, image.height - 1)
    width = integer(box.get("width"), "裁图宽度", 1, image.width - x)
    height = integer(box.get("height"), "裁图高度", 1, image.height - y)
    if (width, height) == image.size:
        raise AppError("请选择小于原图的图表区域。")
    crop = image.crop((x, y, x + width, y + height))
    return width, height, encode_png(crop)


def radio_result(material, stem, options, selected, correct, complete, *, assess):
    location = "右栏" if material else "题干左侧"
    feedback = "绿色答对标记" if correct == selected else "红色答错标记"
    evidence = f"截图{location}有{feedback}，原选 {selected}，唯一整项黄色标记为 {correct}。" if correct else ""
    checks = []
    if not complete:
        checks.append({"note": "请核对题面文字和原题强调的内容。", "resolved": False})
    elif not correct:
        checks.append({"note": "已提取五个选项。请核对原图上的标准答案标记。", "resolved": False})
    data = draft_data({
        "subject": "Verbal", "type": "RC" if material else "CR", "format": "single",
        "front": {"stem": stem, "options": options, "material": material},
        "answer": {"optionId": correct, "kind": "screenshot" if correct else "", "evidence": evidence},
        "review": {"firstChoice": selected, "topic": infer_labels(stem, material)[2]},
        "confirmed": {"answer": bool(correct) and assess}, "checks": checks,
    })
    option_text = "\n".join(f"{item['id']}. {item['text']}" for item in options)
    raw = "\n\n".join(part for part in (material, stem, option_text, evidence) if part)
    verified = frozenset({0}) if assess and complete else frozenset()
    return Recognition(raw, [data], verified if correct else frozenset(), verified)


def recognize(content, subject, *, assess_automatic=False):
    image = decoded_image(content)
    binary = os.environ.get("TESSERACT_CMD") or shutil.which("tesseract")
    if not binary:
        raise AppError("找不到 Tesseract。安装后可重试，或在导入页手动建立草稿。")
    deadline = time.monotonic() + OCR_TIMEOUT

    def read_tsv(crop):
        return read_ocr(binary, crop, deadline, tsv=True)

    if subject in ("", "Verbal"):
        split = split_reading(image, read_tsv)
        if split:
            return radio_result(*split, assess=assess_automatic)

    raw = read_ocr(binary, image, deadline).strip()
    parsed = parse_ocr(raw, subject)
    if not assess_automatic or not raw:
        return Recognition(raw, parsed)

    if (len(parsed) == 1 and parsed[0]["type"] == "CR" and parsed[0]["format"] == "single"
            and not parsed[0]["front"]["options"] and not parsed[0]["expectsFigure"]
            and not EMPHASIS.search(raw)):
        question = radio_question(image, text_mask(image), read_tsv)
        if question and question[2] and infer_labels(question[0])[1] == "CR":
            return radio_result("", *question, assess=assess_automatic)

    lines = text_lines(read_tsv(image))
    automatic, verified, crops = set(), set(), {}
    material, sections = split_questions(raw)
    markers = [i for i, line in enumerate(lines) if SECTION.fullmatch(group_text([line]))]
    if not markers:
        markers = [-1]
    if len(markers) != len(parsed):
        return Recognition(raw, parsed)
    passage = lines[:markers[0]] if material else []
    for i, (data, section, start, stop) in enumerate(zip(parsed, sections, markers, markers[1:] + [len(lines)])):
        rows = lines[start + 1:stop]
        if " ".join(section.split()) != " ".join(word.text for row in rows for word in row):
            data["checks"] = [{"note": "两次识别的题目文字不一致，请对照原图核实。", "resolved": False}]
            continue
        front_lines, crop = inspect_layout(image, rows, data, read_tsv)
        if crop:
            crops[i] = crop
        issue = check_front(image, data, passage + front_lines, crop)
        if issue:
            data["checks"] = [{"note": issue, "resolved": False}]
        else:
            verified.add(i)
            if data["confirmed"]["answer"]:
                automatic.add(i)
    return Recognition(raw, parsed, frozenset(automatic), frozenset(verified), crops)


def read_ocr(binary, image, deadline, *, tsv=False):
    if time.monotonic() >= deadline:
        raise AppError("本机 OCR 超时。请重试或分图识别。")
    try:
        process = subprocess.run(
            [binary, "stdin", "stdout", "-l", "eng", "--psm", "6", *(["tsv"] if tsv else [])],
            input=encode_png(image),
            capture_output=True,
            check=False,
            timeout=max(.1, deadline - time.monotonic()),
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
    except subprocess.TimeoutExpired as error:
        raise AppError("本机 OCR 超时。请重试或分图识别。") from error
    except OSError as error:
        raise AppError("无法运行 Tesseract。请检查路径和执行权限。") from error
    if process.returncode:
        tail = process.stderr.decode("utf-8", errors="replace").strip().splitlines()
        raise AppError("Tesseract 识别失败。请检查英文语言包 eng。" + (" " + tail[-1][:220] if tail else ""))
    output = process.stdout.decode("utf-8", errors="replace")
    return output if tsv else output[:100_000]


def verify_feedback(image, rows, visible, data):
    answer = data["answer"]
    key = answer["optionId"]
    if not key:
        return
    matching = [row for row in rows if group_text([row]) == answer["evidence"]]
    colored = {}
    for row in visible:
        option = OPTION.match(group_text([row]))
        if option:
            colored[option[1] or option[2]] = row_tint(image, row)
    green = [letter for letter, color in colored.items() if color == "green"]
    if (green and green != [key]) or colored.get(key) == "red":
        data["answer"] = {"optionId": "", "kind": "", "evidence": "", "suggestedOptionId": ""}
        data["checks"] = [{"note": "标准答案文字与选项底色不一致，请核对原图。", "resolved": False}]
    elif (len(matching) == 1 and key in colored
          and min(word.confidence for word in matching[0]) >= (60 if green else 80)):
        data["confirmed"]["answer"] = True
    else:
        data["checks"] = [{"note": "截图的标准答案字母辨认不清，请核实。", "resolved": False}]


def inspect_layout(image, rows, data, read_tsv):
    front = data["front"]
    lines = [group_text([row]) for row in rows]
    feedback = next((i for i, text in enumerate(lines) if FEEDBACK.match(text)), len(rows))
    figure = next((i for i, text in enumerate(lines[:feedback]) if FIGURE_START.match(text)), feedback)
    crop = None
    if data["expectsFigure"] and figure + 1 < feedback < len(rows):
        # Never infer a boundary from the chart contents or include the answer strip.
        if FIGURE_START.fullmatch(lines[figure]) and confident(image, [rows[figure + 1]]):
            crop = framed_crop(image, bounds(rows[figure])[3], bounds(rows[feedback])[1], lines[figure + 1])

    visible = rows[:figure]
    verify_feedback(image, rows, visible, data)
    stem_end = next((i for i, text in enumerate(lines[:figure]) if OPTION.match(text)), figure)
    if data["subject"] == "Verbal":
        bold = bold_lines(image, visible[:stem_end])
        front["stem"] = "\n".join(f"**{line}**" if line in bold else line for line in front["stem"].splitlines())
        for row, option in zip((line for line in visible if OPTION.match(group_text([line]))), front["options"]):
            # A very wide gap after the label sometimes hides a short, joined first word.
            _, top, right, bottom = bounds(row)
            if len(row) < 2 or row[1].box[0] - row[0].box[2] <= bottom - top:
                continue
            body = image.crop((row[0].box[2] + 1, top, right, bottom))
            reread = group_text(text_lines(read_tsv(ImageOps.expand(body, border=12, fill="white"))))
            old = option["text"]
            if len(reread) > len(old) and reread.replace(" ", "") == old.replace(" ", ""):
                option["text"] = reread
    if data["subject"] in ("Quant", "DI"):
        for line in visible[:stem_end]:
            for word in line:
                if re.fullmatch(r"[a-zA-Z][?0-9²³]", word.text):
                    exponent = raised_digit(image, word, read_tsv)
                    if exponent:
                        front["stem"] = front["stem"].replace(word.text, word.text[0] + "^" + exponent, 1)
        front["stem"] = typeset_math(front["stem"])
        for option in front["options"]:
            option["text"] = typeset_math(option["text"])
    return visible, crop


NUMBER = r"\d+(?:\.\d+)?"
ATOM = rf"(?:[a-zA-Z]|{NUMBER}(?:/{NUMBER})?)(?:\^\d)?"
EXPRESSION = re.compile(rf"(?<![\w.])[-−]?{ATOM}(?:[ \t]*[=+<>-][ \t]*[-−]?{ATOM})*(?!\w)")


def typeset_math(text):
    """Render simple arithmetic only. Never infer a missing operator from the solution."""
    def render(match):
        expression = match[0]
        if not re.search(r"[/=+<>^]", expression):
            return expression
        expression = expression.replace(" ", "").replace("−", "-")
        expression = re.sub(rf"({NUMBER})/({NUMBER})", r"\\frac{\1}{\2}", expression)
        return r"\(" + expression + r"\)"
    return EXPRESSION.sub(render, text)


def check_front(image, data, lines, crop):
    front = data["front"]
    stem, options = front["stem"], front["options"]
    if data["format"] != "single":
        return "请核实原题的作答方式。"
    if data["type"] == "Data Sufficiency":
        if not re.search(r"\?.+\(1\).+\(2\).+", stem, re.S):
            return "请补齐设问及条件 (1)、(2)。"
    elif not stem or not stem.endswith("?"):
        return "请补齐题干末尾的设问。"
    if [o["id"] for o in options] != list(OPTION_IDS[:5]) or not all(o["text"] for o in options):
        return "请核实原图中的选项及顺序。"
    if sum(bool(OPTION.match(group_text([line]))) for line in lines) != len(options):
        return "识别到重复的选项标记，请核对选项顺序。"
    if len({o["text"] for o in options}) != len(options):
        return "有两个选项文字相同，请核对原图。"
    if data["type"] == "RC" and not front["material"].endswith((".", "!", "?", "”", '"')):
        return "请补齐阅读文章的原文。"
    if data["expectsFigure"] and not crop:
        return "请从原图裁出完整图表，保留标题和单位。"
    if EMPHASIS.search(stem):
        return "请核实原题强调的文字范围。"
    visible = [stem.replace("?", "", 1) if data["type"] == "Data Sufficiency" else stem[:-1],
               *(option["text"] for option in options)]
    for part in visible:
        plain = re.sub(r"\\\(.*?\\\)", "", part)
        if (re.search(r"[\^√÷×≤≥²³=<>]|\d\s*/\s*\d", plain)
                or (data["subject"] in ("DI", "Quant") and re.search(r"\?|\b[a-zA-Z]\d", plain))):
            return "请对照原图核实公式、运算符和上标。"
    if not confident(image, lines):
        return "有文字识别不清或贴近截图边缘，请对照原图核实。"
    return ""


def split_questions(raw):
    markers = list(SECTION.finditer(raw))
    if not markers:
        return "", [raw]
    prefix = raw[:markers[0].start()].strip()
    passage = PASSAGE.search(prefix)
    material = prefix[passage.end():].strip() if passage else ""
    # With a single labeled question, a non-passage header is usually navigation text.
    if len(markers) > 12:
        return "", [raw]
    stops = [marker.start() for marker in markers[1:]] + [len(raw)]
    return material, [raw[marker.end():stop].strip() for marker, stop in zip(markers, stops)]


def extract_front(section):
    stem, options = [], []
    for original in section.splitlines():
        line = DECORATION.sub("", original).strip()
        if FEEDBACK.match(line) or FIGURE_START.match(line):
            break
        option = OPTION.match(line)
        if option:
            option_id = option.group(1) or option.group(2)
            # If OCR repeated a letter, leave the duplicate as visible text for the reviewer to fix.
            if not any(item["id"] == option_id for item in options):
                options.append({"id": option_id, "text": OPTION_FEEDBACK.sub("", option.group(3)).strip()})
                continue
        if options and line:
            options[-1]["text"] += ("\n" if options[-1]["text"] else "") + OPTION_FEEDBACK.sub("", line)
        elif not options:
            stem.append(line)
    return "\n".join(stem).strip()[:20_000], [
        {**option, "text": option["text"][:4_000]} for option in options
    ]


def parse_ocr(raw, subject):
    material, sections = split_questions(raw)
    material = material[:50_000]
    drafts = []
    for section in sections:
        stem, options = extract_front(section)
        marks = ANSWER_MARK.findall(section)
        correct = CORRECT.fullmatch(marks[0]) if len(marks) == 1 else None
        inline, incorrect = [], set()
        for line in section.splitlines():
            if FEEDBACK.match(line) or FIGURE_START.match(line):
                break
            option = OPTION.match(line)
            if option and re.search(r"\s+\(correct(?: answer)?\)\s*$", line, re.I):
                inline.append((option[1] or option[2], line.strip()))
            if option and re.search(r"\s+\(incorrect\)\s*$", line, re.I):
                incorrect.add(option[1] or option[2])
        key, evidence = (correct[1].upper(), correct[0].strip()) if correct else ("", "")
        if inline:
            if len(inline) > 1 or (marks and key != inline[0][0]):
                key, evidence = "", ""
            elif not marks:
                key, evidence = inline[0]
        explanation = EXPLANATION.search(section)
        feedback = section[:explanation.start()] if explanation else section
        selected = SELECTED.search(feedback)
        first = selected[1].upper() if selected else ""
        conflicting = key in incorrect or (key and first and any(
            (verdict.lower() == "correct") != (first == key) for verdict in VERDICT.findall(feedback)
        ))
        if conflicting or ANSWER_CONTINUATION.search(feedback):
            key, evidence = "", ""
        question_type = "Data Sufficiency" if any(re.search(r"statement \(?1\)? alone is sufficient", option["text"], re.I)
                                                  for option in options) else ""
        inferred_subject, inferred_type, topic = infer_labels(stem, material, subject, question_type)
        expects_figure = bool(CHART.search(stem) or any(FIGURE_START.match(line) for line in section.splitlines()))
        note_text = []
        if not raw:
            note_text.append("OCR 未找到文字。请从原图手工录入，或换图重试。")
        elif conflicting:
            note_text.append("标准答案与判分标记不一致，请核对原图反馈。")
        elif not key:
            note_text.append("标准答案标记不唯一，请核对原图反馈。" if marks or inline else "请核实原图的颜色、对勾或官方答案依据。")
        response_format = "single" if options or inferred_subject in ("Quant", "Verbal") else "unknown"
        if re.search(r"\b(?:select|choose)\s+(?:all|two|three)\b", stem, re.I):
            response_format = "multi"
        elif re.search(r"\b(?:each blank|both blanks|each drop-down)\b", stem, re.I):
            response_format = "blanks"
        option_count = max(2, len(options)) if inferred_subject == "DI" and len(options) >= 2 else 5
        drafts.append(draft_data({
            "subject": inferred_subject,
            "type": inferred_type,
            "format": response_format,
            "optionCount": option_count,
            "expectsFigure": expects_figure,
            "front": {"stem": stem, "options": options, "material": material},
            "answer": {
                "optionId": key, "kind": "screenshot" if key else "", "evidence": evidence,
            },
            "review": {
                "topic": topic,
                "firstChoice": first,
                "officialExplanation": section[explanation.end():].strip()[:20_000] if explanation else "",
            },
            "checks": [{"note": text, "resolved": False} for text in note_text],
        }))
    return drafts
