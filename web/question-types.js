import {mathType} from "./math-types.js";

// Only the prompt, existing type and topic inform the filters. In particular,
// wording in the reading passage or answer choices must not change the result.
const cr = [
  ["逻辑填空题", /logically completes?|completes? the (?:reasoning|argument|passage)|填空|补全论证/i],
  ["黑体作用题", /bold\s*face|bolded|黑体|加粗/i],
  ["削弱题", /\bweaken|casts? (?:the )?(?:most |serious )?doubt|grounds? for doubt|weakness of|undermines?|削弱|质疑/i],
  ["假设题", /\bassumptions?\b|\bdepends? on assuming|takes? for granted|must (?:be )?assume|假设题|必要假设|前提假设|假设$/i],
  ["评估题", /\bevaluat|\bassess\b|most (?:helpful|useful) to (?:know|determine)|评估|评价论证/i],
  ["解释矛盾题", /discrepancy|paradox|resolve|explanations? of why|helps? (?:to )?explain|account for the (?:fact|difference)|解释矛盾|解释现象|调和|悖论/i],
  ["逻辑漏洞题", /\bflaw|vulnerable to criticism|error in (?:\S+ ){0,3}(?:reasoning|argument)\b|reasoning is (?:questionable|defective)|漏洞|缺陷/i],
  // Direction matters: a claim supported by the facts is an inference,
  // while a new fact supporting the claim strengthens it.
  ["推断题", /\binfer(?:s|red|ence)?\b|must (?:also )?be true|(?:logically|reasonably) (?:be )?(?:concluded|follow|lead)|statements? above.+argument for which|(?:information|statements?) (?:given |above ).*support|does it most strongly support|supported by (?:the )?(?:above )?(?:information|statements?|facts?|evidence|data)\b|推论|推断|归纳/i],
  ["加强题", /\bstrengthen|(?:strongest|most|best) supports?\b|most strongly supports\b|supports? the (?:argument|conclusion)|help justify|加强|增强|支持题/i],
  ["论证方法题", /method of reasoning|responds? to .+ by|argument proceeds|strategy of|论证方法|推理方式/i],
  ["结论题", /(?:main|overall|primary) (?:point|conclusion)|expresses the conclusion|主结论|结论题/i],
  ["争议焦点题", /disagree|point at issue|争议|分歧/i],
];

const rc = [
  ["作用题", /purpose of (?:the )?(?:(?:first|second|third|last|fourth|final) paragraph|highlighted|mentioning)|function (?:of|does)|role (?:of|does)|why does the author|in order to|作用|写作目的/i],
  ["主旨题", /main (?:idea|point|purpose|topic)|primary (?:purpose|concern|focus)|primarily (?:concerned|about|discusses)|best title|主旨|中心思想/i],
  ["态度题", /attitude|tone of|how .* feels? about|态度|语气/i],
  ["结构题", /(?:passage|paragraph).{0,30}(?:organized|developed primarily by)|(?:organization|structure) of (?:the )?(?:passage|paragraph)|结构|行文/i],
  ["词句含义题", /most nearly means?|refers? to|meaning of|as used in|词义|含义|指代/i],
  ["类比题", /analogous|most similar|类比/i],
  ["应用题", /application of|exemplifies|illustrates? the|应用题|举例题/i],
  ["加强题", /strengthen|most support|加强/i],
  ["削弱题", /weaken|cast.*doubt|undermine|削弱/i],
  ["方法假设题", /(?:rely|relies|depends?) on (?:the |which |what )?assumption|assumption on which .+ (?:depend|relies|rely)|\b(?:method|procedure|measur\w*|approach)\b.*\b(?:assumes?|requires? the assumption)\b|方法假设/i],
  ["推断题", /\binfer|impl(?:y|ies|ied)|suggests? (?:that|which)|most likely (?:agree|believe)|推断|推论|暗示/i],
  ["细节题", /according to|explicitly|(?:passage|author) (?:states|indicates|mentions)|细节|定位题/i],
];

function verbalType(item) {
  const topic = item.topic || "";
  const stem = (item.stem || "").replace(/\s+/g, " ").trim();
  const hint = item.type || topic;
  const family = /\bRC\b|reading comprehension|阅读理解/i.test(hint) ? "RC"
    : /\bCR\b|critical reasoning|逻辑推理/i.test(hint) ? "CR"
    : /logically completes? the passage/i.test(stem) ? "CR"
    : /\b(?:the passage|author of the passage)\b/i.test(stem) ? "RC"
    : /\b(?:the argument|the reasoning|assumptions?|boldface)\b/i.test(stem) ? "CR" : "";
  if (!family) return [item.type || "未分类", "未分类"];

  // CR prompts can come before or after the argument. A clear question
  // takes precedence over a broad topic such as "因果推断".
  const rules = family === "CR" ? cr : rc;
  const sentences = stem.split(/(?<=[.!?])\s+/);
  const prompt = sentences.find(s => /which of the following|most logically completes/i.test(s))
    || sentences.at(-1);
  const match = rules.find(([, pattern]) => pattern.test(prompt))
    || rules.find(([, pattern]) => pattern.test(topic));
  return [family, match?.[0] || "未分类"];
}

export function classify(item) {
  if (item.subject === "Verbal") return verbalType(item);
  if (item.subject === "Quant" || item.subject === "DI") return mathType(item);
  return [item.type || "未分类", "未分类"];
}

export function typeLabel(family) {
  if (family === "CR") return "CR · 逻辑推理";
  if (family === "RC") return "RC · 阅读理解";
  return family;
}
