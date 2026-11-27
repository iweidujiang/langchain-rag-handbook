import { ChatOpenAI } from "@langchain/openai";
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import { FileSystemChatMessageHistory } from "@langchain/community/stores/message/file_system";
import "dotenv/config";

// ============================================================
// Demo 2：会话隔离 + 落盘持久化
// 记忆不能只放在进程内存里：多用户要互相隔离，进程重启要能接着聊
// FileSystemChatMessageHistory 按 sessionId 把消息写进一个 JSON 文件
// ============================================================

const model = new ChatOpenAI({
  model: process.env.OPENAI_MODEL || "deepseek-flash",
  temperature: 0,
});

const filePath = process.env.HISTORY_FILE || ".history/sessions.json";

const prompt = ChatPromptTemplate.fromMessages([
  ["system", "你是省级网管中心的值班助手。回答控制在 60 字以内。如果用户提到自己的身份或工号，后续回答要带上。"],
  new MessagesPlaceholder("chat_history"),
  ["human", "{input}"],
]);

const chain = prompt.pipe(model);

// 每个 sessionId 一个独立的 history 实例 —— 这就是「隔离」的全部实现
const getHistory = (sessionId) =>
  new FileSystemChatMessageHistory({ sessionId, userId: "noc", filePath });

async function ask(sessionId, question) {
  const history = getHistory(sessionId);
  const chat_history = await history.getMessages();

  const res = await chain.invoke({ chat_history, input: question });
  const answer = String(res.content);

  // 读出来 → 调用 → 写回去，三步缺一不可
  await history.addMessage(new HumanMessage(question));
  await history.addMessage(new AIMessage(answer));

  console.log(`[${sessionId}] 问：${question}`);
  console.log(`[${sessionId}] 历史 ${chat_history.length} 条 → 答：${answer}\n`);
  return answer;
}

// 每次跑都从干净状态开始，方便重复验证
for (const id of ["zhangsan", "lisi"]) {
  await getHistory(id).clear();
}

console.log("=== 两个会话各自聊自己的话题 ===\n");
await ask("zhangsan", "我是合肥机房值班员，工号 A1024。蓄电池发烫第一步查什么？");
await ask("lisi", "我是传输网管室的，工号 B2048。常规割接窗口是什么时候？");

console.log("=== 交叉追问：验证会话之间不会串味 ===\n");
await ask("zhangsan", "我的工号是多少？");
await ask("lisi", "我的工号是多少？");
await ask("zhangsan", "刚才那个割接窗口是几点？"); // 张三从没聊过割接，应该答不上来

console.log("=".repeat(64));
console.log("=== 模拟进程重启：丢掉内存里的所有变量，只靠文件恢复 ===\n");

// 这里刻意不复用上面任何对象，重新 new 一个 history，模拟新进程
const revived = getHistory("zhangsan");
const restored = await revived.getMessages();
console.log(`从 ${filePath} 读回 zhangsan 的历史：${restored.length} 条消息`);
for (const m of restored) {
  const role = m.getType() === "human" ? "用户" : "助手";
  console.log(`  ${role}：${String(m.content).slice(0, 50)}${String(m.content).length > 50 ? "…" : ""}`);
}

console.log();
const res = await chain.invoke({
  chat_history: restored,
  input: "再确认一遍我的工号，以及我刚才问的是什么设备问题？",
});
console.log(`重启后追问：${res.content}`);

console.log("\n".concat("=".repeat(64)));
const all = await getHistory("zhangsan").getAllSessions();
console.log(`文件里当前共 ${all.length} 个会话：${all.map((s) => s.id).join(", ")}`);
console.log(`落盘位置：${filePath}（生产环境请换成 Redis / PostgreSQL，接口不变）`);