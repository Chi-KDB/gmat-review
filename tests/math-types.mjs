import assert from "node:assert/strict";
import {mathType} from "../web/math-types.js";

const quant = (topic, stem = "") => mathType({subject: "Quant", type: "Problem Solving", topic, stem});
const di = (type, stem, topic = "") => mathType({subject: "DI", type, topic, stem});
const unknown = ["未分类", "未分类"];

for (const [topic, family, subtype] of [
  ["余数", "整数性质", "余数"],
  ["因数分解与平方差", "整数性质", "质数与因数"],
  ["最大公因数", "整数性质", "整除与倍数"],
  ["统计量与方差", "统计", "标准差与方差"],
  ["排列组合", "计数与概率", "排列组合"],
  ["Conditional Probability", "计数与概率", "概率"],
  ["容斥", "集合", "容斥原理"],
  ["利润率与百分比", "应用题", "利润与折扣"],
  ["Percentages", "算术", "百分比"],
  ["分数与指数", "算术", "分数与小数"],
  ["一元二次方程", "代数", "方程"],
  ["不等式", "代数", "不等式"],
]) assert.deepEqual(quant(topic), [family, subtype], topic);

assert.deepEqual(quant("比例", "How many integers are shown?"), ["算术", "比例"]);
assert.deepEqual(quant("统计", "What is the median of this set?"), ["统计", "中位数与众数"]);
assert.deepEqual(quant("统计", "No further information."), ["统计", "未分类"]);
assert.deepEqual(quant("", "What is the remainder of 23 divided by 7?"), ["整数性质", "余数"]);
assert.deepEqual(quant("", "Find the area of the triangle."), ["几何", "面积与周长"]);
assert.deepEqual(quant("", "What is the result?"), unknown);

const DS = "DS · 数据充分性";
const intro = "Assume the following rules apply to this problem. ".repeat(8);
assert.deepEqual(di("Data Sufficiency", intro + "If x > 0, is y even? (1) What ... (2) ..."), [DS, "是非题"]);
assert.deepEqual(di("DS", "A library has how many books?"), [DS, "求值题"]);
assert.deepEqual(di("数据充分性", "If both routes are open, which is shorter?"), [DS, "选择判断题"]);
assert.deepEqual(di("", "What is x? (1) ... (2) ..."), [DS, "求值题"]);
assert.deepEqual(di("DS", "Consider these statements."), [DS, "未分类"]);
assert.deepEqual(di("Graphics Interpretation", "", "读图与单位"), ["GI · 图表解读", "图表读数"]);
assert.deepEqual(di("Table Analysis", "What percentage is shown?"), ["TA · 表格分析", "比例与百分比"]);
assert.deepEqual(di("Multi-Source Reasoning", "", "信息整合"), ["MSR · 多源推理", "信息整合"]);
assert.deepEqual(di("Two-Part Analysis", "No topic given."), ["TPA · 二段式分析", "未分类"]);
assert.deepEqual(di("", "Which of the following is true?"), unknown);
assert.deepEqual(mathType({subject: "Quant", searchText: "prime factor", answer: "probability"}), unknown);
console.log("PASS Quant and DI topics, long DS prompts, all DI families, unknowns and ignored answer fields");
