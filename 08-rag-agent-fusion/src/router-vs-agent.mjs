import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { StateGraph, Annotation, START, END } from "@langchain/langgraph";
import { z } from "zod";
import { searchManualTool, realtimeTools, countTokens, usedTools } from "./tools.mjs";
import "dotenv/config";

// 按名字取，不依赖 04 篇里的导出顺序
const byName = Object.fromEntries(realtimeTools.map((t) => [t.name, t]));
const roomAlertTool = byName.get_room_alerts;
const bandwidthTool = byName.get_bandwidth_usage;

// ============================================================
// Demo 2：两种架构的正面交锋
//   A. 全自主 ReAct Agent：把工具全交给模型，让它自己决定调几次
//   B. 显式路由 Workflow：先用一次 LLM 分类，再按固定分支执行
// 同一批问题跑两遍，比步数、比 token、比有没有答到点上
// ============================================================

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

const CASES = [
  { q: "一级告警的响应和恢复时限分别是多久？", need: ["手册"], must: ["15 分钟", "2 小时"] },
  { q: "合肥核心机房现在有多少条紧急告警？", need: ["实时"], must: ["3"] },
  { q: "芜湖接入机房现在的问题按规范算几级告警，多久内必须响应？", need: ["实时", "手册"], must: ["二级"] },
  { q: "合肥核心机房和南京骨干机房现在哪个更严重？", need: ["实时"], must: ["合肥"] },
  { q: "割接窗口没赶上，规范上必须怎么处理？", need: ["手册"], must: ["回滚"] },
  { q: "你好，你能帮我做什么？", need: [], must: [] }, // 陷阱题：不该调任何工具
];

const SOURCE_OF_TOOL = {
  search_manual: "手册",
  get_room_alerts: "实时",
  get_bandwidth_usage: "实时",
  get_current_time: "实时",
};

const hitRate = (answer, must) => {
  if (must.length === 0) return "—";
  const hit = must.filter((k) => answer.includes(k)).length;
  return `${hit}/${must.length}`;
};

// ------------------------------------------------------------
// 架构 A：全自主 ReAct Agent
// ------------------------------------------------------------
const AGENT_PROMPT = `你是省级网管中心的值班助手。数据源有两类：
- 实时工具（get_room_alerts / get_bandwidth_usage / get_current_time）：查会变的事实。
- search_manual：查《值班手册》里的规范、流程、分级标准、时限。
需要几类就调几类。与工具无关的寒暄或能力介绍，直接回答，不要乱调工具。`;

const agent = createReactAgent({
  llm: model,
  tools: [...realtimeTools, searchManualTool],
  prompt: AGENT_PROMPT,
});

async function runAgent(q) {
  const t0 = Date.now();
  const result = await agent.invoke({ messages: [new HumanMessage(q)] });
  return {
    answer: String(result.messages.at(-1).content),
    stat: countTokens(result.messages),
    tools: usedTools(result.messages),
    ms: Date.now() - t0,
  };
}

// ------------------------------------------------------------
// 架构 B：显式路由 Workflow
// 分类节点只输出一份「取数计划」，后续节点照计划执行，没有任何自主权
// ------------------------------------------------------------
const PlanSchema = z.object({
  route: z.enum(["manual", "realtime", "both", "direct"]),
  rooms: z.array(z.string()).default([]),
  links: z.array(z.string()).default([]),
  manual_query: z.string().default(""),
});

const CLASSIFY_PROMPT = `把用户问题解析成一份取数计划，只输出一个 JSON 对象，不要任何解释或代码块围栏。

字段说明：
- route：manual（只查手册）| realtime（只查实时数据）| both（两者都要）| direct（不需要任何工具，比如寒暄、问你是谁）
- rooms：需要从实时系统查询的机房名称数组，问题里没提到具体机房就留空数组
- links：需要查询带宽利用率的传输链路名称数组，没提到就留空数组
- manual_query：需要检索《值班手册》时使用的完整检索问题；route 不涉及手册时留空字符串

示例：
问题「合肥核心机房现在有多少紧急告警，算几级？」
输出 {"route":"both","rooms":["合肥核心机房"],"links":[],"manual_query":"告警分级标准如何划分一级二级三级"}`;

const RouterState = Annotation.Root({
  question: Annotation({ reducer: (_x, y) => y, default: () => "" }),
  plan: Annotation({ reducer: (_x, y) => y, default: () => null }),
  evidence: Annotation({ reducer: (x, y) => (y ? `${x}\n\n${y}`.trim() : x), default: () => "" }),
  answer: Annotation({ reducer: (_x, y) => y, default: () => "" }),
  llmCalls: Annotation({ reducer: (x, y) => x + y, default: () => 0 }),
  toolCalls: Annotation({ reducer: (x, y) => x + y, default: () => 0 }),
  tokens: Annotation({ reducer: (x, y) => x + y, default: () => 0 }),
});

// deepseek 的思考模式不支持 tool_choice，结构化输出走「JSON 文本 + 手工解析 + Zod 校验」
async function classifyNode(state) {
  const res = await model.invoke([new SystemMessage(CLASSIFY_PROMPT), new HumanMessage(state.question)]);
  const raw = String(res.content).replace(/```(?:json)?/g, "").trim();
  let plan;
  try {
    plan = PlanSchema.parse(JSON.parse(raw));
  } catch {
    plan = PlanSchema.parse({ route: "direct", rooms: [], links: [], manual_query: "" });
  }
  return {
    plan,
    llmCalls: 1,
    tokens: res.usage_metadata?.total_tokens ?? 0,
  };
}

async function manualNode(state) {
  const text = await searchManualTool.invoke({ query: state.plan.manual_query || state.question });
  return { evidence: `【手册检索】\n${text}`, toolCalls: 1 };
}

async function realtimeNode(state) {
  const { rooms = [], links = [] } = state.plan;
  const parts = [];
  let calls = 0;
  for (const room of rooms) {
    parts.push(`- ${await roomAlertTool.invoke({ room })}`);
    calls += 1;
  }
  for (const link of links) {
    parts.push(`- ${await bandwidthTool.invoke({ link })}`);
    calls += 1;
  }
  if (calls === 0) parts.push("- 计划里没有指定机房或链路，未取到实时数据");
  return { evidence: `【实时数据】\n${parts.join("\n")}`, toolCalls: calls };
}

async function synthesizeNode(state) {
  const context = state.evidence || "（本轮没有取任何外部数据）";
  const res = await model.invoke([
    new SystemMessage(`你是省级网管中心的值班助手。只根据下面提供的资料回答，资料里没有就说「未查询到」。
先给结论再给依据，注明哪些来自实时查询、哪些来自手册规范。简洁中文。

${context}`),
    new HumanMessage(state.question),
  ]);
  return {
    answer: String(res.content),
    llmCalls: 1,
    tokens: res.usage_metadata?.total_tokens ?? 0,
  };
}

const graph = new StateGraph(RouterState)
  .addNode("classify", classifyNode)
  .addNode("manual", manualNode)
  .addNode("realtime", realtimeNode)
  .addNode("synthesize", synthesizeNode)
  .addEdge(START, "classify")
  // direct 直接进合成；其余按 route 分流
  .addConditionalEdges("classify", (s) => s.plan.route, {
    manual: "manual",
    realtime: "realtime",
    both: "manual",
    direct: "synthesize",
  })
  // 手册查完了，如果计划要求两者都要，再去取实时数据
  .addConditionalEdges("manual", (s) => (s.plan.route === "both" ? "realtime" : "synthesize"), {
    realtime: "realtime",
    synthesize: "synthesize",
  })
  .addEdge("realtime", "synthesize")
  .addEdge("synthesize", END)
  .compile();

async function runRouter(q) {
  const t0 = Date.now();
  const state = await graph.invoke({ question: q });
  const sources = [];
  if (state.plan.route === "manual" || state.plan.route === "both") sources.push("手册");
  if (state.plan.route === "realtime" || state.plan.route === "both") sources.push("实时");
  return {
    answer: state.answer,
    stat: { llmCalls: state.llmCalls, total: state.tokens },
    tools: sources.sort(),
    route: state.plan.route,
    ms: Date.now() - t0,
  };
}

// ------------------------------------------------------------
// 对照跑
// ------------------------------------------------------------
const fmt = (need) => (need.length ? need.join("+") : "不调工具");

const totals = { aTokens: 0, bTokens: 0, aLlm: 0, bLlm: 0, aRight: 0, bRight: 0 };

for (const [i, c] of CASES.entries()) {
  console.log("=".repeat(72));
  console.log(`第 ${i + 1} 题：${c.q}`);
  console.log(`该用的数据源：${fmt(c.need)}`);

  const a = await runAgent(c.q);
  const b = await runRouter(c.q);

  const aSources = [...new Set(a.tools.map((t) => SOURCE_OF_TOOL[t]).filter(Boolean))].sort();
  const okA = JSON.stringify(aSources) === JSON.stringify([...c.need].sort());
  const okB = JSON.stringify(b.tools) === JSON.stringify([...c.need].sort());

  console.log(`\nA 全自主 Agent  工具=[${a.tools.join(", ") || "无"}]  LLM ${a.stat.llmCalls} 次  token ${a.stat.total}  ${a.ms}ms  数据源${okA ? "选对" : "选错"}`);
  console.log(`   要点命中：${hitRate(a.answer, c.must)}`);
  console.log(`B 显式路由      route=${b.route}  LLM ${b.stat.llmCalls} 次  token ${b.stat.total}  ${b.ms}ms  数据源${okB ? "选对" : "选错"}`);
  console.log(`   要点命中：${hitRate(b.answer, c.must)}`);
  console.log(`   B 的回答：${b.answer.replace(/\s+/g, " ").slice(0, 130)}…`);
  console.log();

  totals.aTokens += a.stat.total;
  totals.bTokens += b.stat.total;
  totals.aLlm += a.stat.llmCalls;
  totals.bLlm += b.stat.llmCalls;
  totals.aRight += okA ? 1 : 0;
  totals.bRight += okB ? 1 : 0;
}

console.log("=".repeat(72));
console.log(`共 ${CASES.length} 题。`);
console.log(`A 全自主 Agent：累计 LLM ${totals.aLlm} 次，token ${totals.aTokens}，数据源选对 ${totals.aRight}/${CASES.length}`);
console.log(`B 显式路由　　：累计 LLM ${totals.bLlm} 次，token ${totals.bTokens}，数据源选对 ${totals.bRight}/${CASES.length}`);
console.log(`B 相对 A 省 token：${Math.round((1 - totals.bTokens / totals.aTokens) * 100)}%`);
console.log("\n说明：A 的 token 是整条轨迹累计（含反复检索回来的大段手册原文，每轮还要重发一遍），");
console.log("      B 的 token 只有「分类一次 + 合成一次」两次调用，取数内容由代码精确控制。");