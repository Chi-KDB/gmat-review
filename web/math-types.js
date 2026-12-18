// One primary path per card keeps the counts additive. Prefer a topic the
// learner already has, then look for cues in the question, never the options.
const UNKNOWN = "未分类";
const QUANT = [
  ["计数与概率", "概率", /概率|随机抽样|\bprobabilit(?:y|ies)\b/i],
  ["计数与概率", "排列组合", /排列|组合|分类计数|\b(?:permutations?|combinations?|combinatorics|how many (?:different |distinct )?ways)\b/i],
  ["集合", "容斥原理", /容斥|重叠集合|\b(?:overlapping sets|inclusion[ -]exclusion)\b/i],
  ["集合", "集合计数", /集合|\b(?:union|intersection) of (?:the )?sets\b/i],
  ["应用题", "利润与折扣", /利润|折扣|售价|\b(?:profits?|discounts?|selling price)\b/i],
  ["应用题", "利息", /复利|单利|利率|\b(?:simple|compound|annual) interest\b/i],
  ["应用题", "工作效率", /工作效率|工程问题|\b(?:work rate|working together|work together)\b/i],
  ["应用题", "行程与速度", /行程|速度|速率|\b(?:speed|miles per hour|kilometers per hour)\b/i],
  ["应用题", "单价与数量", /单价|量价|\b(?:unit price|price per)\b/i],
  ["应用题", "单位换算", /单位换算|\bunit conversion\b/i],
  ["应用题", "混合与浓度", /浓度|混合问题|\b(?:mixture|concentration)\b/i],
  ["统计", "中位数与众数", /中位数|众数|\bmedian\b/i],
  ["统计", "标准差与方差", /标准差|(?<!平)方差|\b(?:standard deviation|variance)\b/i],
  ["统计", "平均数", /平均|均值|\b(?:average|(?:arithmetic|weighted) mean)\b/i],
  ["算术", "百分比", /百分|%|\bpercent(?:age)?s?\b/i],
  ["统计", "极差", /极差|^range$|\brange of (?:the |these )?(?:numbers|values|data|set)\b/i],
  ["整数性质", "整除与倍数", /整除|倍数|公约数|最大公因数|\b(?:divisible|divisibility|multiples? of|gcd|gcf|lcm|least common multiple)\b/i],
  ["整数性质", "质数与因数", /质数|素数|因数|质因子|\b(?:primes?|divisors?|positive factors?)\b/i],
  ["整数性质", "余数", /余数|同余|\bremainders?\b/i],
  ["整数性质", "奇偶性", /奇偶|奇数|偶数|\b(?:parity|(?:odd|even) (?:integers?|numbers?))\b/i],
  ["整数性质", "数位与周期", /数位|个位数|末位|循环计数|\b(?:units|last|hundreds|tens) digit\b/i],
  ["算术", "比例", /比例|比率|比值|\b(?:ratios?|proportions?|proportional)\b/i],
  ["算术", "分数与小数", /分数|小数|\\[dt]?frac\b|\b(?:fractions?|decimals?)\b|\b\d+\s*\/\s*\d+\b/i],
  ["代数", "数列", /数列|通项|\b(?:sequence|progression)\b/i],
  ["代数", "指数与根式", /指数|幂|根式|平方根|\\sqrt\b|\b(?:exponents?|square root|cube root)\b/i],
  ["代数", "不等式", /不等式|不等关系|\binequalit(?:y|ies)\b/i],
  ["代数", "方程", /方程|韦达|\bequations?\b/i],
  ["代数", "函数", /函数|\bfunctions?\b/i],
  ["代数", "绝对值", /绝对值|\babsolute value\b/i],
  ["算术", "估算与取整", /估算|估计|取整|四舍五入|放缩|\brounded to\b/i],
  ["几何", "面积与周长", /面积|周长|\b(?:area|perimeter|circumference)\b/i],
  ["几何", "角度与图形", /角度|三角形|矩形|\b(?:angles?|triangle|rectangle)\b/i],
  ["整数性质", UNKNOWN, /整数|\b(?:integers?|number properties)\b/i],
  ["代数", UNKNOWN, /代数|\balgebra\b/i],
  ["算术", UNKNOWN, /算术|\barithmetic\b/i],
  ["统计", UNKNOWN, /统计|\bstatistics\b/i],
  ["几何", UNKNOWN, /几何|\bgeometry\b/i],
  ["应用题", UNKNOWN, /应用题|\bword problems?\b/i],
];

const DS = "DS · 数据充分性";
const DI = [
  [DS, /数据充分性|条件充分性|\b(?:ds|data sufficiency)\b/i],
  ["GI · 图表解读", /图表解读|图形解读|\b(?:gi|graphics? interpretation)\b/i],
  ["TA · 表格分析", /表格分析|\b(?:ta|table analysis)\b/i],
  ["MSR · 多源推理", /多源推理|\b(?:msr|multi[ -]?source reasoning)\b/i],
  ["TPA · 二段式分析", /二段式分析|两部分分析|\b(?:tpa|two[ -]?part analysis)\b/i],
];
const DATA_SKILLS = [
  ["趋势与变化", /趋势|增长率|变化率|\b(?:trend|growth rate|percent change)\b/i],
  ["比例与百分比", /比例|百分|\b(?:ratio|what percent(?:age)?)\b/i],
  ["统计分析", /统计|平均|中位数|标准差|\b(?:average|median|standard deviation)\b/i],
  ["条件筛选", /筛选|排序|\b(?:sorted by|meet the criteria)\b/i],
  ["信息整合", /整合|交叉验证|多源对比/],
  ["图表读数", /读图|图表读数|读表|\baccording to the (?:graph|chart|table)\b/i],
];

function dsSubtype(topic, stem) {
  if (/是非题|是否题|\byes\s*\/\s*no\b/i.test(topic)) return "是非题";
  if (/求值题|数值题|\bvalue question\b/i.test(topic)) return "求值题";
  if (/选择判断题/.test(topic)) return "选择判断题";
  // Only consider the question sentence, excluding both DS statements.
  const prompt = stem.split(/[?？]|\([12]\)\s/, 1)[0].split(/[.!]\s+/).pop().trim();
  if (/(?:^|[,;:]\s*|\n)which\b/i.test(prompt)) return "选择判断题";
  if (/\b(?:what|how (?:many|much|long|far|fast|old))\b/i.test(prompt)) return "求值题";
  if (/(?:^|[,;:]\s*|\n)(?:is|are|was|were|do|does|did|can|could|will|would|has|have|had|must|should)\b/i.test(prompt)) return "是非题";
  return UNKNOWN;
}

export function mathType({subject, type = "", topic = "", stem = ""}) {
  if (subject === "Quant") {
    const label = QUANT.find(([, , pattern]) => pattern.test(topic)) ?? QUANT.find(([, , pattern]) => pattern.test(type));
    if (label && label[1] !== UNKNOWN) return label.slice(0, 2);
    // Generic tags like "统计" narrow the relevant cues in the prompt.
    const detail = QUANT.find(([family, , pattern]) => (!label || label[0] === family) && pattern.test(stem));
    if (detail || label) return (detail ?? label).slice(0, 2);
  }
  if (subject === "DI") {
    const match = DI.find(([, pattern]) => pattern.test(type)) ?? DI.find(([, pattern]) => pattern.test(topic));
    if (match?.[0] === DS || (!match && /\?\s*\(1\)[\s\S]*\(2\)/.test(stem))) {
      return [DS, dsSubtype(topic, stem)];
    }
    if (match) {
      const skill = DATA_SKILLS.find(([, pattern]) => pattern.test(topic)) ?? DATA_SKILLS.find(([, pattern]) => pattern.test(stem));
      return [match[0], skill?.[0] ?? UNKNOWN];
    }
  }
  return [UNKNOWN, UNKNOWN];
}
