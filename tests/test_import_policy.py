"""Storage and publication rules, isolated from OCR engine variability."""
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from gmat_review.db import AppError, Database
from gmat_review.draft_data import draft_data
from gmat_review.drafts import Drafts
from gmat_review.imports import Imports
from gmat_review.ocr import Recognition


def recognition(answer=None, *, crop=None, options="ABCDE"):
    data = draft_data({
        "format": "single",
        "front": {"stem": "Which day was busiest?",
                  "options": [{"id": key, "text": text}
                              for key, text in zip(options, ("Mon", "Tue", "Wed", "Thu", "Fri"))]},
        "answer": answer or {"optionId": "C", "kind": "screenshot", "evidence": "Correct Answer: C"},
    })
    # The persistence layer must reject invalid data even if an engine mistakenly
    # marks it ready.
    return Recognition("OCR", [data], automatic=frozenset({0}), crops={0: crop} if crop else {})


class ImportPolicy(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, GMAT_OCR_URL=""))
        folder = self.enterContext(tempfile.TemporaryDirectory())
        db = Database(Path(folder) / "policy.sqlite3")
        self.imports = Imports(db)
        self.drafts = Drafts(db)
        self.ocr = self.enterContext(patch("gmat_review.imports.recognize"))

    def upload(self, response, marker, *, color="white"):
        self.ocr.return_value = response
        image = Image.new("RGB", (20, 20), color)
        image.putpixel((19, 19), (marker, 0, 0))
        stream = io.BytesIO()
        image.save(stream, format="PNG")
        key, _ = self.imports.upload("test.png", stream.getvalue())
        return self.imports.info(key)

    def test_uncertain_labels_and_retries(self):
        incomplete = self.upload(recognition(options="ABC"), 1)
        original = incomplete["drafts"][0]
        self.assertEqual(len(original["issues"]), 1)
        self.assertIn("D、E", original["issues"][0])
        self.ocr.return_value = recognition()
        corrected = self.imports.retry(incomplete["id"])["drafts"][0]
        self.assertEqual(corrected["status"], "published")
        self.assertEqual(corrected["id"], original["id"])
        data = self.drafts.get(corrected["id"])["data"]
        self.assertEqual((data["subject"], data["type"], data["review"]["topic"]), ("", "", ""))

    def test_retry_preserves_manual_changes_and_version_check(self):
        item = self.upload(recognition(options="ABC"), 2)
        draft = self.drafts.get(item["drafts"][0]["id"])
        draft["data"]["review"]["originalApproach"] = "I compared weekdays."
        saved = self.drafts.save(draft["id"], draft)
        self.ocr.return_value = recognition()
        self.imports.retry(item["id"])
        self.assertEqual(self.drafts.get(draft["id"])["data"], saved["data"])
        with self.assertRaises(AppError) as stale:
            self.drafts.save(draft["id"], draft)
        self.assertEqual(stale.exception.status, 409)

    def test_derived_answer_stays_in_review(self):
        suggested = self.upload(recognition({"suggestedOptionId": "D"}), 3)
        self.assertIn("尚无判分依据", suggested["drafts"][0]["issues"][0])
        for index, answer in enumerate([
            {"optionId": "D", "kind": "verified_solution", "evidence": "Derived from totals"},
            {"optionId": "D", "kind": "official", "evidence": ""},
            {"optionId": "F", "kind": "screenshot", "evidence": "Correct Answer: F"},
        ], 4):
            with self.subTest(answer=answer):
                self.assertEqual(self.upload(recognition(answer), index)["status"], "review")

    def test_duplicate_uses_cropped_pixels_and_retains_source(self):
        crop = {"x": 0, "y": 0, "width": 10, "height": 10, "alt": "Daily orders"}
        first = self.upload(recognition(crop=crop), 7)
        second = self.upload(recognition(crop=crop), 8)
        self.assertEqual(first["status"], "published")
        self.assertEqual(second["status"], "duplicate")
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(first["drafts"][0]["questionId"], second["drafts"][0]["questionId"])
        changed = self.upload(recognition(crop=crop), 9, color="grey")
        self.assertEqual(changed["status"], "review")
        self.assertIn("重复", changed["drafts"][0]["issues"][0])
        missing = self.upload(recognition(crop={**crop, "width": 100}), 10)
        self.assertIn("图表", missing["drafts"][0]["issues"][0])

    def test_single_changed_option_is_ambiguous(self):
        self.upload(recognition(), 11)
        recapture = recognition()
        recapture.drafts[0]["front"]["options"][0]["text"] = "Sat"
        changed = self.upload(recapture, 12)
        self.assertEqual(changed["status"], "review")
        self.assertIn("重复", changed["drafts"][0]["issues"][0])
