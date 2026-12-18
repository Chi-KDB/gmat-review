import csv
import io
import re
from collections import defaultdict
from dataclasses import dataclass
from statistics import mean, median

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps, ImageStat

from .draft_data import OPTION_IDS


@dataclass(frozen=True)
class Word:
    text: str
    box: tuple[int, int, int, int]
    confidence: float


def text_lines(tsv):
    lines = defaultdict(list)
    for row in csv.DictReader(io.StringIO(tsv), delimiter="\t", quoting=csv.QUOTE_NONE):
        if row["level"] != "5" or not (row["text"] or "").strip():
            continue
        x, y, width, height = (int(row[key]) for key in ("left", "top", "width", "height"))
        key = tuple(row[field] for field in ("block_num", "par_num", "line_num"))
        lines[key].append(Word(row["text"].strip(), (x, y, x + width, y + height), float(row["conf"])))
    return list(lines.values())


def bounds(words):
    return (
        min(word.box[0] for word in words), min(word.box[1] for word in words),
        max(word.box[2] for word in words), max(word.box[3] for word in words),
    )


def paragraphs(lines):
    boxes = [bounds(line) for line in lines]
    if not boxes:
        return [], 1
    line_height = median(bottom - top for _, top, _, bottom in boxes)
    groups = []
    previous_bottom = None
    for line, (_, top, _, bottom) in zip(lines, boxes):
        if previous_bottom is None or top - previous_bottom >= max(6, line_height * .75):
            groups.append([])
        groups[-1].append(line)
        previous_bottom = bottom
    return groups, line_height


def color_mask(image, red, green, blue):
    r, g, b = image.split()
    return ImageChops.multiply(ImageChops.multiply(r.point(red), g.point(green)), b.point(blue))


def yellow_mask(image):
    return color_mask(image, lambda n: 255 if n >= 215 else 0,
                      lambda n: 255 if n >= 175 else 0, lambda n: 255 if n <= 110 else 0)


def marked_fraction(mask, box):
    region = mask.crop(box)
    return region.histogram()[255] / max(1, region.width * region.height)


def group_text(group, highlight=None):
    result = ""
    for line in group:
        parts = []
        emphasized = False
        for word in line:
            marked = highlight is not None and marked_fraction(highlight, word.box) >= .3
            if marked != emphasized:
                if emphasized:
                    parts[-1] += "**"
                parts.append(("**" if marked else "") + word.text)
                emphasized = marked
            else:
                parts.append(word.text)
        if emphasized:
            parts[-1] += "**"
        if result and not result.endswith("-"):
            result += " "
        result += " ".join(parts)
    return result


def high_confidence(lines, *, uncertain_share=0):
    words = [word for line in lines for word in line if any(char.isalnum() for char in word.text)]
    return (
        bool(words) and mean(word.confidence for word in words) >= 90
        and sum(word.confidence < 45 for word in words) <= len(words) * uncertain_share
    )


def confident(image, lines, *, uncertain_share=0):
    return high_confidence(lines, uncertain_share=uncertain_share) and all(
        1 < word.box[0] < word.box[2] < image.width - 1 and 1 < word.box[1] < word.box[3] < image.height - 1
        for line in lines for word in line
    )


def bold_lines(image, lines):
    """Detect whole lines of heavier type by comparing stroke widths at the same scale."""
    weights = []
    for line in lines:
        if len(line) < 4:
            continue
        region = image.crop(bounds(line))
        if not 14 <= region.height <= 80:
            continue
        ink = ImageOps.grayscale(region).point(lambda v: 255 if v < 128 else 0)
        # Eroding thin strokes removes more ink than eroding heavy strokes.
        size = 2 * max(1, round(region.height / 27)) + 1
        interior = ink.filter(ImageFilter.MinFilter(size))
        weight = interior.histogram()[255] / max(1, ink.histogram()[255])
        weights.append((group_text([line]), weight))
    if len(weights) < 3:
        return set()
    typical = median(weight for _, weight in weights)
    return {text for text, weight in weights if weight > max(.26, typical * 1.7)}


def row_tint(image, line):
    """Background color for cross-checking explicit text feedback, never for guessing."""
    r, g, b = ImageStat.Stat(image.crop(bounds(line))).median
    if g - r >= 10 and g - b >= 4:
        return "green"
    if r - g >= 10 and r - b >= 8:
        return "red"
    return ""


def raised_digit(image, word, read_tsv):
    """Resolve a suspected exponent only if an isolated, raised digit is legible."""
    region = image.crop(word.box)
    if region.height < 12 or region.width > 2 * region.height:
        return None
    ink = ImageOps.grayscale(region).point(lambda v: 255 if v < 128 else 0)
    w, h = region.size
    gaps = [x for x in range(w // 3, 3 * w // 4) if not ink.crop((x, 0, x + 1, h)).getbbox()]
    if not gaps:
        return None
    split = gaps[-1] + 1
    base = ink.crop((0, 0, split, h)).getbbox()
    suffix = ink.crop((split, 0, w, h)).getbbox()
    if not base or not suffix or suffix[1] >= base[1] or suffix[3] > .7 * base[3]:
        return None
    l, t, r, b = suffix
    if r - l < 4 or b - t < 7:
        return None
    digit = region.crop((split + l, t, split + r, b))
    enlarged = ImageOps.expand(ImageOps.scale(digit, 4), border=18, fill="white")
    words = [w for line in text_lines(read_tsv(enlarged)) for w in line]
    if len(words) == 1 and words[0].confidence >= 90 and re.fullmatch(r"[0-9]", words[0].text):
        return words[0].text
    return None


def framed_crop(image, start, stop, title):
    """A complete, closed frame must fit between a figure label and the feedback row."""
    if stop - start < 80 or not title or len(title) > 500:
        return None
    region = image.crop((0, start, image.width, stop))
    ink = ImageOps.grayscale(region).point(lambda n: 255 if n < 225 else 0)
    box = ink.getbbox()
    if not box:
        return None
    l, t, r, b = box
    if r - l < 100 or b - t < 75 or min(l, t, image.width - r, region.height - b) < 3:
        return None
    sides = ((l, t, r, t + 1), (l, b - 1, r, b), (l, t, l + 1, b), (r - 1, t, r, b))
    if not all(marked_fraction(ink, side) >= .97 for side in sides):
        return None
    return {"x": l - 2, "y": start + t - 2, "width": r - l + 4,
            "height": b - t + 4, "alt": title}


def radio_selection(image, option_boxes, stem_left, line_height):
    gray = ImageOps.grayscale(image)
    centers, brightness = [], []
    for left, top, _, bottom in option_boxes:
        x = max(0, min(stem_left, int(left - 3 * line_height)))
        right = left - max(2, int(line_height * .35))
        if x >= right:
            return ""
        region = gray.crop((x, top, right, bottom))
        box = region.point(lambda v: 255 if v < 236 else 0).getbbox()
        if not box:
            return ""
        a, b, c, d = box
        if not (.45 * line_height <= c - a <= 1.35 * line_height and .45 * line_height <= d - b <= 1.35 * line_height):
            return ""
        mid_x, mid_y = (a + c) // 2, (b + d) // 2
        centers.append(x + mid_x)
        brightness.append(ImageStat.Stat(region.crop((mid_x - 2, mid_y - 2, mid_x + 3, mid_y + 3))).mean[0])
    if max(centers) - min(centers) > line_height / 2:
        return ""
    brightest = median(brightness)
    selected = [OPTION_IDS[index] for index, value in enumerate(brightness) if value < brightest - 18]
    return selected[0] if brightest >= 232 and len(selected) == 1 else ""


def feedback_icon(mask, line_height, *, cross):
    """Require a visible cross or tick, not just a red or green badge."""
    box = mask.getbbox()
    if not box:
        return False
    mark = mask.crop(box)
    if min(mark.size) < .55 * line_height or max(mark.size) > 1.65 * line_height:
        return False

    def matches(glyph):
        # A coarse grid tolerates different stroke widths and anti-aliasing.
        grid = glyph.resize((5, 5), Image.Resampling.BOX).load()
        if cross:
            return (min(grid[0, 0], grid[4, 0], grid[2, 2], grid[0, 4], grid[4, 4]) >= 45
                    and max(grid[2, 0], grid[2, 4]) < 65)
        return (min(max(grid[0, 1], grid[0, 2]), max(grid[1, 4], grid[2, 4]), grid[4, 0]) >= 45
                and max(grid[0, 0], grid[4, 4], grid[2, 0]) < 65)

    if matches(mark):
        return True
    # A white symbol inside a filled badge is the enclosed negative space.
    filled = ImageOps.expand(mark, border=1)
    ImageDraw.floodfill(filled, (0, 0), 255)
    symbol = ImageOps.invert(filled)
    inner = symbol.getbbox()
    if not inner:
        return False
    glyph = symbol.crop(inner)
    return min(glyph.size) >= .3 * line_height and matches(glyph)


def marked_answer(image, question_box, option_boxes, selected, line_height):
    x, y, _, _ = question_box
    mark_region = image.crop((max(0, x - int(2 * line_height)), max(0, y - 3), x, y + int(line_height) + 3))
    r, g, b = mark_region.split()
    red = ImageChops.multiply(ImageChops.subtract(r, g).point(lambda n: 255 if n >= 55 else 0),
                              ImageChops.subtract(r, b).point(lambda n: 255 if n >= 35 else 0))
    green = ImageChops.multiply(ImageChops.subtract(g, r).point(lambda n: 255 if n >= 45 else 0),
                                ImageChops.subtract(g, b).point(lambda n: 255 if n >= 20 else 0))

    wrong = feedback_icon(red, line_height, cross=True)
    right = feedback_icon(green, line_height, cross=False)
    if not selected or wrong == right:
        return ""
    yellow = yellow_mask(image)
    highlighted = [OPTION_IDS[index] for index, box in enumerate(option_boxes) if marked_fraction(yellow, box) >= .55]
    if len(highlighted) != 1 or (highlighted[0] == selected) != right:
        return ""
    return highlighted[0]


def text_mask(image):
    r, g, b = image.split()
    return ImageChops.lighter(ImageChops.lighter(r, g), b).point(lambda v: 0 if v < 170 else 255)


def radio_question(image, ink, read_tsv):
    """Read an unlettered question with five text groups next to radio controls."""
    lines = text_lines(read_tsv(ink))
    groups, line_height = paragraphs(lines)
    if len(groups) != 6:
        return None
    stem = group_text(groups[0])
    if not stem.endswith("?"):
        return None
    boxes = [bounds([word for line in group for word in line]) for group in groups[1:]]
    question_box = bounds(groups[0][0])
    selected = radio_selection(image, boxes, question_box[0], line_height)
    answer = marked_answer(image, question_box, boxes, selected, line_height)
    options = [{"id": letter, "text": group_text(group)} for letter, group in zip(OPTION_IDS, groups[1:])]
    complete = (
        confident(image, lines)
        and all(len(item["text"].split()) >= 3 for item in options)
        and len({item["text"] for item in options}) == 5
    )
    return stem, options, selected, answer, complete


def split_reading(image, read_tsv):
    """Read a split RC screenshot with a vertical divider and five right-hand answer rows."""
    width, height = image.size
    if width < 640 or width / height < 1.25:
        return None
    ink = text_mask(image)
    projection = ImageOps.invert(ink).resize((width, 1), Image.Resampling.BOX)
    dividers = [x for x in range(2 * width // 5, 3 * width // 5) if projection.getpixel((x, 0)) >= 184]
    if not dividers:
        return None
    divider = min(dividers, key=lambda x: abs(x - width / 2))
    left = min(x for x in dividers if abs(x - divider) <= 12)
    right = max(x for x in dividers if abs(x - divider) <= 12) + 1
    right_region = (right, 0, width, height)
    question = radio_question(image.crop(right_region), ink.crop(right_region), read_tsv)
    if not question:
        return None
    stem, options, selected, answer, complete = question
    if not re.search(r"\b(?:passage|author|highlighted text)\b", stem, re.I):
        return None
    left_region = (0, 0, left, height)
    left_ink = ink.crop(left_region)
    left_lines = text_lines(read_tsv(left_ink))
    if sum(map(len, left_lines)) < 70:
        return None
    left_groups, _ = paragraphs(left_lines)
    highlight = yellow_mask(image.crop(left_region))
    material = "\n\n".join(group_text(group, highlight) for group in left_groups)
    complete = (
        complete and confident(left_ink, left_lines, uncertain_share=.015)
        and material.endswith((".", "!", "?", "”"))
        and (not re.search(r"\bhighlighted text\b", stem, re.I) or "**" in material)
    )
    return material, stem, options, selected, answer, complete
