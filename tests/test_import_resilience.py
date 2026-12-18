"""Regression cases for ambiguous OCR and isolated jobs in the import queue."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw

from gmat_review.db import Database, EXAMPLES
from gmat_review.drafts import Drafts
from gmat_review.external import enrich
from gmat_review.imports import Imports
from gmat_review.ocr import Recognition, decoded_image, encode_png, parse_ocr, recognize
from gmat_review.ocr_layout import marked_answer


QUESTION = """Which day was busiest?
A. Monday
B. Tuesday
C. Wednesday
D. Thursday
E. Friday
"""


class ImportResilience(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, GMAT_OCR_URL=""))
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.imports = Imports(Database(self.folder / "review.sqlite3"))

    def test_bad_subquestion_rolls_back_only_its_screenshot_and_releases_job(self):
        first = (EXAMPLES / "Verbal/city-gardens.webp").read_bytes()
        (self.folder / "a.webp").write_bytes(first)
        (self.folder / "b.png").write_bytes((EXAMPLES / "Quant/fractions.png").read_bytes())
        reading = recognize(first, "", assess_automatic=True)
        self.assertEqual(reading.automatic, {0, 1})
        # Simulate an oversized field produced after the original OCR parse.
        reading.drafts[1]["front"]["options"][0]["text"] = "x" * 4001
        with patch("gmat_review.imports.recognize", side_effect=lambda content, *a, **kw:
                   reading if content == first else recognize(content, *a, **kw)):
            bad, good = self.imports.scan(self.folder)["items"]
        self.assertEqual((bad["status"], bad["canRetry"], bad["drafts"]), ("failed", True, []))
        self.assertIn("4000", bad["error"])
        self.assertEqual(self.imports.info(bad["id"])["rawText"], reading.raw_text)
        self.assertEqual(good["status"], "published")
        with self.imports.db.connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM questions").fetchone()[0], 1)
        recovered = self.imports.retry(bad["id"])
        self.assertEqual((recovered["status"], len(recovered["drafts"]), recovered["error"]), ("published", 2, ""))
        self.assertEqual(self.imports.upload("again.webp", first), (bad["id"], True))

    def test_invalid_engine_output_remains_retryable(self):
        source = (EXAMPLES / "Quant/fractions.png").read_bytes()
        with patch("gmat_review.ocr.read_ocr", return_value="level\ttext\n5\tfragment"):
            key, _ = self.imports.upload("image.png", source, "Quant")
        failed = self.imports.info(key)
        self.assertEqual((failed["status"], failed["canRetry"]), ("failed", True))
        self.assertEqual(self.imports.raw_file(key, failed["sha256"])[1], source)

    def test_permuted_choices_require_comparison_even_when_answer_letter_matches(self):
        picture = (EXAMPLES / "Verbal/express-bus.jpg").read_bytes()
        recapture = encode_png(decoded_image(picture))
        result = recognize(picture, "", assess_automatic=True)
        with patch("gmat_review.imports.recognize", return_value=result):
            first, _ = self.imports.upload("first.jpg", picture)
            options = result.drafts[0]["front"]["options"]
            for option, text in zip(options, [o["text"] for o in reversed(options)]):
                option["text"] = text
            second, _ = self.imports.upload("recapture.png", recapture)
        self.assertEqual(self.imports.info(first)["status"], "published")
        item = self.imports.info(second)
        self.assertEqual(item["status"], "review")
        self.assertIn("疑似重复", item["drafts"][0]["issues"][0])
        match, = Drafts(self.imports.db).get(item["drafts"][0]["id"])["matches"]
        self.assertEqual(match["differences"], ["optionOrder"])
        self.assertFalse(match["exact"])

    def test_contradictory_or_wrapped_answer_is_not_a_key(self):
        answer = "Correct answer: A"
        for source in (
            QUESTION.replace("Monday", "Monday (incorrect)") + answer,
            QUESTION + answer + "\nYour answer: A\nIncorrect",
            QUESTION + answer + "\nYour answer: B\nCorrect",
            QUESTION + answer + "\nand C",
        ):
            with self.subTest(source=source):
                draft, = parse_ocr(source, "")
                self.assertFalse(draft["answer"]["optionId"])
                self.assertEqual(len(draft["checks"]), 1)
        valid, = parse_ocr(QUESTION + answer + "\nYour answer: B\nIncorrect", "")
        self.assertEqual(valid["answer"]["optionId"], "A")

    def test_highlight_and_plain_colored_badge_are_not_grading_evidence(self):
        image = Image.new("RGB", (300, 230), "white")
        boxes = [(52, 60 + i * 30, 240, 80 + i * 30) for i in range(5)]
        draw = ImageDraw.Draw(image)
        draw.rectangle(boxes[1], fill="yellow")
        for color, selected in (("#3bac65", "B"), ("#d54761", "D")):
            draw.ellipse((14, 20, 35, 41), fill=color)
            self.assertFalse(marked_answer(image, (40, 20, 260, 40), boxes, selected, 20))
        draw.line((19, 25, 30, 36), fill="white", width=3)
        draw.line((19, 36, 30, 25), fill="white", width=3)
        self.assertEqual(marked_answer(image, (40, 20, 260, 40), boxes, "D", 20), "B")

    def test_missing_answer_alone_never_sends_a_screenshot(self):
        ready = Recognition(QUESTION, parse_ocr(QUESTION, ""), verified_fronts={0})
        with patch.dict(os.environ, GMAT_OCR_URL="https://example.invalid/ocr"), \
                patch("gmat_review.external.read_external") as send:
            self.assertIs(enrich(b"sample", ready), ready)
            send.assert_not_called()
