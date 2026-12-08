# 08 · RAG + Agent 融合

配套文章：《从问答到办事：RAG + Agent + 工具调用融合实战》

前面各自独立的两种能力——查文档的 RAG、查接口的 Tool——在这一篇合流。
知识库被包装成 Agent 的一个工具，模型开始自己判断「这次该查手册还是该调接口」。

## 前置条件

- Node.js ≥ 18（推荐 20+）
- DeepSeek API Key（`deepseek-flash`）
- Ollama + `bge-m3`（`ollama pull bge-m3`）
- ChromaDB 已启动且 `ops_manual` 已入库

```bash
# 启动 Chroma（带数据卷）
docker run -d --name chroma -p 8000:8000 \
  -v ./chroma-data:/chroma/chroma \
  -e IS_PERSISTENT=TRUE \
  chromadb/chroma:latest

# 若 collection 还没入库
cd ../06-chroma-and-rag && npm run chroma-store
```

## 安装与运行

```bash
npm install --legacy-peer-deps
cp .env.example .env    # 填入 OPENAI_API_KEY

npm run tool            # Demo 1：把知识库变成 Agent 的一个工具
npm run router          # Demo 2：全自主 ReAct vs 显式路由，6 题对照
npm run memory          # Demo 3：Agent 多轮记忆 + 历史折叠三策略
```

## 目录结构

```
08-rag-agent-fusion/
├── package.json
├── .env.example
├── .gitignore
├── README.md
└── src/
    ├── tools.mjs             # 共享件：search_manual 工具 + 轨迹统计辅助
    ├── rag-as-tool.mjs       # Demo 1
    ├── router-vs-agent.mjs   # Demo 2
    └── agent-memory.mjs      # Demo 3
```

## 跨目录复用

本目录直接 import 前两篇的实现，不重复造轮子：

- `../../04-tools-and-agents/src/tools.mjs` —— 三个实时数据工具
- `../../05-embeddings-and-vector-search/src/embeddings.mjs` —— Embedding 入口

> 副作用：Node 会加载两份物理隔离的 `@langchain/core`，跨副本的
> `instanceof ToolMessage` 一律返回 false。统计消息种类请用 `msg.getType()`，
> 不要用 `instanceof`。详见 `src/tools.mjs` 里的 `kindOf()`。

## 关键 API

- `tool(fn, { name, description, schema })` —— 把任意函数（含 Retriever）包成工具
- `createReactAgent({ llm, tools, prompt, checkpointer })` —— ReAct 循环
- `StateGraph` + `Annotation.Root` + `addConditionalEdges` —— 显式路由工作流
- `MemorySaver` + `configurable.thread_id` —— Agent 多轮记忆
- `prompt: (state) => messages` —— 发送前改写历史（`stateModifier` 的替代者，已废弃）

## 三条实测结论

- 全自主 Agent 准确但贵；显式路由省约一半 token，代价是分类器一旦判错就整条链路偏
- 折叠历史时**只能改 `content`**，不能换 `type` 或删消息，否则 400 `INVALID_TOOL_RESULTS`
- 折叠存根里写「如需详情请重新调用」会诱发重查，把省下的 token 又吃回去