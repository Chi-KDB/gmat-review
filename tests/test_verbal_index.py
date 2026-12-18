import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from gmat_review.cards import Cards
from gmat_review.db import Database, dumps, new_id
from gmat_review.verbal_index import build_index


class VerbalIndex(unittest.TestCase):
    def setUp(self):
        self.notes = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = Database(self.notes / "study.sqlite3")
        self.cards = Cards(self.db)
        self.target = self.notes / "study.verbal.json"
        self.stem = "A survey covered three districts. " * 10 + "What is assumed?"
        self.qid = new_id("q")
        self.sample = new_id("q")
        self.quant = new_id("q")
        front = dumps({"stem": self.stem, "options": [], "figures": []})
        review = dumps({"topic": "", "source": "", "primaryError": "", "secondaryErrors": []})
        with self.db.connect(write=True) as conn:
            for qid, subject, sample in [(self.qid, "Verbal", 0), (self.sample, "Verbal", 1), (self.quant, "Quant", 0)]:
                conn.execute("""
                    INSERT INTO questions(id, sample, subject, type, front_json, review_json,
                                          answer_json, created_at, updated_at)
                    VALUES (?, ?, ?, '', ?, ?, '{}', '', '')
                """, (qid, sample, subject, front, review))
                (self.notes / f"{qid}.md").write_text(
                    f'---\n网页题库ID: "{qid}"\n逻辑机制: 样本偏差\n个人错因: 私人记录\n---\n逻辑机制: 其他\n',
                    encoding="utf-8")

    def test_only_searchable_personal_verbal_receives_the_tag(self):
        before = self.db.path.read_bytes()
        (self.notes / "history.md").write_text('---\n网页题库ID: ""\n逻辑机制: 时间顺序\n---\n', encoding="utf-8")
        self.assertEqual(build_index(self.db.path, self.notes)["indexed"], 1)
        self.assertEqual(self.db.path.read_bytes(), before)
        self.assertEqual(json.loads(self.target.read_text(encoding="utf-8")), {
            self.qid: {"stemHash": hashlib.sha256(self.stem.encode()).hexdigest(), "mechanism": "样本偏差"}
        })
        items = self.cards.library("personal", searchable=True)
        self.assertEqual([(i["id"], i["mechanism"]) for i in items if "mechanism" in i], [(self.qid, "样本偏差")])
        for result in (self.cards.library("sample", searchable=True), self.cards.library("personal", include_activity=True),
                       self.cards.dashboard("personal"), self.cards.queue("personal"), self.cards.front(self.qid)):
            self.assertNotIn("mechanism", str(result))
        with self.db.connect(write=True) as conn:
            conn.execute("UPDATE questions SET front_json = json_set(front_json, '$.stem', ?) WHERE id = ?",
                         (self.stem + " Revised.", self.qid))
        self.assertNotIn("mechanism", str(self.cards.library("personal", searchable=True)))

    def test_invalid_or_missing_index_has_no_effect(self):
        expected = self.cards.library("personal", searchable=True)
        build_index(self.db.path, self.notes)
        data = json.loads(self.target.read_text(encoding="utf-8"))
        data[self.qid]["mechanism"] = ["unexpected"]
        for bad in ("{", "[]", "null", dumps(data), dumps({self.qid: 5})):
            self.target.write_text(bad, encoding="utf-8")
            self.assertEqual(self.cards.library("personal", searchable=True), expected)

    def test_invalid_input_does_not_replace_existing_index(self):
        build_index(self.db.path, self.notes)
        before = self.target.read_bytes()
        missing = self.notes / "missing.sqlite3"
        with self.assertRaises(sqlite3.Error):
            build_index(missing, self.notes)
        self.assertFalse(missing.exists())
        self.assertEqual(self.target.read_bytes(), before)
        for label in ("共同原因", "A", "样本偏差\n逻辑机制: 共同原因"):
            (self.notes / "duplicate.md").write_text(
                f"---\n网页题库ID: {self.qid}\n逻辑机制: {label}\n---\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                build_index(self.db.path, self.notes)
            self.assertEqual(self.target.read_bytes(), before)
