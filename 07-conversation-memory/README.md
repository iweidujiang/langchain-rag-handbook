# 07 · 对话记忆与上下文管理

配套文章：《从单轮到多轮：对话记忆 + 上下文管理 + 追问改写实战》

## 前置条件

- Node.js ≥ 18（推荐 20+）
- DeepSeek API Key（对话模型 `deepseek-flash`）
- Ollama + `bge-m3`（Demo 4 需要，`ollama pull bge-m3`）
- ChromaDB 容器已启动，且 `ops_manual` collection 已入库（跑过 `06-chroma-and-rag` 的 `npm run chroma-store`）

```bash
docker run -d --name chroma -p 8000:8000 \
  -v ./chroma-data:/chroma/chroma \
  -e IS_PERSISTENT=TRUE \
  chromadb/chroma:latest
```

## 安装与配置

```bash
npm install --legacy-peer-deps
cp .env.example .env   # 填入 OPENAI_API_KEY
```

## 四个 Demo

```bash
npm run memory    # Demo 1：无记忆 vs 有记忆，看指代消解
npm run session   # Demo 2：会话隔离 + JSON 落盘 + 重启恢复
npm run budget    # Demo 3：全量 / 滑动窗口 / 摘要压缩，真实 token 对照
npm run rag       # Demo 4：多轮 RAG，追问改写后再检索
```

## 目录结构

```
07-conversation-memory/
├── package.json
├── .env.example
├── .gitignore
├── README.md
├── .history/                  # Demo 2 自动生成，会话历史落盘
│   └── sessions.json
└── src/
    ├── memory-basic.mjs       # Demo 1
    ├── session-store.mjs      # Demo 2
    ├── context-budget.mjs     # Demo 3
    └── rag-multi-turn.mjs     # Demo 4
```

## 关键 API

- `MessagesPlaceholder("chat_history")` —— 在 Prompt 里给历史留一个插槽
- `HumanMessage` / `AIMessage` / `SystemMessage` —— 手工维护历史数组
- `FileSystemChatMessageHistory`（`@langchain/community/stores/message/file_system`）—— 按 sessionId 落盘
- `createHistoryAwareRetriever`（`langchain/chains/history_aware_retriever`）—— 追问改写 + 检索
- `response.usage_metadata.input_tokens` —— 拿真实 token 数，不要靠字符估算

## 注意

`RunnableWithMessageHistory`、`ConversationBufferMemory` 这些在 Python 教程里常见的类，
在 LangChain.js 0.3 里**没有导出**。本目录用 `MessagesPlaceholder` + 手工维护数组
或 `FileSystemChatMessageHistory` 实现同等能力。