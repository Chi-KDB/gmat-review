import unittest

from PIL import Image, ImageDraw, ImageFont

from gmat_review.db import EXAMPLES
from gmat_review.ocr import (decoded_image, encode_png, infer_labels, parse_ocr, recognize,
                             typeset_math, verify_feedback)
from gmat_review.ocr_layout import Word, framed_crop, marked_answer


QUESTION = """Which fact most weakens the argument?
A. One
B. Two
C. Three
D. Four
E. Five
"""


class RecognitionPolicy(unittest.TestCase):
    def test_feedback_is_scoped_and_unambiguous(self):
        for line in ("Your answer: A", "Correct answer: A and C", "Correct answer: A\nOfficial answer: B",
                     "Explanation: A seems plausible.", "Correct answer: A or B"):
            with self.subTest(line=line):
                draft = parse_ocr(QUESTION + line, "")[0]
                self.assertEqual(draft["answer"]["optionId"], "")
                self.assertEqual(len(draft["checks"]), 1)
        inline = QUESTION.replace("Two", "Two (correct)")
        draft = parse_ocr(inline, "")[0]
        self.assertEqual(draft["answer"]["optionId"], "B")
        self.assertEqual(draft["front"]["options"][1]["text"], "Two")
        self.assertFalse(parse_ocr(inline + "Correct answer: A", "")[0]["answer"]["optionId"])
        ordinary = parse_ocr(QUESTION.replace("Two", "Choosing the correct answer"), "")[0]
        self.assertFalse(ordinary["answer"]["optionId"])
        self.assertEqual(ordinary["front"]["options"][1]["text"], "Choosing the correct answer")
        a, b = parse_ocr(f"Question 1\n{QUESTION}Correct answer: B\nQuestion 2\n{QUESTION}Your answer: C", "")
        self.assertEqual(a["answer"]["optionId"], "B")
        self.assertEqual(b["answer"]["optionId"], "")
        self.assertEqual(b["review"]["firstChoice"], "C")

    def test_conflicting_highlight_blocks_confirmation(self):
        image = Image.new("RGB", (200, 120), "white")
        ImageDraw.Draw(image).rectangle((0, 20, 199, 39), fill="#e0f2e7")
        rows = [[Word(text, (0, i * 20, 200, i * 20 + 20), 98)]
                for i, text in enumerate((QUESTION + "Correct answer: A").splitlines()[1:])]
        draft = parse_ocr(QUESTION + "Correct answer: A", "")[0]
        verify_feedback(image, rows, rows[:-1], draft)
        self.assertFalse(draft["confirmed"]["answer"])
        self.assertFalse(draft["answer"]["optionId"])
        self.assertIn("底色", draft["checks"][0]["note"])

    def test_positive_feedback_requires_matching_selection_and_highlight(self):
        image = Image.new("RGB", (300, 230), "white")
        draw = ImageDraw.Draw(image)
        draw.ellipse((14, 20, 34, 40), fill="#3bac65")
        draw.line([(19, 29), (23, 34), (30, 25)], fill="white", width=2)
        boxes = [(52, 60 + i * 30, 240, 80 + i * 30) for i in range(5)]
        stem = (40, 20, 260, 40)
        self.assertEqual(marked_answer(image, stem, boxes, "B", 20), "")
        draw.rectangle(boxes[1], fill="yellow")
        self.assertEqual(marked_answer(image, stem, boxes, "B", 20), "B")
        self.assertEqual(marked_answer(image, stem, boxes, "D", 20), "")
        draw.rectangle(boxes[2], fill="yellow")
        self.assertEqual(marked_answer(image, stem, boxes, "B", 20), "")

    def test_chart_requires_a_complete_frame_outside_feedback(self):
        image = decoded_image((EXAMPLES / "DI/warehouse-chart.png").read_bytes())
        crop = framed_crop(image, 443, 782, "Packed orders (hundreds)")
        self.assertLess(crop["y"], 462)
        self.assertGreater(crop["y"] + crop["height"], 758)
        self.assertLess(crop["y"] + crop["height"], 782)
        self.assertIsNone(framed_crop(image, 443, 720, "Partial figure"))
        self.assertIsNone(framed_crop(image, 443, 804, "Includes feedback"))

    def test_local_classification_is_optional(self):
        self.assertEqual(infer_labels("What is the main purpose of the passage?"), ("Verbal", "RC", "主旨"))
        self.assertEqual(infer_labels("What is the probability of event E?"), ("Quant", "Problem Solving", "概率"))
        self.assertEqual(infer_labels("Which fact most weakens the argument?"), ("Verbal", "CR", "削弱"))
        self.assertEqual(infer_labels("Which choice fits?"), ("", "", ""))
        self.assertEqual(typeset_math("If k = -7/8, what is k^3 + 2/5?"),
                         r"If \(k=-\frac{7}{8}\), what is \(k^3+\frac{2}{5}\)?")
        self.assertEqual(typeset_math("What is x?"), "What is x?")

    def test_full_screenshot_without_subject_hint(self):
        result = recognize((EXAMPLES / "Verbal/express-bus.jpg").read_bytes(), "", assess_automatic=True)
        self.assertEqual(result.automatic, {0})
        data = result.drafts[0]
        self.assertEqual(data["review"]["topic"], "削弱")
        self.assertTrue(data["front"]["options"][3]["text"].startswith("A major"))
        self.assertNotIn("Your answer", data["front"]["stem"])
        self.assertIn("Your answer", result.raw_text)

    def test_cr_radio_controls_are_not_answer_keys(self):
        image = Image.new("RGB", (1090, 580), "white")
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 24)
        draw.ellipse((11, 37, 32, 58), fill="#d54761")
        draw.line((16, 42, 27, 53), fill="white", width=3)
        draw.line((16, 53, 27, 42), fill="white", width=3)
        draw.text((39, 35), "The library introduced evening hours, and attendance increased.", font=font, fill="black")
        draw.text((39, 64), "Which fact most weakens the argument that evening hours caused the increase?",
                  font=font, fill="black")
        options = [
            "The library offers more books than the nearby library.",
            "The heating system was repaired last year.",
            "The summer reading program also started at the same time.",
            "Few members read the newspaper on weekends.",
            "Visitors enjoy reading historical novels.",
        ]
        for index, text in enumerate(options):
            y = 150 + index * 65
            draw.ellipse((68, y + 3, 86, y + 21), fill="#f8f8f8", outline="#c9c9c9", width=2)
            if index == 1:
                draw.ellipse((71, y + 6, 83, y + 18), fill="#cdcdcd")
            draw.text((105, y), text, font=font, fill="black")
        result = recognize(encode_png(image), "", assess_automatic=True)
        self.assertFalse(result.automatic)
        self.assertEqual(result.verified_fronts, {0})
        self.assertEqual(result.drafts[0]["review"]["firstChoice"], "B")
        self.assertFalse(result.drafts[0]["answer"]["optionId"])
        draw.rectangle((105, 281, 980, 306), fill="#ffff00")
        draw.text((105, 280), options[2], font=font, fill="black")
        result = recognize(encode_png(image), "", assess_automatic=True)
        self.assertEqual(result.automatic, {0})
        self.assertEqual(result.drafts[0]["answer"]["optionId"], "C")
        self.assertEqual([o["text"] for o in result.drafts[0]["front"]["options"]], options)
