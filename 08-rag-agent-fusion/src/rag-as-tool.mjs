import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage } from "@langchain/core/messages";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { allTools, describeTrace, countTokens, usedTools } from "./tools.mjs";
import "dotenv/config";

// ============================================================
// Demo 1：把知识库变成 Agent 的一个工具
// RAG 链是「每问必检」，Agent 是「该查才查」——这一步把检索从流程变成能力
// ============================================================

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

// 这段提示词是 Demo 1 的全部技术含量：
// 工具选择的判断标准写清楚，模型才不会乱调或漏调
const SYSTEM_PROMPT = `你是省级网管中心的值班助手，手上有两类数据源：

1. 实时数据工具（get_room_alerts / get_bandwidth_usage / get_current_time）
   —— 查机房当前告警数、链路当前利用率、现在几点。凡是「现在」「当前」「多少条」这类会变的事实，必须调工具，禁止凭记忆回答。

2. 规范知识库（search_manual）
   —— 查《值班手册》里的告警分级标准、响应与恢复时限、处置流程、割接窗口、交接要求。凡是「应该怎么做」「算几级」「多久之内」「有什么要求」这类制度性问题，必须查手册，禁止编造。

规则：
- 一个问题可能只需要其中一类，也可能两类都需要。需要几类就调几次，不要偷懒只调一个就作答。
- 手册里没有的内容，明确说「手册中未提及」。
- 最终回答用简洁中文，先给结论再给依据，并注明数据来自实时查询还是手册规范。`;

const agent = createReactAgent({ llm: model, tools: allTools, prompt: SYSTEM_PROMPT });

const questions = [
  { q: "一级告警的响应和恢复时限分别是多久？", expect: "只查手册" },
  { q: "合肥核心机房现在有多少条紧急告警？", expect: "只查实时" },
  { q: "芜湖接入机房的告警情况怎么样？按规范算几级告警，多久内必须响应？", expect: "实时 + 手册" },
  { q: "合肥核心机房和南京骨干机房现在哪个更严重？", expect: "实时 ×2" },
];

for (const [i, { q, expect }] of questions.entries()) {
  console.log("=".repeat(70));
  console.log(`第 ${i + 1} 题：${q}`);
  console.log(`（预期数据源：${expect}）\n`);

  const t0 = Date.now();
  const result = await agent.invoke({ messages: [new HumanMessage(q)] });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  const trace = describeTrace(result.messages);
  console.log(trace.length ? "执行轨迹：" : "执行轨迹：（没调任何工具，直接作答）");
  console.log(trace.join("\n"));

  const tools = usedTools(result.messages);
  const stat = countTokens(result.messages);
  console.log(`\n用到的工具：${tools.length ? tools.join(", ") : "无"}`);
  console.log(`消息 ${result.messages.length} 条，LLM 调用 ${stat.llmCalls} 次，token ${stat.total}（输入 ${stat.input} / 输出 ${stat.output}），耗时 ${elapsed}s`);

  console.log("\n回答：");
  console.log(result.messages.at(-1).content);
  console.log();
}