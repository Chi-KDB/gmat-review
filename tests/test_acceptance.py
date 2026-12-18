import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from PIL import Image, ImageDraw, ImageFont

from gmat_review.db import Database
from gmat_review.server import make_server


EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
SCREENSHOTS = EXAMPLES / "screenshots"
MATH = r"If \(x=-\frac{3}{4}\), what is the value of \(x^2+\frac{1}{16}\)?"
FRONT_KEYS = {"id", "stem", "options", "material", "figures"}


def split_reading_screenshot(correct_mark, answer_index=3):
    """An original question drawn in the same layout as a split review screenshot."""
    image = Image.new("RGB", (1920, 790), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 24)
    draw.line((960, 0, 960, image.height), fill="black", width=2)
    paragraphs = [
        [
            "A research team examined two urban farms that had reduced their water use.",
            "Both farms had purchased new irrigation equipment the previous spring.",
            "The researchers described the equipment as a promising way to save water.",
            "Later that year several neighboring farms purchased the same models.",
        ],
        [
            "Farmers in the region had also changed the timing of their planting.",
            "The farms studied had switched from growing lettuce to growing tomatoes.",
            "Their neighbors continued to grow lettuce and used the new equipment.",
            "The neighbors reported that their water use was similar to the previous year.",
        ],
        [
            "The authors called the initial conclusion a false generalization:",
            "the results from two farms were treated as a prediction for all farms.",
            "Local growing conditions and the type of crop also influenced water use.",
            "A longer study with more farms would be needed to establish the effect.",
        ],
    ]
    for index, paragraph in enumerate(paragraphs):
        for row, line in enumerate(paragraph):
            y = 35 + 155 * index + 29 * row
            if index == 2 and row == 0:
                left = 36 + round(draw.textlength("The authors called the initial conclusion a ", font=font))
                right = 36 + round(draw.textlength(line, font=font))
                draw.rectangle((left, y + 1, right, y + 26), fill="#ffd82a")
            draw.text((36, y), line, font=font, fill="black")
    draw.ellipse((970, 38, 991, 59), fill="#d54761")
    draw.line((975, 43, 986, 54), fill="white", width=3)
    draw.line((975, 54, 986, 43), fill="white", width=3)
    draw.text((998, 35), "According to the passage, which mistake is described in the highlighted text?", font=font, fill="black")
    options = [
        ("The farms are grouped by the types of equipment they bought.", "Their choice of crops is described in a separate paragraph."),
        ("The study assumes that the dry season increased water use.", "It gives the same measurement for every month."),
        ("Local growing conditions are treated as impossible to measure.", "The data are considered unsuitable for a longer study."),
        ("The performance of two farms is treated as typical of all farms.", "Different crops and conditions are overlooked."),
        ("The neighbors are assumed to have changed the time of planting.", "Their use of the equipment is described in the report."),
    ]
    for index, (first, second) in enumerate(options):
        y = 122 + index * 81
        draw.ellipse((1027, y + 15, 1045, y + 33), fill="#f8f8f8", outline="#c9c9c9", width=2)
        if index == 1:
            draw.ellipse((1030, y + 18, 1042, y + 30), fill="#cdcdcd")
        if correct_mark and index == answer_index:
            draw.rectangle((1064, y + 1, 1894, y + 55), fill="#ffff00")
        draw.text((1064, y), first, font=font, fill="black")
        draw.text((1064, y + 28), second, font=font, fill="black")
    png = io.BytesIO()
    image.save(png, format="PNG")
    return png.getvalue()


class Acceptance(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, GMAT_OCR_URL=""))
        self.temp = tempfile.TemporaryDirectory(prefix="gmat-v1-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.db_path = self.root / "review.sqlite3"
        self.server = None
        self.start()
        self.addCleanup(self.stop)

    def start(self):
        self.server = make_server(Database(self.db_path), 0)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def stop(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
            self.worker.join(timeout=2)
            self.server = None

    def request(self, path, method="GET", data=None, status=200):
        binary = json.dumps(data).encode() if data is not None else None
        headers = {"Content-Type": "application/json"} if binary is not None else {}
        request = Request(self.url + path, method=method, data=binary, headers=headers)
        try:
            response = urlopen(request, timeout=50)
        except HTTPError as error:
            response = error
        with response:
            body = response.read()
            self.assertEqual(response.status, status, body[:400])
            return json.loads(body) if response.headers.get_content_type() == "application/json" else body

    def cli(self, *arguments, payload=None):
        proc = subprocess.run(
            [sys.executable, "-m", "gmat_review", "--db", str(self.db_path), *arguments],
            text=True, capture_output=True, input=json.dumps(payload) if payload is not None else None, timeout=70,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def review(self, draft, **edits):
        data = draft["data"]
        data.update(edits)
        data["confirmed"] = {"front": True, "answer": True}
        for check in data["checks"]:
            check["resolved"] = True
        return self.request(f"/api/drafts/{draft['id']}", "PUT", {"version": draft["version"], "data": data})

    def publish(self, draft, **extras):
        return self.request(f"/api/drafts/{draft['id']}/publish", "POST", {"version": draft["version"], **extras})["questionId"]

    def get_draft(self, item, position=0):
        return self.request("/api/drafts/" + item["drafts"][position]["id"])

    def upload(self, content, name, subject=""):
        return self.request("/api/imports/upload", "POST", {
            "name": name, "subject": subject, "contentBase64": base64.b64encode(content).decode(),
        })

    def test_upload_automatically_publishes_complete_questions(self):
        original = split_reading_screenshot(correct_mark=True)
        first = self.upload(original, "split.png")
        self.assertFalse(first["duplicate"])
        self.assertEqual(first["item"]["status"], "published")
        question = first["item"]["drafts"][0]["questionId"]
        front = self.request("/api/cards/" + question + "/front")
        self.assertEqual(set(front), FRONT_KEYS)
        self.assertTrue(front["stem"].startswith("According to the passage"))
        self.assertIn("**false generalization:**", front["material"]["text"])
        self.assertEqual([opt["id"] for opt in front["options"]], list("ABCDE"))
        self.assertIn("two farms is treated", front["options"][3]["text"])
        result = self.request("/api/cards/" + question + "/submit", "POST", {
            "attemptId": "auto-split-answer", "optionId": "D", "elapsedMs": 52000,
        })
        self.assertTrue(result["attempt"]["correct"])
        self.assertEqual(result["review"]["firstChoice"], "B")

        repeated = self.upload(original, "renamed.png")
        self.assertTrue(repeated["duplicate"])
        self.assertEqual(repeated["item"]["drafts"][0]["questionId"], question)
        with Image.open(io.BytesIO(original)) as image:
            reencoded = io.BytesIO()
            image.save(reencoded, format="PNG", compress_level=1)
        reshot = self.upload(reencoded.getvalue(), "reshot.png")
        self.assertTrue(reshot["duplicate"])
        self.assertEqual(reshot["item"]["status"], "duplicate")
        self.assertEqual(reshot["item"]["drafts"][0]["questionId"], question)
        conflict = self.upload(split_reading_screenshot(True, answer_index=2), "conflict.png")
        self.assertEqual(conflict["item"]["status"], "review")
        self.assertEqual(len(conflict["issues"]), 1)
        self.assertIn("重复", conflict["issues"][0])
        match, = self.get_draft(conflict["item"])["matches"]
        self.assertEqual(match["questionId"], question)
        self.assertEqual(match["differences"], [])
        self.assertEqual(match["answer"]["optionId"], "D")
        self.assertTrue(match["answer"]["evidence"])

        no_answer = self.upload(split_reading_screenshot(correct_mark=False), "ambiguous.png")
        self.assertEqual(no_answer["item"]["status"], "review")
        self.assertEqual(len(no_answer["issues"]), 1)
        self.assertIn("答案", no_answer["issues"][0])
        self.assertEqual(no_answer["item"]["drafts"][0]["format"], "single")
        draft = self.get_draft(no_answer["item"])
        self.assertEqual(len(draft["data"]["front"]["options"]), 5)
        self.assertTrue(draft["data"]["confirmed"]["front"])
        self.assertEqual(draft["data"]["answer"]["optionId"], "")
        self.assertEqual(self.request("/api/home")["questionCount"], 1)

        cr = self.upload((SCREENSHOTS / "Verbal/express-bus.jpg").read_bytes(), "bus.jpg")
        self.assertEqual(cr["item"]["status"], "published")
        self.assertEqual(cr["item"]["subject"], "Verbal")
        self.assertEqual(self.get_draft(cr["item"])["data"]["type"], "CR")
        cropped = self.upload((EXAMPLES / "edge-cases/Quant/cropped.png").read_bytes(), "partial.png", "Quant")
        self.assertEqual(cropped["item"]["status"], "review")

    def test_inbox_grading_recovery_and_restart(self):
        root = self.root / "Inbox"
        quant = root / "Quant"
        quant.mkdir(parents=True)
        original = quant / "fractions.png"
        shutil.copy2(SCREENSHOTS / "Quant/fractions.png", original)
        self.assertEqual(self.request("/api/settings", "PUT", {"inbox": str(root)})["inbox"], str(root.resolve()))
        item = self.request("/api/imports/sync", "POST", {})["items"][0]
        self.assertEqual(item["status"], "published")
        draft = self.get_draft(item)
        self.assertIn("value of", draft["sources"][0]["rawText"])
        self.assertEqual(draft["data"]["answer"]["optionId"], "B")
        self.assertEqual(draft["data"]["review"]["firstChoice"], "D")
        self.assertTrue(draft["data"]["confirmed"]["answer"])
        question = draft["questionId"]
        front = self.request("/api/cards/" + question + "/front")
        self.assertEqual(set(front), FRONT_KEYS)
        self.assertEqual(front["stem"], MATH)
        self.assertEqual([opt["id"] for opt in front["options"]], list("ABCDE"))
        self.assertNotIn("Squaring", json.dumps(front))
        self.request("/api/cards/" + question + "/explanation", status=404)
        self.assertEqual(self.request("/api/queue"), {"ids": [question]})
        self.assertEqual(self.request("/api/queue?scope=sample"), {"ids": []})

        submit_path = "/api/cards/" + question + "/submit"
        payload = {"attemptId": "attempt-correct", "optionId": "B", "elapsedMs": 7123}
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: self.request(submit_path, "POST", payload), range(4)))
        self.assertTrue(all(result["attempt"]["correct"] and result["attemptCount"] == 1 for result in results))
        self.assertEqual(results[0]["attempt"]["elapsedMs"], 7123)
        self.assertIn("Squaring", results[0]["review"]["officialExplanation"])
        saved_explanation = self.request("/api/cards/" + question + "/explanation")
        self.assertEqual(saved_explanation["answer"], results[0]["answer"])
        self.assertEqual(saved_explanation["officialExplanation"], results[0]["review"]["officialExplanation"])
        self.request(submit_path, "POST", {**payload, "optionId": "A"}, 409)
        wrong = self.request(submit_path, "POST", {"attemptId": "attempt-wrong", "optionId": "D", "elapsedMs": 14800})
        self.assertFalse(wrong["attempt"]["correct"])
        self.assertEqual(wrong["answer"]["optionId"], "B")
        self.assertEqual(self.request("/api/attempts/attempt-wrong", "PATCH", {"tags": ["超时"]})["tags"], ["超时"])
        self.request("/api/cards/" + question + "/notes", "PUT", {
            "version": wrong["reviewVersion"], "review": {"primaryError": "计算", "originalApproach": "漏加 1/16"},
        })

        renamed = quant / "renamed.png"
        original.rename(renamed)
        again = self.request("/api/imports/sync", "POST", {})
        self.assertEqual([(row["id"], row["status"]) for row in again["items"]], [(item["id"], "duplicate")])
        # A formatting change on the saved question must prevent automatic linking,
        # even when its original OCR agrees with a second screenshot.
        draft["data"]["front"]["stem"] = MATH.replace("If", "**If**")
        self.assertEqual(self.publish(self.review(draft)), question)
        recapture = quant / "recaptured.png"
        with Image.open(renamed) as picture:
            picture.resize((picture.width + 12, picture.height + 10)).save(recapture)
        scanned = self.cli("scan")["items"]
        new = next(row for row in scanned if row["status"] == "review")
        other = self.get_draft(new)
        self.assertEqual(other["matches"][0]["questionId"], question)
        self.request("/api/drafts/" + other["id"] + "/publish", "POST", {"version": other["version"]}, 409)
        self.assertEqual(self.publish(other, decision="link", questionId=question), question)
        self.assertEqual(self.cli("status", new["id"])["status"], "duplicate")
        self.assertEqual(self.cli("retry", item["id"])["drafts"][0]["questionId"], question)

        broken = root / "damaged.jpg"
        shutil.copy2(EXAMPLES / "edge-cases/damaged.jpg", broken)
        shutil.copy2(EXAMPLES / "edge-cases/Quant/cropped.png", quant / "cropped.png")
        batch = self.request("/api/imports/sync", "POST", {})["items"]
        broken_item = next(row for row in batch if row["name"] == "damaged.jpg")
        cropped_item = next(row for row in batch if row["name"] == "cropped.png")
        self.assertEqual(broken_item["status"], "failed")
        self.assertEqual(self.cli("retry", broken_item["id"])["status"], "failed")
        replacement = self.cli("retry", broken_item["id"], "--replace", str(SCREENSHOTS / "Verbal/express-bus.jpg"))
        self.assertEqual(replacement["id"], broken_item["id"])
        self.assertEqual(replacement["status"], "published")
        self.assertEqual(len(replacement["files"]), 2)
        cropped = self.get_draft(cropped_item)
        self.assertFalse(cropped["data"]["answer"]["optionId"])
        self.assertEqual(len(cropped["issues"]), 1)
        self.assertIn("选项", cropped["issues"][0])
        cropped = self.review(cropped)
        blocked = self.request("/api/drafts/" + cropped["id"] + "/publish", "POST", {"version": cropped["version"]}, 422)
        self.assertTrue(any("选项" in issue for issue in blocked["issues"]))
        cropped["data"]["front"]["stem"] = r"If \(k\) is an integer and \(-2<k<3\), how many values can \(k\) take?"
        cropped["data"]["front"]["options"] = [
            {"id": label, "text": str(value)} for label, value in zip("ABCDE", range(3, 8))
        ]
        cropped["data"]["answer"] = {"optionId": "B", "kind": "verified_solution", "evidence": "The integers are -1, 0, 1, and 2."}
        self.publish(self.review(cropped))

        self.stop()
        self.start()
        saved = self.request("/api/cards/" + question + "/notes")
        self.assertEqual(saved["attemptCount"], 2)
        self.assertEqual(saved["correctCount"], 1)
        self.assertEqual(saved["history"][0]["tags"], ["超时"])
        self.assertEqual(saved["review"]["originalApproach"], "漏加 1/16")
        self.assertEqual(self.request("/api/library?subject=Quant&error=%E8%AE%A1%E7%AE%97")["items"][0]["id"], question)
        self.assertEqual(self.request("/api/home")["attemptCount"], 2)
        self.assertEqual(self.request("/api/home?scope=sample")["attemptCount"], 0)
        snapshot = self.root / "backup.sqlite3"
        self.assertEqual(self.cli("backup", str(snapshot))["backup"], str(snapshot))
        with Database(snapshot).connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0], 2)
            self.assertGreater(conn.execute("SELECT COUNT(*) FROM source_files").fetchone()[0], 4)

    def test_verbal_di_agent_and_shared_sources(self):
        seeded = self.request("/api/imports/sync", "POST", {"sample": True})
        self.assertFalse(seeded["errors"])
        files = {item["name"]: item for item in seeded["items"]}
        self.assertEqual(len(files), 4)
        self.assertTrue(all(item["status"] == "published" for item in files.values()))
        self.assertEqual(self.request("/api/home?scope=sample")["questionCount"], 5)
        cr = self.get_draft(files["express-bus.jpg"])
        cr_id = cr["questionId"]
        self.assertIn("**The town added", self.request("/api/cards/" + cr_id + "/front")["stem"])
        rc_item = files["city-gardens.webp"]
        self.assertEqual(len(rc_item["drafts"]), 2)
        rc_fronts = []
        for index in range(2):
            draft = self.get_draft(rc_item, index)
            rc_id = draft["questionId"]
            rc_fronts.append(self.request("/api/cards/" + rc_id + "/front"))
        self.assertNotEqual(rc_fronts[0]["id"], rc_fronts[1]["id"])
        self.assertEqual(rc_fronts[0]["material"], rc_fronts[1]["material"])
        self.assertIn("only one city", rc_fronts[0]["material"]["text"])
        queue = self.request("/api/queue?scope=sample&subject=Verbal&includeRc=1")
        self.assertEqual(set(queue), {"ids", "rcIds"})
        self.assertEqual(set(queue["rcIds"]), {front["id"] for front in rc_fronts})
        self.assertEqual(queue["rcIds"], [question for question in queue["ids"] if question != cr_id])
        self.assertIn(cr_id, queue["ids"])

        di_item = files["warehouse-chart.png"]
        di = self.get_draft(di_item)
        self.assertEqual(di["data"]["type"], "Graphics Interpretation")
        self.assertEqual(di["data"]["front"]["figures"][0]["kind"], "image")
        di = self.review(di, type="Graphics Interpretation", format="multi")
        blocked = self.request("/api/drafts/" + di["id"] + "/publish", "POST", {"version": di["version"]}, 422)
        self.assertTrue(any("单选" in issue for issue in blocked["issues"]))
        manifest = json.loads((EXAMPLES / "agent-draft.json").read_text().replace("imp_REPLACE_ME", di_item["id"]))
        # Use an unpublished crop distinct from the initially published asset.
        manifest["data"]["front"]["figures"][0]["crop"]["x"] += 4
        self.assertEqual(manifest["data"]["answer"]["suggestedOptionId"], "C")
        proposal = self.cli("draft", "-", payload={**manifest, "draftId": di["id"], "version": di["version"]})
        self.assertEqual(proposal["data"]["format"], "multi")
        self.assertFalse(proposal["proposal"]["data"]["confirmed"]["front"])
        self.assertEqual(proposal["proposal"]["data"]["answer"]["optionId"], "")
        self.assertEqual(proposal["proposal"]["data"]["answer"]["suggestedOptionId"], "C")
        image = proposal["proposal"]["data"]["front"]["figures"][0]
        figure_path = "/api/figures/" + image["assetId"]
        self.request(figure_path, status=404)
        self.request("/api/drafts/" + di["id"] + "/figures/" + image["assetId"])
        proposal["data"]["expectsFigure"] = True
        proposal["data"]["front"]["figures"] = [image, {
            "kind": "table", "title": "Orders packed", "headers": ["Day", "Orders (hundreds)"],
            "rows": [["Mon", "4"], ["Tue", "7"], ["Wed", "6"]],
        }]
        di = self.review(proposal, format="single")
        di = self.request("/api/drafts/" + di["id"], "PUT", {
            "version": di["version"], "data": di["data"], "importIds": [di_item["id"], rc_item["id"]],
        })
        self.assertEqual(len(di["sources"]), 2)
        di_q = self.publish(di)
        front = self.request("/api/cards/" + di_q + "/front")
        self.assertEqual(front["figures"][0]["src"], figure_path)
        self.assertEqual(front["figures"][1]["headers"][1], "Orders (hundreds)")
        raw = self.request(figure_path)
        self.assertTrue(raw.startswith(b"\x89PNG"))
        self.assertNotEqual(raw, (SCREENSHOTS / "DI/warehouse-chart.png").read_bytes())
        self.assertEqual(self.request("/api/home?scope=sample")["questionCount"], 5)
        self.assertEqual(self.request("/api/home")["questionCount"], 0)


if __name__ == "__main__":
    unittest.main()
