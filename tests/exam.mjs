import assert from "node:assert/strict";
import {statementParts, verbalPrompt} from "../web/exam.js";

const cr = "Sales rose after fares fell. Which of the following weakens the claim?";
assert.equal(verbalPrompt(cr), cr.replace(". Which", ".\n\nWhich"));
assert.equal(verbalPrompt("• • 3 of 23 Verbal Reasoning " + cr), verbalPrompt(cr));
const count = "3 of 10 Verbal Reasoning questions were repeated.";
assert.equal(verbalPrompt(count), count);
const first = "Which of the following completes the argument? Attendance rose because ____.";
assert.equal(verbalPrompt(first), first.replace("? ", "?\n\n"));
for (const marked of ["**Sales rose. Which of the following** is true?", "One.\n\nTwo. Which of the following?",
  "The model is \\(x^2\\). Which of the following?"]) {
  assert.equal(verbalPrompt(marked), marked);
}

const ds = "Is the parcel heavy? (1) Its mass is \\(x\\).\n(2) It is dry.";
assert.deepEqual(statementParts(ds, "DI"), ["Is the parcel heavy?", "(1)", "Its mass is \\(x\\).", "(2)", "It is dry."]);
assert.equal(statementParts(ds, "Verbal"), null);
for (const text of ["Use (1) and (2) to decide.", "Can it fit? (2) Yes. (1) No.", "Ready? (1) Maybe.",
  "Possible? (1) \\( x (2) y \\)", "Possible? (1) **heavy (2) light**"]) {
  assert.equal(statementParts(text, "DI"), null);
}
assert.deepEqual(statementParts("Which values are possible? I. 3 II. 7 III. 12", "Quant"),
  ["Which values are possible?", "I.", "3", "II.", "7", "III.", "12"]);
assert.equal(statementParts("Which values are possible? I. 3 II. 7", "Quant"), null);
console.log("PASS exam prompts, literal prefixes, bold, formulas, DI and Quant lists");
