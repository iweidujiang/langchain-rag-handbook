import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { Chroma } from "@langchain/community/vectorstores/chroma";
import { getEmbeddings } from "../../05-embeddings-and-vector-search/src/embeddings.mjs";
import { tools as realtimeTools } from "../../04-tools-and-agents/src/tools.mjs";
import "dotenv/config";

// ============================================================
// 共享件：把知识库检索包成一个工具，外加几个统计小函数
// 三个 Demo 都用这一套，避免重复连 Chroma
// ============================================================

const { embeddings } = await getEmbeddings();

const store = await Chroma.fromExistingCollection(embeddings, {
  collectionName: process.env.CHROMA_COLLECTION || "ops_manual",
  url: process.env.CHROMA_URL || "http://localhost:8000",
});

const retriever = store.asRetriever({ k: 3 });

// ------------------------------------------------------------
// 关键一步：Retriever → Tool
// 前面 RAG 链里检索是「固定动作」，每问必答；
// 包成工具后它变成「可选项」，由模型自己判断这次要不要查手册
// ------------------------------------------------------------
export const searchManualTool = tool(
  async ({ query }) => {
    const docs = await retriever.invoke(query);
    if (docs.length === 0) return "知识库中没有检索到相关内容。";
    return docs
      .map((d, i) => `[${i + 1}] ${d.pageContent.trim()}\n     来源: ${d.metadata.source || "未知"}`)
      .join("\n\n");
  },
  {
    name: "search_manual",
    description:
      "检索《省级网管中心值班手册》。用于回答制度、规范、流程、分级标准、响应时限、割接窗口、交接要求类问题。" +
      "输入必须是不依赖上下文的完整检索问题，不要出现「它」「这种情况」「那样」等指代。",
    schema: z.object({
      query: z.string().describe("完整的检索问题，例如「OLT 掉线影响 300 户属于几级告警」"),
    }),
  }
);

// 实时数据工具直接复用运维那篇的实现，接口形状与真实系统一致
export { realtimeTools };

export const allTools = [...realtimeTools, searchManualTool];

// ------------------------------------------------------------
// 统计辅助：把 Agent 的执行轨迹压成几行可读文本
//
// 注意：这里一律用 msg.getType() 判定消息种类，不用 `instanceof`。
// 因为本文件跨目录复用了 04 篇的工具，Node 会加载两份物理隔离的
// @langchain/core（外加 ESM/CJS 双份），跨副本的 instanceof 一律返回 false。
// ------------------------------------------------------------
const kindOf = (msg) => (typeof msg.getType === "function" ? msg.getType() : msg.constructor.name);

export function describeTrace(messages) {
  const lines = [];
  for (const msg of messages) {
    if (kindOf(msg) === "ai" && msg.tool_calls?.length) {
      for (const call of msg.tool_calls) {
        lines.push(`  调用 ${call.name}(${JSON.stringify(call.args)})`);
      }
    } else if (kindOf(msg) === "tool") {
      const text = String(msg.content).replace(/\s+/g, " ");
      lines.push(`  ← ${msg.name} 返回 ${text.length} 字：${text.slice(0, 52)}…`);
    }
  }
  return lines;
}

// 累计整条轨迹的真实 token 开销（DeepSeek 返回的计费数据）
export function countTokens(messages) {
  let input = 0;
  let output = 0;
  let llmCalls = 0;
  for (const msg of messages) {
    if (kindOf(msg) === "ai") {
      llmCalls += 1;
      input += msg.usage_metadata?.input_tokens ?? 0;
      output += msg.usage_metadata?.output_tokens ?? 0;
    }
  }
  return { llmCalls, input, output, total: input + output };
}

export const usedTools = (messages) => {
  const names = new Set();
  for (const msg of messages) {
    if (kindOf(msg) === "tool") names.add(msg.name);
  }
  return [...names].sort();
};