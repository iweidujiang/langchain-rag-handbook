import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { MemorySaver } from "@langchain/langgraph";
import { searchManualTool, realtimeTools, usedTools } from "./tools.mjs";
import "dotenv/config";

// ============================================================
// Demo 3：给 Agent 装上记忆，再管住记忆的两宗罪
//   一宗「臃肿」：工具返回的大段手册原文永久留在历史里，每轮重发
//   二宗「过期」：上一轮查到的告警数，这一轮还在引用
// checkpointer 负责「存」，prompt 钩子负责「发」——两者可以不一样
// 三种策略实测对照，结论可能和直觉相反
// ============================================================

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

const tools = [...realtimeTools, searchManualTool];

const TURNS = [
  "合肥核心机房现在什么情况？",
  "UPS 电池组温度过高这条，手册里要求怎么处置？",
  "那要是接入机房 OLT 掉线影响 320 户，按规范算几级？",
  "合肥核心机房现在还是 3 条紧急告警吗？", // 时效性陷阱：该重查，而不是引用历史
];

const kindOf = (m) => (typeof m.getType === "function" ? m.getType() : m.constructor.name);

const sizeOf = (m) =>
  (Array.isArray(m.content) ? JSON.stringify(m.content) : String(m.content)).length;

const RULES = `你是省级网管中心的值班助手。
- 会变的事实（机房当前告警数、链路当前利用率、现在几点）必须调用实时工具查询。
- 制度规范（分级标准、处置流程、时限、割接窗口）必须调用 search_manual 查《值班手册》。
- 【时效性硬性要求】实时数据有时效性。用户再次问起同一个机房的当前状态时，
  即使历史里已有查询结果，也必须重新调用实时工具，禁止引用旧数值。`;

const KEEP_RECENT_TOOL_MESSAGES = 1;

// ------------------------------------------------------------
// 折叠钩子
// prompt 除了字符串/消息，还能是一个函数：接收完整 state，返回真正发给模型的消息列表。
// 于是「存什么」和「发什么」被拆开：checkpointer 存全量，钩子发精简版。
// （0.2.46 之前这个钩子叫 stateModifier / messageModifier，现已废弃）
//
// 两条铁律：
//  1. 折叠的只能是 content，不能换 type、不能删消息。OpenAI 兼容接口硬性要求
//     「带 tool_calls 的 assistant 消息后面必须跟着逐条回应每个 tool_call_id 的
//     tool 消息」，把 ToolMessage 换成 SystemMessage 会立刻 400 INVALID_TOOL_RESULTS。
//  2. 存根里要不要写「如需详情请重新调用」，是一个有成本的决策 —— 见 RECALL_HINT。
// ------------------------------------------------------------
function makePromptFn({ fold, recallHint }) {
  return (state) => {
    const messages = state.messages ?? [];
    const toolIndexes = messages
      .map((m, i) => (kindOf(m) === "tool" ? i : -1))
      .filter((i) => i >= 0);
    const staleSet = new Set(
      toolIndexes.slice(0, Math.max(0, toolIndexes.length - KEEP_RECENT_TOOL_MESSAGES))
    );

    const out = [];
    for (const [i, m] of messages.entries()) {
      if (!fold || !staleSet.has(i)) {
        out.push(m);
        continue;
      }
      const original = sizeOf(m);
      const gist = String(m.content).replace(/\s+/g, " ").slice(0, 60);
      const stub = recallHint
        ? `（本条 ${m.name} 返回已折叠，原文 ${original} 字。要点：${gist}。如需完整内容请重新调用该工具。）`
        : `（本条 ${m.name} 返回已折叠，原文 ${original} 字。要点：${gist}。）`;

      // 用 m.constructor 保证与原消息同类；跨包时 instanceof 判定会失真
      out.push(
        new m.constructor({
          content: stub,
          tool_call_id: m.tool_call_id,
          name: m.name,
          id: m.id,
        })
      );
    }
    return [new SystemMessage(RULES), ...out];
  };
}

const POLICIES = [
  { key: "A", name: "不折叠（历史原样全发）", opts: { fold: false }, thread: "t-plain" },
  {
    key: "B",
    name: "折叠旧工具返回 + 提示可重查",
    opts: { fold: true, recallHint: true },
    thread: "t-fold-recall",
  },
  {
    key: "C",
    name: "折叠旧工具返回，但不提示重查",
    opts: { fold: true, recallHint: false },
    thread: "t-fold-quiet",
  },
];

const results = [];
const agents = {};

for (const p of POLICIES) {
  console.log(`\n${"=".repeat(70)}`);
  console.log(`【策略 ${p.key}】${p.name}`);
  console.log("=".repeat(70));

  const agent = createReactAgent({
    llm: model,
    tools,
    prompt: makePromptFn(p.opts),
    checkpointer: new MemorySaver(),
  });

  agents[p.key] = { agent, thread: p.thread };
  let prevLen = 0;
  let totalTokens = 0;
  let toolCalls = 0;

  for (const [i, question] of TURNS.entries()) {
    const result = await agent.invoke(
      { messages: [new HumanMessage(question)] },
      { configurable: { thread_id: p.thread } }
    );
    const msgs = result.messages;
    const fresh = msgs.slice(prevLen);

    let turnTokens = 0;
    for (const m of fresh) {
      if (kindOf(m) === "ai") turnTokens += m.usage_metadata?.total_tokens ?? 0;
    }
    const turnTools = usedTools(fresh);
    toolCalls += turnTools.length;
    prevLen = msgs.length;
    totalTokens += turnTokens;

    console.log(`\n第 ${i + 1} 轮：${question}`);
    console.log(`  累计历史 ${msgs.length} 条 / ${msgs.reduce((n, m) => n + sizeOf(m), 0)} 字符`);
    console.log(`  本轮 token ${turnTokens}，调用工具：${turnTools.join(", ") || "无"}`);
    console.log(`  回答：${String(result.messages.at(-1).content).replace(/\s+/g, " ").slice(0, 120)}…`);
  }

  results.push({ ...p, totalTokens, toolCalls, finalCount: prevLen });
  console.log(`\n→ 策略 ${p.key}：四轮累计 ${totalTokens} token，工具调用 ${toolCalls} 次，历史 ${prevLen} 条`);
}

// ------------------------------------------------------------
// 历史体检：把存下来的每条消息体积摊开看，谁在吃字符一目了然
// 直接读策略 A（不折叠）跑完后的 checkpointer 状态，不必重跑一遍
// ------------------------------------------------------------
const { agent: plainRef, thread: plainThread } = agents.A;
const probeState = await plainRef.getState({ configurable: { thread_id: plainThread } });
console.log(`\n${"=".repeat(70)}`);
console.log("【策略 A 的完整历史明细】—— 存储侧的真相（折叠只影响发送，不影响这里）");
console.log("=".repeat(70));
let stored = 0;
for (const [i, m] of probeState.values.messages.entries()) {
  const tag = kindOf(m) === "tool" ? `工具 ${m.name}` : kindOf(m) === "ai" ? "AI" : "用户";
  stored += sizeOf(m);
  console.log(`  ${String(i + 1).padStart(2)}  ${tag.padEnd(22)} ${String(sizeOf(m)).padStart(5)} 字`);
}
console.log(`  合计 ${probeState.values.messages.length} 条 / ${stored} 字`);

console.log(`\n${"=".repeat(70)}`);
console.log("三组对照：");
for (const r of results) {
  console.log(
    `  ${r.key} ${r.name.padEnd(26)} token ${String(r.totalTokens).padStart(6)}  工具 ${r.toolCalls} 次  历史 ${r.finalCount} 条`
  );
}
const base = results[0].totalTokens;
console.log(`\n相对 A：B ${Math.round((1 - results[1].totalTokens / base) * 100)}%，C ${Math.round((1 - results[2].totalTokens / base) * 100)}%`);
console.log("（负数表示更贵。折叠省下的字，可能被诱发的重查加倍还回去了。）");