import json
import os
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from gmat_review.cards import Cards
from gmat_review.db import AppError, Database
from gmat_review.draft_data import draft_data
from gmat_review.external import enrich
from gmat_review.imports import Imports, save_recognition
from gmat_review.ocr import Recognition


def example():
    return draft_data({
        "subject": "Verbal", "type": "RC", "format": "single",
        "front": {"stem": "What is the main idea of the passage?", "material": "A long article about music.",
                  "options": [{"id": x, "text": "Option " + x} for x in "ABCDE"]},
        "answer": {"optionId": "B", "kind": "official", "evidence": "Example key, Q2"},
        "review": {"officialExplanation": "Visible after grading."},
    })


class Study(unittest.TestCase):
    def test_library_classifies_the_full_prompt_without_answers(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        db = Database(Path(directory) / "study.sqlite3")
        card = example()
        stem = "Several survey groups had different response rates. " * 8 + "What is the author's main point?"
        card["front"]["stem"] = stem
        key, _ = Imports(db)._enqueue_image("reading.png", b"example", "", False)
        with db.connect(write=True) as conn:
            save_recognition(conn, key, Recognition("test", [card], automatic={0}))
        cards = Cards(db)
        self.assertEqual(cards.library("personal")[0]["stem"], stem[:280])
        self.assertEqual(cards.library("personal", include_activity=True)[0]["stem"], stem[:280])
        item, = cards.library("personal", searchable=True)
        self.assertEqual(item["stem"], stem)
        self.assertNotIn("grading", str(item))
        self.assertNotIn("Example key", str(item))

    def test_projection_and_deferred_status(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        db = Database(Path(directory) / "data.sqlite3")
        cards = Cards(db)
        imports = Imports(db)
        key, _ = imports._enqueue_image("reading.png", b"sample", "", False)
        with db.connect(write=True) as conn:
            save_recognition(conn, key, Recognition("test", [example()], automatic={0}))
        key, _ = imports._enqueue_image("multi.png", b"deferred", "", False)
        with db.connect(write=True) as conn:
            save_recognition(conn, key, Recognition("test", [draft_data({"format": "multi"})]))
        home = cards.dashboard("personal")
        self.assertEqual(home["pendingCount"], 0)
        new, = home["candidates"]
        self.assertEqual(new["history"], [])
        self.assertIsNone(new["last"])
        row, = cards.library("personal", searchable=True)
        self.assertIn("music", row["searchText"])
        self.assertNotIn("grading", row["searchText"])
        self.assertEqual(cards.queue("personal", include_subjects=True)["subjects"], {row["id"]: "Verbal"})
        with self.assertRaises(AppError):
            cards.explanation(row["id"])
        # Even tied timestamps must replay in submission order, including after a tag edit.
        with patch("gmat_review.cards.stamp", return_value="2026-12-14T08:04:03.123+00:00"):
            for n in range(2):
                result = cards.submit(row["id"], {
                    "attemptId": f"example-id-{n}", "optionId": "AB"[n], "elapsedMs": 9000 + n,
                })
        self.assertEqual([r["elapsedMs"] for r in result["history"]], [9001, 9000])
        cards.rate("example-id-1", {"tags": ["蒙对"]})
        self.assertIn("grading", cards.explanation(row["id"])["officialExplanation"])
        candidate, = cards.dashboard("personal")["candidates"]
        self.assertEqual(set(candidate), {"id", "subject", "type", "last", "history"})
        recent = candidate["last"]
        self.assertEqual(recent["tags"], ["蒙对"])
        history = cards.library("personal", include_activity=True)[0]["history"]
        self.assertEqual(candidate["history"], history)
        for record in history:
            self.assertEqual(set(record), {"correct", "elapsedMs", "submittedAt", "tags"})
        self.assertEqual(history[0], recent)
        self.assertEqual(len(history), 2)
        self.assertFalse(history[1]["correct"])
        cards.rate("example-id-0", {"tags": ["不会"]})
        updated, = cards.dashboard("personal")["candidates"]
        self.assertEqual(updated["last"], recent)
        self.assertEqual(updated["history"][1]["tags"], ["不会"])
        self.assertEqual(updated["history"], cards.library("personal", include_activity=True)[0]["history"])
        self.assertEqual(cards.dashboard("sample")["candidates"], [])

    @patch("gmat_review.external.build_opener")
    def test_optional_ocr(self, build):
        partial = Recognition("OCR", [draft_data({"format": "single"})])
        with patch.dict(os.environ, GMAT_OCR_URL=""):
            self.assertIs(enrich(b"sample", partial), partial)
        with patch.dict(os.environ, GMAT_OCR_URL="http://example.invalid"):
            self.assertIs(enrich(b"sample", partial), partial)
        build.assert_not_called()
        with patch.dict(os.environ, GMAT_OCR_URL="https://example.invalid/ocr", GMAT_OCR_TOKEN="example"):
            ready = Recognition("ok", [example()], automatic={0})
            self.assertIs(enrich(b"sample", ready), ready)
            build.assert_not_called()
            send = build.return_value.open
            send.return_value = BytesIO(json.dumps({"data": example()}).encode())
            suggestion = enrich(b"sample", partial)
            request = send.call_args.args[0]
            self.assertEqual(json.loads(request.data), {"contentBase64": "c2FtcGxl"})
            self.assertEqual(request.get_header("Authorization"), "Bearer example")
            self.assertFalse(suggestion.automatic)
            draft, = suggestion.drafts
            self.assertTrue(draft["checks"])
            self.assertEqual(draft["answer"]["suggestedOptionId"], "B")
            self.assertFalse(draft["answer"]["optionId"])
            self.assertEqual(draft["front"], example()["front"])
            self.assertFalse(draft["review"]["officialExplanation"])
            chart = example()
            crop = {"x": 4, "y": 5, "width": 8, "height": 9}
            chart["front"]["figures"] = [{
                "kind": "image", "alt": "Units", "crop": {**crop, "sha256": "untrusted", "importId": "other"},
            }]
            send.return_value = BytesIO(json.dumps({"data": chart}).encode())
            candidate = enrich(b"sample", partial)
            self.assertEqual(candidate.crops[0], {**crop, "alt": "Units"})
            self.assertFalse(candidate.automatic)
            send.side_effect = TimeoutError()
            self.assertIs(enrich(b"sample", partial), partial)
