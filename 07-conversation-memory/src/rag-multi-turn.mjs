import { Chroma } from "@langchain/community/vectorstores/chroma";
import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";
import { StringOutputParser } from "@langchain/core/output_parsers";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import { createHistoryAwareRetriever } from "langchain/chains/history_aware_retriever";
import { getEmbeddings } from "../../05-embeddings-and-vector-search/src/embeddings.mjs";
import "dotenv/config";

// ============================================================
// Demo 4：多轮 RAG —— 追问必须先「改写」成独立问题，再去检索
// 因为向量检索只看当前 query 的字面语义，它不知道「那」「这种情况」指什么
// ============================================================

const { embeddings } = await getEmbeddings();
const store = await Chroma.fromExistingCollection(embeddings, {
  collectionName: process.env.CHROMA_COLLECTION || "ops_manual",
  url: process.env.CHROMA_URL || "http://localhost:8000",
});
const retriever = store.asRetriever({ k: 3 });

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

// ------------------------------------------------------------
// 改写提示：把带指代的追问，还原成一个不依赖上下文也能检索的问题
// ------------------------------------------------------------
const rephrasePrompt = ChatPromptTemplate.fromMessages([
  [
    "system",
    `根据对话历史，把用户最新一句话改写成一个「不依赖上下文也能独立检索」的问题。
要求：
1. 补全被省略的主语、设备名、场景（把「那」「这种情况」「它」替换成具体对象）
2. 保留用户真正想问的点，不要扩写成新问题
3. 只输出改写后的问题本身，不要解释，不要加引号
如果最新一句话本身已经完整，原样输出。`,
  ],
  new MessagesPlaceholder("chat_history"),
  ["human", "{input}"],
]);

const historyAwareRetriever = await createHistoryAwareRetriever({
  llm: model,
  retriever,
  rephrasePrompt,
});

const brief = (docs) =>
  docs.map((d, i) => `  [${i + 1}] ${d.pageContent.replace(/\s+/g, " ").slice(0, 46)}…`).join("\n");

// ------------------------------------------------------------
// 第一部分：对照实验 —— 同一个追问，改写前后的检索结果差多少
// ------------------------------------------------------------
const history = [
  new HumanMessage("蓄电池组温升异常要怎么处理？"),
  new AIMessage("先核查机房环境温度与空调运行状态，再把均充改为浮充并记录单体电压，最后用红外测温仪逐节测量连接条温度。[来源: 运维手册.md]"),
];
const followUp = "那如果空调已经确认正常呢？";

console.log("=== 对照：追问直接检索 vs 改写后检索 ===\n");
console.log(`对话历史：用户问过「${history[0].content}」`);
console.log(`本轮追问：${followUp}\n`);

const naiveDocs = await retriever.invoke(followUp);
console.log(`【不改写】拿「${followUp}」直接检索，命中：`);
console.log(brief(naiveDocs));

// 单独跑一次改写，把中间结果打出来给读者看
const rephrased = String(
  (await rephrasePrompt.pipe(model).invoke({ chat_history: history, input: followUp })).content
).trim();
console.log(`\n【改写后】独立问题：${rephrased}`);
const smartDocs = await retriever.invoke(rephrased);
console.log("命中：");
console.log(brief(smartDocs));

// ------------------------------------------------------------
// 第二部分：完整多轮 RAG 链，连跑三轮
// ------------------------------------------------------------
const answerPrompt = ChatPromptTemplate.fromMessages([
  [
    "system",
    `你是省级网管中心的值班专家。根据参考资料和对话历史回答用户问题。
资料里没有就说「资料中未提及」，不要编造。回答带上出处（[来源: xxx]），控制在 100 字以内。

参考资料：
{context}`,
  ],
  new MessagesPlaceholder("chat_history"),
  ["human", "{input}"],
]);

const formatDocs = (docs) =>
  docs.map((d, i) => `[${i + 1}] ${d.pageContent}\n   来源: ${d.metadata.source || "未知"}`).join("\n\n");

// 一条链搞定：改写 → 检索 → 拼装 → 生成
async function ask(question, chatHistory) {
  const docs = await historyAwareRetriever.invoke({ input: question, chat_history: chatHistory });
  const res = await answerPrompt.pipe(model).pipe(new StringOutputParser()).invoke({
    context: formatDocs(docs),
    chat_history: chatHistory,
    input: question,
  });
  return { answer: res, docs };
}

console.log("\n" + "=".repeat(64));
console.log("=== 完整多轮 RAG：三轮连续追问 ===\n");

const chatHistory = [];
const questions = [
  "蓄电池组温升异常要怎么处理？",
  "那如果空调已经确认正常呢？",
  "这种情况下还能继续均充吗？",
];

for (const [i, q] of questions.entries()) {
  const { answer, docs } = await ask(q, chatHistory);
  console.log(`第 ${i + 1} 轮 问：${q}`);
  console.log(`  检索命中 ${docs.length} 段`);
  console.log(`  答：${answer}\n`);

  chatHistory.push(new HumanMessage(q));
  chatHistory.push(new AIMessage(answer));
}

console.log("=".repeat(64));
console.log(`会话结束，chat_history 共 ${chatHistory.length} 条消息。`);
console.log("要点：改写只服务于「检索」，生成时仍然把原始追问 + 完整历史一起给模型。");