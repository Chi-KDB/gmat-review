"""Review queue integration using an isolated library and no external calls."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from gmat_review import antigravity
from gmat_review.ai_reviews import AIReviews
from gmat_review.cards import Cards
from gmat_review.db import AppError, Database, EXAMPLES
from gmat_review.drafts import Drafts
from gmat_review.imports import Imports
from gmat_review.ocr import Recognition, decoded_image, encode_png, parse_ocr


# Shortened fixture transcript. Keep OCR variability out of the queue tests.
READING = """Passage:
Ecologists compared native bee visits across seasons in one city.
Question 1
What is the main purpose of the passage?
A. Compare seasonal patterns.
B. List species.
C. Describe flowers.
D. Explain gardening.
E. Count bees nationwide.
Correct answer: A
Your answer: D
Explanation: Compare seasons.
Question 2
Which limitation did the researchers acknowledge?
A. No spring data.
B. One species.
C. One city.
D. No identification.
E. Less than one year.
Correct answer: C
"""


class ReviewQueue(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, GMAT_AGY_BIN=sys.executable, GMAT_OCR_URL=""))
        self.explain = self.enterContext(patch.object(antigravity, "explain", return_value={"logic": "AI"}))
        self.enterContext(patch.object(antigravity, "transcribe", side_effect=AssertionError("unexpected OCR")))
        self.db = Database(Path(folder) / "study.db")
        self.ai, self.cards, self.imports = AIReviews(self.db), Cards(self.db), Imports(self.db)
        self.image = (EXAMPLES / "Verbal/city-gardens.webp").read_bytes()

    def upload(self, *, sample=False, recapture=False):
        data = encode_png(decoded_image(self.image)) if recapture else self.image
        name = "garden.png" if recapture else "garden.webp"
        result = Recognition(READING, parse_ocr(READING, "Verbal"), automatic={0, 1})
        with patch("gmat_review.imports.recognize", return_value=result):
            key, _ = self.imports.upload(name, data, sample=sample)
        return self.imports.info(key)["drafts"]

    def answer(self, draft):
        key = draft["questionId"]
        self.cards.submit(key, {"attemptId": "attempt_" + key, "optionId": "B", "elapsedMs": 1000})
        return key

    def test_opt_in_does_not_send_existing_or_sample_cards(self):
        self.assertFalse(self.ai.settings()["enabled"])
        key = self.answer(self.upload()[0])
        with self.assertRaises(AppError) as error:
            self.ai.card(key, generate=True)
        self.assertEqual(error.exception.status, 409)
        self.ai.settings({"enabled": True})
        self.upload(sample=True, recapture=True)
        self.assertFalse(self.ai.process_next())
        self.explain.assert_not_called()
        self.assertEqual(self.ai.card(key)["status"], "none")
        for _ in range(2):
            self.assertEqual(self.ai.card(key, generate=True)["status"], "queued")
        self.assertTrue(AIReviews(self.db).process_next())
        self.assertFalse(self.ai.process_next())
        self.explain.assert_called_once()

    def test_new_cards_run_once_and_results_stay_hidden_until_graded(self):
        self.ai.settings({"enabled": True})
        drafts = self.upload()
        front = self.cards.front(drafts[0]["questionId"])
        for _ in drafts:
            self.assertTrue(self.ai.process_next())
        self.assertEqual([d["aiStatus"] for d in drafts], ["queued", "queued"])
        repeated = self.upload()
        self.assertEqual([d["id"] for d in repeated], [d["id"] for d in drafts])
        self.assertEqual([d["aiStatus"] for d in repeated], ["ready", "ready"])
        self.assertTrue(all(d["status"] == "duplicate" for d in self.upload(recapture=True)))
        self.assertFalse(self.ai.process_next())
        self.assertEqual(self.explain.call_count, 2)
        self.assertEqual(self.cards.front(front["id"]), front)
        for draft in drafts:
            for generate in (False, True):
                with self.assertRaises(AppError) as error:
                    self.ai.card(draft["questionId"], generate=generate)
                self.assertEqual(error.exception.status, 404)
            self.assertEqual(self.ai.card(self.answer(draft))["review"], {"logic": "AI"})

    def test_refresh_preserves_notes_and_last_good_result(self):
        key = self.answer(self.upload()[0])
        self.ai.settings({"enabled": True})
        saved = self.cards.save_notes(key, {"version": 1, "review": {"logic": "PRIVATE_NOTE"}})
        original = self.cards.explanation(key)
        self.ai.card(key, generate=True)
        self.ai.process_next()
        front = self.cards.front(key)
        self.explain.assert_called_once_with({
            "subject": "Verbal", "type": "RC", "stem": front["stem"], "options": front["options"],
            "material": front["material"]["text"], "figures": [], "correctOptionId": "A",
        }, [])
        self.explain.side_effect = [RuntimeError("SECRET"), {"logic": "retry"}]
        self.ai.card(key, generate=True)
        self.ai.process_next()
        failed = self.ai.card(key)
        self.assertEqual(failed["status"], "failed")
        self.assertNotIn("SECRET", failed["error"])
        self.assertEqual(failed["review"], {"logic": "AI"})
        self.ai.card(key, generate=True)
        self.ai.process_next()
        self.assertEqual(self.ai.card(key)["review"], {"logic": "retry"})
        self.assertEqual(self.cards.notes(key), saved)
        self.assertEqual(self.cards.explanation(key), original)

    def test_disabling_cancels_queued_and_discards_late_results(self):
        self.ai.settings({"enabled": True})
        keys = [self.answer(d) for d in self.upload()]

        def disable(*_):
            self.ai.settings({"enabled": False})
            return {"logic": "late"}

        self.explain.side_effect = disable
        self.ai.process_next()
        self.assertFalse(self.ai.settings()["enabled"])
        self.ai.settings({"enabled": True})
        self.assertFalse(self.ai.process_next())
        for key in keys:
            self.assertEqual(self.ai.card(key)["status"], "failed")
            self.assertIsNone(self.ai.card(key)["review"])

    def test_republishing_invalidates_the_pending_result(self):
        draft = self.upload()[0]
        key = self.answer(draft)
        self.ai.settings({"enabled": True})
        self.ai.card(key, generate=True)
        drafts = Drafts(self.db)

        def revise(*_):
            current = drafts.get(draft["id"])
            current["data"]["front"]["stem"] = "What is the primary purpose of the passage?"
            updated = drafts.save(draft["id"], current)
            drafts.publish(draft["id"], {"version": updated["version"]})
            return {"logic": "obsolete"}

        self.explain.side_effect = revise
        self.ai.process_next()
        self.assertEqual(self.ai.card(key)["status"], "queued")
        self.assertIsNone(self.ai.card(key)["review"])
        self.explain.side_effect = None
        self.ai.process_next()
        self.assertIn("primary purpose", self.explain.call_args.args[0]["stem"])
        self.assertEqual(self.ai.card(key)["review"], {"logic": "AI"})

    def test_an_interrupted_worker_does_not_block_the_next_card(self):
        self.ai.settings({"enabled": True})
        keys = {self.answer(d) for d in self.upload()}
        claimed, _ = self.ai._claim()
        worker = AIReviews(self.db)
        self.assertFalse(worker.process_next())
        with self.db.connect(write=True) as conn:
            conn.execute("UPDATE ai_reviews SET started = 0 WHERE question_id = ?", (claimed,))
        self.assertTrue(worker.process_next())
        self.assertEqual(worker.card(claimed)["status"], "failed")
        self.assertEqual(worker.card((keys - {claimed}).pop())["status"], "ready")
        self.explain.assert_called_once()
