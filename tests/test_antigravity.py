"""Provider boundary tests. No CLI authentication, network or personal database."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from gmat_review import antigravity as agy
from gmat_review.ai_reviews import AIReviews
from gmat_review.db import Database, EXAMPLES, dumps
from gmat_review.drafts import Drafts
from gmat_review.external import enrich
from gmat_review.imports import Imports
from gmat_review.ocr import Recognition, parse_ocr


class Adapter(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, GMAT_OCR_URL="", GMAT_AGY_BIN=sys.executable))
        self.run = self.enterContext(patch.object(agy, "run"))
        self.picture = (EXAMPLES / "Quant/fractions.png").read_bytes()

    def test_startup_error_is_scoped_and_redacted(self):
        log = Path(self.enterContext(tempfile.TemporaryDirectory())) / "cli.log"
        self.assertIn("额度", agy._failure(b"HTTP 429", log))
        log.write_text("fetch_config failed: context deadline exceeded; falling back", encoding="utf-8")
        self.assertIn("登录", agy._failure(b"unauthenticated", log))
        self.assertNotIn("超时", agy._failure(b"", log))
        self.assertIn("未能创建会话", agy._failure(b"backend returned an empty conversation id"))
        log.write_text("failed to create conversation: PRIVATE_ID database was initialized by another opener",
                       encoding="utf-8")
        error = agy._failure(b"PRIVATE_OUTPUT", log)
        self.assertIn("会话存储初始化冲突", error)
        self.assertNotIn("PRIVATE", error)

    def test_cli_status_and_validation(self):
        observed = {"correctOptionId": "B", "quickMethod": "先平方", "logic": "负数平方为正",
                    "traps": "别漏最后一项", "calculation": "9/16 + 1/16 = 5/8"}
        self.assertEqual(agy.decode(dumps({"status": "SUCCESS", "structured_output": observed})), observed)
        self.assertEqual(agy.decode(dumps({"status": "success", "response": dumps(observed)})), observed)
        for invalid in ["", "wrong", "[]", '{"status":"FAILURE","response":"{}"}']:
            with self.assertRaises(agy.GenerationError):
                agy.decode(invalid)
        question = {"type": "Problem Solving", "subject": "Quant", "correctOptionId": "B"}
        self.run.return_value = dict(observed, officialExplanation="untrusted", originalApproach="invented")
        self.assertEqual(agy.explain(question, []), {k: v for k, v in observed.items() if k != "correctOptionId"})
        for changes in [{"correctOptionId": "A"}, {"logic": ["bad"]}, {"traps": ""}]:
            self.run.return_value = {**observed, **changes}
            with self.assertRaises(agy.GenerationError):
                agy.explain(question, [])

    def test_supplement_is_opt_in_and_cannot_provide_verified_evidence(self):
        local = Recognition("If x", parse_ocr("If x", "Quant"))
        self.assertIs(enrich(self.picture, local), local)
        for item in [Recognition("", local.drafts, verified_fronts={0}),
                     Recognition("", local.drafts, automatic={0}), Recognition("", local.drafts * 2),
                     Recognition("", parse_ocr("Select all that apply", "DI"))]:
            self.assertIs(enrich(self.picture, item, use_antigravity=True), item)
        self.run.assert_not_called()
        self.run.return_value = {"stem": "If x = -3/4, what is the value of x² + 1/16?",
                                 "subject": "Quant", "type": "Problem Solving", "single": True,
                                 "options": ["1/2", "5/8", "3/4", "9/16", "1"],
                                 "suggestedOptionId": "B", "optionId": "B", "kind": "official"}
        supplemented = enrich(self.picture, local, use_antigravity=True)
        self.assertFalse(supplemented.automatic)
        draft, = supplemented.drafts
        self.assertEqual(draft["answer"]["suggestedOptionId"], "B")
        self.assertFalse(draft["answer"]["optionId"])
        self.assertFalse(draft["confirmed"]["front"])
        self.assertIn("Antigravity", draft["checks"][0]["note"])
        self.assertEqual(len(draft["front"]["options"]), 5)
        self.assertFalse(local.drafts[0]["front"]["options"])

    def test_outage_keeps_the_local_draft_and_protects_edited_retries(self):
        db = Database(Path(self.enterContext(tempfile.TemporaryDirectory())) / "db")
        AIReviews(db).settings({"enabled": True})
        imports = Imports(db)
        drafts = Drafts(db)
        self.run.side_effect = agy.GenerationError("登录已过期")
        local = Recognition("If x", parse_ocr("If x", "Quant"))
        with patch("gmat_review.imports.recognize", return_value=local):
            key, _ = imports.upload("fractions.png", self.picture)
            info = imports.info(key)
            self.assertEqual(info["status"], "review")
            self.assertIn("登录已过期", info["engine"])
            draft = drafts.get(info["drafts"][0]["id"])
            self.assertEqual(draft["data"]["front"]["stem"], "If x")
            draft["data"]["front"]["stem"] = "Manually corrected"
            drafts.save(draft["id"], {"version": draft["version"], "data": draft["data"]})
            imports.retry(key)
            self.run.assert_called_once()
            self.assertEqual(drafts.get(draft["id"])["data"]["front"]["stem"], "Manually corrected")

    def test_chart_uses_only_approved_crop(self):
        db = Database(Path(self.enterContext(tempfile.TemporaryDirectory())) / "db")
        ai = AIReviews(db)
        ai.settings({"enabled": True})
        picture = (EXAMPLES / "DI/warehouse-chart.png").read_bytes()
        imports = Imports(db)
        key, _ = imports.upload("warehouse-chart.png", picture)
        self.assertEqual(imports.info(key)["status"], "published")
        self.run.assert_not_called()
        self.run.return_value = {}
        self.assertTrue(ai.process_next())
        files = dict(self.run.call_args.args[2])
        self.assertEqual(set(files), {"question.json", "figure-1.png"})
        self.assertNotEqual(files["figure-1.png"], picture)
        self.assertNotIn(b"warehouse-chart.png", files["question.json"])
        self.assertNotIn(b"assetId", files["question.json"])
