import assert from "node:assert/strict";
import {classify} from "../web/question-types.js";
import {libraryReturn, route} from "../web/ui.js";

const verbal = (type, stem = "", topic = "") => classify({subject: "Verbal", type, stem, topic});
for (const [prompt, expected] of [
  ["Which of the following most seriously weakens the argument?", "削弱题"],
  ["Which finding casts the most doubt on the prediction?", "削弱题"],
  ["Which of the following provides the strongest support for the plan?", "加强题"],
  ["Which new fact most strongly supports the librarian's proposal?", "加强题"],
  ["Which of the following is an assumption required by the argument?", "假设题"],
  ["Which of the following can be reasonably inferred?", "推断题"],
  ["Which forecast is most strongly supported by the information provided?", "推断题"],
  ["Which would be most useful to know in evaluating the proposal?", "评估题"],
  ["The argument is vulnerable to criticism on what grounds?", "逻辑漏洞题"],
  ["The planner's argument is most vulnerable to criticism on which grounds?", "逻辑漏洞题"],
  ["Which observation would, if true, indicate an error in the manager's reasoning?", "逻辑漏洞题"],
  ["Which fact best helps explain the discrepancy?", "解释矛盾题"],
  ["Which roles do the two portions in boldface play?", "黑体作用题"],
  ["Which of the following most logically completes the reasoning? The author argues that", "逻辑填空题"],
  ["What method of reasoning does the director use?", "论证方法题"],
]) assert.deepEqual(verbal("CR", prompt), ["CR", expected], prompt);
for (const [prompt, expected] of [
  ["The passage is primarily concerned with which issue?", "主旨题"],
  ["According to the passage, which option is correct?", "细节题"],
  ["It can be inferred from the passage that", "推断题"],
  ["The passage suggests that the new approach will", "推断题"],
  ["What function does the second paragraph serve?", "作用题"],
  ["What is the primary purpose of the second paragraph?", "作用题"],
  ["Which statement describes the author's attitude?", "态度题"],
  ["How is the passage organized?", "结构题"],
  ["The passage is developed primarily by which technique?", "结构题"],
  ["The sampling procedure relies on which assumption?", "方法假设题"],
  ["Using ticket scans to measure daily attendance assumes that", "方法假设题"],
  ["Which is an assumption on which the new method depends?", "方法假设题"],
  ["According to the passage, which assumption did the study disprove?", "细节题"],
  ["Which finding would weaken the assumption on which the model depends?", "削弱题"],
  ["Which process is most analogous to that described?", "类比题"],
  ["As used in the passage, the expression most nearly means", "词句含义题"],
]) assert.deepEqual(verbal("RC", prompt), ["RC", expected], prompt);
const long = "The draft states an assumption. ".repeat(14);
assert.deepEqual(verbal("CR", long + "Which fact weakens the argument?", "因果推断"), ["CR", "削弱题"]);
assert.deepEqual(verbal("CR", "", "CR · 填空式推论题（削弱逻辑）"), ["CR", "逻辑填空题"]);
assert.deepEqual(verbal("CR", "", "CR · Assumption"), ["CR", "假设题"]);
assert.deepEqual(verbal("Reading Comprehension", "", "细节定位"), ["RC", "细节题"]);
assert.deepEqual(verbal("RC", "", "方法假设题"), ["RC", "方法假设题"]);
assert.deepEqual(classify({subject:"Verbal", type:"CR", stem:"Which choice?", searchText:"strengthens", answer:"weaken"}), ["CR", "未分类"]);
assert.deepEqual(classify({}), ["未分类", "未分类"]);
const link = route("/library", {scope: "sample", q: "data", subject: "Verbal", type: "RC",
  subtype: "推断题", mechanism: "因果链", error: "逻辑", state: "wrong", sort: "least", focus: "q1"});
assert.equal(libraryReturn(link, "sample"), link);
assert.equal(libraryReturn(link, "personal"), "");
console.log("PASS CR/RC prompts, topic fallback, unknowns, unrelated choices and return filters");
