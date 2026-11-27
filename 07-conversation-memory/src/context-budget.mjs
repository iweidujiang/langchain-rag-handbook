import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";
import { HumanMessage, AIMessage, SystemMessage } from "@langchain/core/messages";
import "dotenv/config";

// ============================================================
// Demo 3：上下文预算 —— 全量 vs 滑动窗口 vs 摘要压缩
// 用同一份对话记录做对照，唯一变量是「历史怎么裁剪」
// 关键信息故意埋在第 2 轮，用来检验裁剪会不会把要点丢掉
// ============================================================

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

// 构造的值班对话样本（10 轮）。第 2 轮埋了工号和设备编号，后面的追问都依赖它
const transcript = [
  ["你好，我是今晚的值班员。", "你好，请问有什么可以帮你？"],
  ["我是马鞍山机房，工号 C3072，今晚要处理 3 号蓄电池组。", "已记录：马鞍山机房，工号 C3072，3 号蓄电池组。请问具体什么情况？"],
  ["温升告警，现在 38 度。", "38℃ 属于温升告警。先核查机房环境温度与空调运行状态，不要直接断开电池组。"],
  ["空调看了，是正常的。", "空调正常的话，下一步把均充改为浮充，并记录单体电压。"],
  ["均充改浮充怎么操作？", "在开关电源监控模块里把充电模式从均充切到浮充，切换后记录各单体电压。"],
  ["浮充电压多少算正常？", "资料中未提及具体数值，建议参照该型号电池组的厂家说明书。"],
  ["连接条要不要测？", "要。用红外测温仪逐节测量连接条温度，找出明显偏高的节点。"],
  ["测出来第 7 节偏高 5 度。", "第 7 节连接条接触电阻可能增大，安排紧固或更换，并持续监测温度。"],
  ["现在升到 43 度了。", "接近 45℃ 阈值，做好上报准备。若超过 45℃ 且空调短时间无法恢复，需上报值班长申请临时降载。"],
  ["好的，我先盯着。", "收到。温度超过 45℃ 立即上报值班长并联系电源厂家，严禁高温状态下继续均充。"],
];

const toMessages = (pairs) =>
  pairs.flatMap(([q, a]) => [new HumanMessage(q), new AIMessage(a)]);

const fullHistory = toMessages(transcript);

const charCount = (msgs) => msgs.reduce((n, m) => n + String(m.content).length, 0);

// ------------------------------------------------------------
// 策略一：全量保留 —— 一条不丢，但越聊越贵
// ------------------------------------------------------------
const strategyFull = () => fullHistory;

// ------------------------------------------------------------
// 策略二：滑动窗口 —— 只留最近 N 条，早期信息直接蒸发
// ------------------------------------------------------------
const WINDOW_SIZE = 6; // 最近 3 轮
const strategyWindow = () => fullHistory.slice(-WINDOW_SIZE);

// ------------------------------------------------------------
// 策略三：摘要压缩 —— 旧消息压成一段摘要，近期消息原样保留
// ------------------------------------------------------------
const summarizePrompt = ChatPromptTemplate.fromMessages([
  [
    "system",
    `你是对话记录压缩器。把下面的值班对话压缩成一段不超过 150 字的摘要。
必须保留：用户身份、工号、机房名、涉及的设备编号、已确认的处置结论、未完成的待办事项。
丢弃寒暄和重复内容。只输出摘要正文，不要任何解释。`,
  ],
  ["human", "{dialogue}"],
]);

async function strategySummary() {
  const old = fullHistory.slice(0, -WINDOW_SIZE);
  const recent = fullHistory.slice(-WINDOW_SIZE);

  const dialogue = old
    .map((m) => `${m.getType() === "human" ? "用户" : "助手"}：${m.content}`)
    .join("\n");

  const res = await summarizePrompt.pipe(model).invoke({ dialogue });
  const summary = String(res.content).trim();

  return {
    messages: [new SystemMessage(`【早前对话摘要】\n${summary}`), ...recent],
    summary,
    summaryTokens: res.usage_metadata?.output_tokens ?? 0,
  };
}

// ------------------------------------------------------------
// 对照实验：同一个问题，三种历史，看谁答得对、谁花得少
// ------------------------------------------------------------
const answerPrompt = ChatPromptTemplate.fromMessages([
  ["system", "你是省级网管中心的值班助手。根据对话历史回答，控制在 60 字以内。历史里没有的信息就说「历史记录中未提及」。"],
  new MessagesPlaceholder("chat_history"),
  ["human", "{input}"],
]);

// 这个问题只有第 2 轮的信息能回答 —— 专门用来暴露滑动窗口的缺陷
const finalQuestion = "再报一遍我的工号和机房，以及我今晚负责哪组电池？";

async function run(name, messages, extra = "") {
  const res = await answerPrompt.pipe(model).invoke({
    chat_history: messages,
    input: finalQuestion,
  });
  const usage = res.usage_metadata ?? {};
  console.log(`【${name}】`);
  console.log(`  历史：${messages.length} 条 / ${charCount(messages)} 字符${extra}`);
  console.log(`  真实 input_tokens：${usage.input_tokens ?? "?"}，output_tokens：${usage.output_tokens ?? "?"}`);
  console.log(`  答：${res.content}\n`);
  return usage.input_tokens ?? 0;
}

console.log(`对话样本：${transcript.length} 轮，全量历史 ${fullHistory.length} 条 / ${charCount(fullHistory)} 字符`);
console.log(`追问：${finalQuestion}`);
console.log(`（正确答案：工号 C3072，马鞍山机房，3 号蓄电池组 —— 信息埋在第 2 轮）\n`);
console.log("=".repeat(64) + "\n");

const tFull = await run("策略一：全量保留", strategyFull());
const tWindow = await run("策略二：滑动窗口（最近 3 轮）", strategyWindow());

const { messages, summary, summaryTokens } = await strategySummary();
console.log(`压缩生成的摘要（${summary.length} 字符，花费 ${summaryTokens} output_tokens）：`);
console.log(`  ${summary}\n`);
const tSummary = await run("策略三：摘要压缩 + 最近 3 轮", messages);

console.log("=".repeat(64));
console.log("input_tokens 对照：");
console.log(`  全量保留：${tFull}`);
console.log(`  滑动窗口：${tWindow}（省 ${Math.round((1 - tWindow / tFull) * 100)}%，但丢了早期信息）`);
console.log(`  摘要压缩：${tSummary}（省 ${Math.round((1 - tSummary / tFull) * 100)}%，要点仍在）`);
console.log(`\n注：摘要压缩每轮要多花一次 LLM 调用（本次 ${summaryTokens} output_tokens），`);
console.log("    所以适合「长会话 + 高频追问」，短会话直接全量更划算。");