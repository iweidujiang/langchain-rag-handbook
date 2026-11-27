import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import "dotenv/config";

// ============================================================
// Demo 1：模型本身没有记忆 —— 记忆是你每次请求时「重新喂」进去的
// 控制变量：两种模式用完全相同的 system 提示和资料，唯一差别是有没有 chat_history
// ============================================================

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

// 两种模式共用的资料，确保答案差异只来自「有没有历史」
const MANUAL_EXCERPT = `【参考资料：蓄电池组温升异常处置】
发现温升告警不要直接断开电池组，否则市电中断时开关电源将失去后备保障。
正确顺序是：先核查机房环境温度与空调运行状态，再把均充改为浮充并记录单体电压，
最后用红外测温仪逐节测量连接条温度，找出明显偏高的节点。
当电池组温度超过 45℃，且空调短时间无法恢复时，应上报值班长申请临时降载，
同时联系电源厂家到场。严禁在高温状态下继续均充。`;

const SYSTEM = `你是省级网管中心的值班专家。只根据下面这份参考资料回答，资料里没有就说「资料中未提及」。
回答控制在 80 字以内。

${MANUAL_EXCERPT}`;

// 三轮追问：第 2、3 轮都带指代/省略，答案明明在资料里，但脱离历史就找不到
const turns = [
  "蓄电池组温升异常，处置的第一步是什么？",
  "那一步要是正常呢？",
  "改完之后还要记录什么？",
];

const prompt = ChatPromptTemplate.fromMessages([
  ["system", SYSTEM],
  new MessagesPlaceholder("chat_history"),
  ["human", "{input}"],
]);

const chain = prompt.pipe(model);

// 统计一次调用真正发出去多少内容
const measure = (messages) => ({
  条数: messages.length,
  字符数: messages.reduce((n, m) => n + String(m.content).length, 0),
});

console.log("=== 模式 A：无记忆（每轮只发当前问题）===\n");
for (const [i, q] of turns.entries()) {
  const messages = await prompt.formatMessages({ chat_history: [], input: q });
  const res = await chain.invoke({ chat_history: [], input: q });
  const stat = measure(messages);
  console.log(`第 ${i + 1} 轮 问：${q}`);
  console.log(`  发送：${stat.条数} 条消息 / ${stat.字符数} 字符，input_tokens=${res.usage_metadata?.input_tokens ?? "?"}`);
  console.log(`  答：${res.content}\n`);
}

console.log("=".repeat(64));
console.log("=== 模式 B：有记忆（每轮把历史一起发）===\n");

// 记忆就是一个数组：你问一句、它答一句，都往里追加
const history = [];
for (const [i, q] of turns.entries()) {
  const messages = await prompt.formatMessages({ chat_history: history, input: q });
  const res = await chain.invoke({ chat_history: history, input: q });
  const stat = measure(messages);
  console.log(`第 ${i + 1} 轮 问：${q}`);
  console.log(`  发送：${stat.条数} 条消息 / ${stat.字符数} 字符，input_tokens=${res.usage_metadata?.input_tokens ?? "?"}`);
  console.log(`  答：${res.content}\n`);

  // 关键两行：把这一轮的问答追加进历史，下一轮才「记得」
  history.push(new HumanMessage(q));
  history.push(new AIMessage(String(res.content)));
}

console.log("=".repeat(64));
console.log(`三轮结束后，history 数组长度：${history.length} 条消息`);
console.log("注意模式 B 的字符数逐轮增长 —— 这就是 Demo 3 要治理的「上下文预算」问题。");