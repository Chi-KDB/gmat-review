import {el, face, rich} from "./ui.js";

// Older OCR records sometimes include the mock's position bar or join a
// prompt to its argument. Only change presentation, never the source card.
export function verbalPrompt(text) {
  const stem = text.replace(/^(?:[•·]\s*)+\d+\s+of\s+\d+\s+Verbal Reasoning\s+(?=\S)/i, "");
  if (stem.includes("\n") || /\\[\[(]|\*\*/.test(stem)) return stem;
  const first = stem.match(/^Which of the following [^?]+\?\s+(?=[A-Z])/);
  if (first) return first[0].trimEnd() + "\n\n" + stem.slice(first[0].length);
  const boundary = /([.!?]["”]?)\s+(?=(?:Which of the following|If all of the (?:statements|information)|The (?:statements|proposal|information) above|In evaluating)\b)/;
  if (boundary.test(stem)) return stem.replace(boundary, "$1\n\n");
  // Questions such as "The manager's prediction ... relies on which ...?"
  const last = stem.match(/[.!?]["”]?\s+([A-Z][^.!?]*\bwhich of the following [^.!?]*\?)$/);
  return last ? stem.slice(0, -last[1].length).trimEnd() + "\n\n" + last[1] : stem;
}

// Split complete lists only. A reference to statement (1) inside prose,
// a missing item or a marker inside a formula must not renumber the text.
export function statementParts(stem, subject) {
  const labels = subject === "DI" ? ["(1)", "(2)"] : subject === "Quant" ? ["I.", "II.", "III."] : null;
  if (!labels) return null;
  const parts = stem.split(subject === "DI" ? /\s+(\([12]\))\s+/ : /\s+(I{1,3}\.)\s+/);
  if (!/[?？]$/.test(parts[0]) || parts.length !== 2 * labels.length + 1) return null;
  if (labels.some((label, i) => parts[2 * i + 1] !== label)) return null;
  if (parts.some(part => !part.trim() || part.match(/\\[()[\]]/g)?.length % 2 ||
    part.match(/\*\*/g)?.length % 2)) return null;
  return parts;
}

export function examFace(card, choices, {subject, split, rcFont}) {
  const text = card.material?.text;
  const stem = card.stem || "…";
  const parts = statementParts(stem, subject);
  let stemContent, passageContent;
  if (parts) {
    const rowClass = subject === "DI" ? "exam-statement" : "exam-statement roman";
    stemContent = [rich(parts[0])];
    for (let i = 1; i < parts.length; i += 2) {
      stemContent.push(el("div", {class: rowClass},
        el("span", {}, parts[i] + " "), el("span", {}, rich(parts[i + 1]))));
    }
  } else if (subject === "Verbal" && !text) {
    stemContent = rich(verbalPrompt(stem));
  }
  if (text) {
    const highlighted = /\bhighlighted\b/i.test(stem);
    passageContent = text.split(/\r?\n(?:[ \t]*\r?\n)+/).map(paragraph =>
      el("p", {class: highlighted ? "exam-highlight" : null}, rich(paragraph)));
  }
  const figuresFirst = !/\bbelow\b/i.test(stem) &&
    (subject === "Quant" || /\b(?:shown|table|graph|chart|diagram|figure) above\b/i.test(stem));
  return face(card, choices, {split, rcFont, stemContent, passageContent, figuresFirst});
}
