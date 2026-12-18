import re
import unicodedata
from difflib import SequenceMatcher
from string import ascii_uppercase

from .db import AppError


SUBJECTS = ("Quant", "Verbal", "DI")
FORMATS = ("single", "multi", "blanks", "unknown")
ANSWER_KINDS = ("screenshot", "official", "verified_solution")
ERRORS = ("语言理解", "逻辑", "方法", "计算", "信息遗漏", "时间管理", "注意力", "其他")
SELF_TAGS = ("记得答案", "蒙对", "超时", "不会", "能独立讲解")
REVIEW_TEXT = (
    "topic", "source", "difficulty", "officialExplanation", "agentSuggestion",
    "originalApproach", "logic", "quickMethod", "cues", "transfer", "conclusion",
    "evidenceChain", "traps", "locator", "misreading", "dataLocation", "units",
    "calculation", "translation", "vocabulary", "difficultSentences",
)
OPTION_IDS = ascii_uppercase[:12]
FEEDBACK = re.compile(
    r"(?im)^[ \t]*(?:(?:correct|your|selected|official|standard)\s+answer\b"
    r"|(?:official\s+)?(?:explanation|solution)\s*:|(?:correct|incorrect)\s*$)"
)
MARKS = re.compile(r"[✓✔☑✕✖✗✘❌✅❎⭕]")


def object_value(value, name):
    if not isinstance(value, dict):
        raise AppError(f"{name}须为对象。")
    return value


def list_value(value, name, limit=60):
    if not isinstance(value, list) or len(value) > limit:
        raise AppError(f"{name}须为数组，最多 {limit} 项。")
    return value


def string(value, name, limit=20_000):
    if not isinstance(value, str) or len(value) > limit or "\0" in value:
        raise AppError(f"{name}须为文字，最多 {limit} 字。")
    return value.replace("\r\n", "\n").replace("\r", "\n").strip()


def integer(value, name, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise AppError(f"{name}须为 {minimum} 至 {maximum} 之间的整数。")
    return value


def choice(value, values, name, *, blank=False):
    if value not in values and not (blank and value == ""):
        raise AppError(f"{name}的值无效。")
    return value


def boolean(value, name):
    if type(value) is not bool:
        raise AppError(f"{name}须为布尔值。")
    return value


def review_data(raw):
    raw = object_value(raw, "复盘")
    output = {key: string(raw.get(key, ""), key) for key in REVIEW_TEXT}
    output["primaryError"] = choice(raw.get("primaryError", ""), ERRORS, "主要错因", blank=True)
    output["secondaryErrors"] = list(dict.fromkeys(
        choice(error, ERRORS, "次要错因") for error in list_value(raw.get("secondaryErrors", []), "次要错因", 8)
        if error != output["primaryError"]
    ))
    output["firstChoice"] = choice(raw.get("firstChoice", ""), tuple(OPTION_IDS), "首次选择", blank=True)
    seconds = raw.get("firstTimeSeconds")
    output["firstTimeSeconds"] = None if seconds is None else integer(seconds, "首次用时", 0, 86_400)
    return output


def figure_data(raw):
    raw = object_value(raw, "图表")
    kind = choice(raw.get("kind"), ("image", "table"), "图表类型")
    if kind == "image":
        return {
            "kind": kind,
            "assetId": string(raw.get("assetId", ""), "图表 ID", 80),
            "alt": string(raw.get("alt", ""), "题图说明", 500),
        }
    headers = [
        string(value, "表头", 500) for value in list_value(raw.get("headers", []), "表头", 24)
    ]
    rows = [
        [string(value, "表格值", 500) for value in list_value(row, "表格行", 24)]
        for row in list_value(raw.get("rows", []), "表格行", 180)
    ]
    return {"kind": kind, "title": string(raw.get("title", ""), "表格标题", 500), "headers": headers, "rows": rows}


def draft_data(raw):
    raw = object_value(raw, "草稿")
    front = object_value(raw.get("front", {}), "题面")
    answer = object_value(raw.get("answer", {}), "答案")
    confirmed = object_value(raw.get("confirmed", {}), "核对状态")
    options = []
    for option in list_value(front.get("options", []), "选项", 12):
        option = object_value(option, "选项")
        options.append({
            "id": choice(option.get("id"), tuple(OPTION_IDS), "选项 ID"),
            "text": string(option.get("text", ""), "选项正文", 4_000),
        })
    if len({option["id"] for option in options}) != len(options):
        raise AppError("同一题的选项 ID 须唯一。")
    checks = []
    for item in list_value(raw.get("checks", []), "待核对项", 30):
        item = object_value(item, "待核对项")
        note = string(item.get("note", ""), "核对事项", 500)
        if note:
            checks.append({"note": note, "resolved": boolean(item.get("resolved", False), "核对事项状态")})
    return {
        "subject": choice(raw.get("subject", ""), SUBJECTS, "科目", blank=True),
        "type": string(raw.get("type", ""), "题型", 80),
        "format": choice(raw.get("format", "unknown"), FORMATS, "作答方式"),
        "optionCount": integer(raw.get("optionCount", 5), "预期选项数", 2, 12),
        "expectsFigure": boolean(raw.get("expectsFigure", False), "需要图表"),
        "front": {
            "stem": string(front.get("stem", ""), "题干"),
            "options": options,
            "material": string(front.get("material", ""), "共用材料", 50_000),
            "figures": [figure_data(item) for item in list_value(front.get("figures", []), "图表", 12)],
        },
        "answer": {
            "optionId": choice(answer.get("optionId", ""), tuple(OPTION_IDS), "标准答案", blank=True),
            "kind": choice(answer.get("kind", ""), ANSWER_KINDS, "答案来源", blank=True),
            "evidence": string(answer.get("evidence", ""), "答案依据"),
            "suggestedOptionId": choice(answer.get("suggestedOptionId", ""), tuple(OPTION_IDS), "建议答案", blank=True),
        },
        "review": review_data(raw.get("review", {})),
        "confirmed": {
            "front": boolean(confirmed.get("front", False), "题面已核对"),
            "answer": boolean(confirmed.get("answer", False), "答案已核对"),
        },
        "checks": checks,
    }


def blank_draft(subject=""):
    return draft_data({"subject": subject, "format": "single" if subject in ("Quant", "Verbal") else "unknown"})


def front_issues(data):
    front = data["front"]
    ids = [item["id"] for item in front["options"]]
    issues = []
    if data["format"] in ("multi", "blanks"):
        issues.append("目前只支持单选题，多选和多空已保留为草稿。")
    if not front["stem"]:
        issues.append("请补齐英文题干。")
    if data["format"] == "unknown":
        issues.append("请核实原题是否只需选择一个答案。")
    expected = 5 if data["subject"] in ("Quant", "Verbal") else data["optionCount"]
    present = {item["id"] for item in front["options"] if item["text"]}
    missing = [key for key in OPTION_IDS[:expected] if key not in present]
    if missing:
        issues.append("请补齐选项 " + "、".join(missing) + " 的原文。")
    elif ids != list(OPTION_IDS[:expected]):
        issues.append(f"请用原图核实 {expected} 个选项的字母与顺序。")
    if data["type"].casefold() == "rc" and not front["material"]:
        issues.append("RC 须提供供该题阅读的完整文章。")
    if data["expectsFigure"] and not front["figures"]:
        issues.append("这道题需要图表。请添加纯题面裁图或转录表格。")
    visible = [front["stem"], front["material"], *(item["text"] for item in front["options"])]
    for item in front["figures"]:
        if item["kind"] == "image":
            if not item["assetId"] or not item["alt"]:
                issues.append("裁图须提供不含答题提示的图表说明。")
            visible.append(item["alt"])
        else:
            headers, rows = item["headers"], item["rows"]
            if not headers or any(not header for header in headers) or not rows or any(len(row) != len(headers) for row in rows):
                issues.append("表格须有完整表头，且每行与表头列数相同。")
            visible.extend([item["title"], *headers, *(cell for row in rows for cell in row)])
    if any(FEEDBACK.search(text) or MARKS.search(text) for text in visible):
        issues.append("正面有疑似答案反馈或勾叉标记，请核对并清除。")
    answer = data["answer"]
    incomplete = answer["optionId"] not in ids or not answer["kind"] or not answer["evidence"]
    if incomplete and answer["suggestedOptionId"]:
        issues.append(f"建议选项 {answer['suggestedOptionId']} 尚无判分依据。请补充原图反馈或官方答案。")
    issues.extend(item["note"] for item in data["checks"] if not item["resolved"])
    if incomplete:
        issues.append("请核实标准答案并补充原图反馈或官方依据。")
    if not data["confirmed"]["front"]:
        issues.append("请对照原图核实题面。")
    if not data["confirmed"]["answer"]:
        issues.append("请独立核实标准答案。")
    return list(dict.fromkeys(issues))


def normalized(text):
    text = unicodedata.normalize("NFKC", text).casefold()
    text = text.translate(str.maketrans({"’": "'", "‘": "'", "“": '"', "”": '"', "−": "-", "–": "-", "—": "-"}))
    text = text.replace("**", "").replace(r"\(", "").replace(r"\)", "").replace(r"\[", "").replace(r"\]", "")
    return " ".join(text.split())


def compare_fronts(left, right):
    """Find likely rescreenshots for review while leaving publication decisions to the learner."""
    if not left["stem"] or len(left["options"]) < 2 or len(left["options"]) != len(right["options"]):
        return 0
    stem_a, stem_b = normalized(left["stem"]), normalized(right["stem"])
    opts_a = [normalized(item["text"]) for item in left["options"]]
    opts_b = [normalized(item["text"]) for item in right["options"]]
    material_a, material_b = normalized(left["material"]), normalized(right["material"])
    # Rescreenshots may shuffle the choices. Flag them for comparison, but
    # only the strict, order-sensitive comparison can allow auto-linking.
    if stem_a == stem_b and material_a == material_b and sorted(opts_a) == sorted(opts_b):
        return 1
    # Keep small numeric or formula changes visible to the reviewer.
    matcher = SequenceMatcher(None, stem_a, stem_b)
    if matcher.quick_ratio() < .85:
        return 0
    ratio = matcher.ratio()
    if ratio < .85:
        return 0
    options = sum(SequenceMatcher(None, a, b).ratio() for a, b in zip(opts_a, opts_b)) / len(opts_a)
    if options < .85 and not (stem_a == stem_b and len(opts_a) >= 5
                               and sum(a != b for a, b in zip(opts_a, opts_b)) == 1):
        return 0
    if material_a or material_b:
        if not material_a or not material_b or SequenceMatcher(None, material_a, material_b).ratio() < .9:
            return 0
    return round((ratio + options) / 2, 3)
