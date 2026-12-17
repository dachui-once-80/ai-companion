# 阶段 0：项目现状审计

审计对象：工作区 HEAD `1074393`（`test: isolate consolidation browser checks from the live app and database`）。
审计方式：只读源码与安全的本地检查。未改业务代码、配置、依赖、数据库或部署文件。未调用模型，未跑迁移，未启动服务。

已有文档 `docs/audit/ARCHITECTURE.md`、`docs/audit/BASELINE.md`、`docs/audit/FEATURE_MATRIX.md` 写于 2026-10-15 前后，并注明对照当时的 `3e9dd05` 与「未提交的阶段 1–6」。那些结论里的「无鉴权」「无 Playwright」「阶段 1–6 仍在工作区」与当前 HEAD 不符。`docs/功能说明.md` 更接近现在的产品行为，但是说明而不是调用链证据。本报告以当前源码为准，旧文档只作对照，不覆盖。

证据等级用词：

- **已确认实现**：源码里有写入、读取，并且产品路径会走到。
- **部分实现**：有实现，但范围比名称窄，或有一条明显受限的路径。
- **尚未发现实现**：在已检查范围内没有找到可运行路径。不因此判定为缺陷。
- **证据不足**：看得到相关代码，但没有在本次用运行结果证实。

## 1. 执行摘要

这是一个本地、单用户、以语音为主的陪伴应用。浏览器没有文字输入框。用户点「呼叫」后，麦克风经本机 WebSocket 代理进入 Gemini Live；回复是音频，转写只用于界面、上一场记录和事后整理。

人格正文只有一份，在服务端常量里，不进数据库。长期记忆、情绪、远近、念头、留言和待办都有独立存储和产品路径。一场语音里的多轮上下文交给 Gemini Live 会话；挂断后模型看不到上一场逐句原文，只能看到截断后的记忆、念头、心情和留言。

和陪伴感直接相关、已经能从代码定位的问题：

1. 人格示例要求被问时间时说「看不到时钟」，连线提示却写入精确钟点。这是已确认的指令冲突。
2. 一句正在说的话触发的相关记忆，在转写之后约 500ms 才异步注入，而且不结束当前回合。这一轮已经开始的回答不保证看得到它。
3. 心情、看法、在场、相关记忆都以 `role: "user"` 写进同一条 Live 会话。真实用户话语和内部说明共用一个角色。
4. Git 历史里仍有曾跟踪的运行时 `companion.db`（最大约 76KB）。当前工作树已停止跟踪。本审计未打开这些文件。

旧审计里的「接口无鉴权」已经不再成立：服务监听 `127.0.0.1:3000`，除 `GET /health` 外要求 Bearer 令牌，开发时由 Vite 代理注入，不打进前端包。

## 2. 项目技术栈与目录结构

### 技术栈摘要

| 层 | 实际使用 |
| --- | --- |
| 语言 | TypeScript。根 `package.json` 的 `packageManager` 为 `pnpm@10.33.0`。 |
| 前端 | React 19、Vite 8。入口 `apps/web/src/main.tsx`、`apps/web/src/App.tsx`。 |
| 后端 | Express 5，`tsx watch src/index.ts`。没有单独的生产构建脚本。 |
| 数据库 | SQLite，`better-sqlite3`。ORM 为 Drizzle。连接在 `apps/server/src/db/index.ts`，默认文件 `companion.db`。 |
| 模型 | 只有 Google Gemini，SDK `@google/genai`。Live：`gemini-3.8-live`。整理与情绪：`gemini-3.8-flash`。检索嵌入：`gemini-embedding-001`。检索判定：`gemini-flash-lite-latest`。 |
| 其他外部服务 | 天气 Open-Meteo。搜索 Tavily。没有第二条聊天模型。源码里被注释的 `OPENAI_API_KEY` 没有调用点。 |
| 通信 | 浏览器请求相对路径 `/api`。开发时 Vite 把 `/api` 代理到 `127.0.0.1:3000`，并附上访问令牌。语音走 WebSocket `/api/gemini/live-proxy`。 |
| 测试 | 手写 `*.check.ts` 加 `tsx`。另有 Playwright，只覆盖整理队列的浏览器场景，不覆盖真实通话。没有 GitHub Actions。 |

### 核心目录

| 路径 | 作用 |
| --- | --- |
| `apps/web/src` | 见面页、记忆面板、上一场对话、Live 客户端、提示词组装。 |
| `apps/web/scripts` | 前端纯函数与整理队列检查。 |
| `apps/web/e2e` | Playwright：整理拦截、刷新恢复、同源、启动排空。 |
| `apps/server/src` | HTTP、鉴权、记忆、情绪、人格、留言、待办、Live 代理。 |
| `apps/server/src/scripts` | 离线断言。带 `.live.ts` 的脚本会打真实 Gemini，本次未运行。 |
| `apps/server/drizzle` | SQL 迁移 `0000`–`0010`，含整理收据表。 |
| `apps/server/src/db` | Schema 与 SQLite 连接。 |
| `scripts` | `dev-with-token.mjs`，从 `.local/companion-token` 注入令牌后启动。 |
| `docs/audit` | 2026-10-15 前后的架构审计，部分结论已过时。 |
| `docs/功能说明.md` | 当前产品说明。未纳入 Git。 |

工作区是 pnpm workspace，`pnpm-workspace.yaml` 只包含 `apps/*`。没有公共包目录。

### 关键入口

| 文件 | 职责 |
| --- | --- |
| `apps/web/src/main.tsx` | 挂载 React。 |
| `apps/web/src/App.tsx` | 呼叫、挂断、转写展示、提醒轮询、留言轮询、情绪衰减。 |
| `apps/web/src/realtime/RealtimeClient.ts` | Live 连接、系统提示、工具、转写、整理交接。 |
| `apps/web/src/realtime/systemInstruction.ts` | `buildSystemInstruction`。 |
| `apps/server/src/index.ts` | Express 路由、15 秒定时器、Gemini 客户端。 |
| `apps/server/src/auth/accessToken.ts` | Bearer 校验与 Live 升级拒绝。 |
| `apps/server/src/companion/Persona.ts` | 唯一的人格正文 `PERSONA`。 |
| `apps/server/src/memory/MemoryManager.ts` | 上下文、检索、我们之间。 |
| `apps/server/src/memory/consolidate.ts` | 挂断后的整理提示词与写入。 |
| `apps/server/src/db/schema.ts` | 表结构。 |

### 模块依赖

浏览器不持有 `GEMINI_API_KEY`。`RealtimeClient.connect` 先 `GET /api/companion/identity`，再 `POST /api/gemini/token`，然后把 `@google/genai` 的 `baseUrl` 设为 `window.location.origin + /api/gemini/live-proxy`。服务端 `attachLiveProxyUpgrade` 在升级前校验令牌，再用代理转到 Gemini。

记忆、情绪、念头、整理走相对 `/api`。天气、搜索、待办也由 `RealtimeClient` 的工具处理函数请求相对 `/api`（当前源码里没有再写死 `http://localhost:3000` 作为产品调用地址；旧审计里的双基址描述已过时）。

`MemoryManager` 依赖 `MemoryStore`、`ThoughtStore` 和 `meaning.ts`。`index.ts` 在启动时把 `createGeminiMeaning` 传进去，所以线上检索会打 Gemini。没有 meaning 依赖时，`pick` 退回 `literalMatches`。

## 3. 核心调用链

产品只有一条对话入口：见面页的「呼叫」和麦克风。没有文字发送框，也没有第二条模型供应商。

### 一次呼叫

1. `App.tsx` 的 `connect` 新建 `RealtimeClient`，并 `setMessageHandler`。
2. `RealtimeClient.connect` 拉取身份（名字、曾用名、`PERSONA`）。
3. `POST /api/gemini/token` 换 30 分钟、一次使用的 ephemeral token。
4. 并行：`GET /api/memory/context`、`POST /api/affect/resume`、`GET /api/companion/thoughts/context`。
5. `buildSystemInstruction` 把人格、记忆、我们之间、心情、看法、未决、问题、时间和远近拼成一篇系统提示。
6. `ai.live.connect`，模型 `gemini-3.8-live`，只出音频，语音名 `Leda`，开启输入输出转写和 `proactivity.proactiveAudio`。
7. 麦克风 PCM 16 kHz 经 `sendRealtimeInput` 上行；下行 24 kHz 在浏览器播放。
8. 转写增量经 `input_transcript` / `output_transcript` 交给 `App.tsx` 的 `appendLine`，写入本场 `localStorage` 草稿。
9. 回合结束时，客户端把这一轮放进 `pendingDialogue`，再经 outbox 交给 `POST /api/memory/consolidate`。服务端用 `gemini-3.8-flash` 整理成记忆和念头。
10. 用户句还会 `POST /api/affect/appraise`。本地规则先评；不确定时再问模型。失败则保留本地结果。

同一场里的补充不重连：

- 隔了至少三小时且用户还没说话：`cueReunion` 把 `buildReunionOpening` 的提示发给模型，并 `turnComplete: true`。
- 心情变化：`injectMood`，`turnComplete: false`。
- 在场变化或用户那句还没被接上：`sendPresenceNote` / `nudgeReply`。
- 这句话像在提旧事：`GET /api/memory/relevant`，再 `injectBetween`，`turnComplete: false`。
- 模型发出 function call 后，`RealtimeClient.handleToolCall` 再请求本机 HTTP，然后 `sendToolResponse`。

工具名在 `sessionFunctionDeclarations`：`hold_view`、`rename_companion`、`remember_memory`、`forget_memory`、`recall_memory`、`get_weather`、`web_search`、`create_task`、`list_tasks`、`complete_task`、`delete_task`。

挂断后，`finishDraft` 把本场收成「上一场」。服务器上留下的是整理结果，不是逐句存档。

```mermaid
sequenceDiagram
  participant UI as App.tsx
  participant RTC as RealtimeClient.ts
  participant API as index.ts
  participant DB as SQLite
  participant G as Gemini Live

  UI->>RTC: connect()
  RTC->>API: GET /api/companion/identity
  API->>DB: companion_profile + PERSONA
  RTC->>API: POST /api/gemini/token
  par 连线上下文
    RTC->>API: GET /api/memory/context
    RTC->>API: POST /api/affect/resume
    RTC->>API: GET /api/companion/thoughts/context
  end
  API->>DB: memories, affect, thoughts, asides
  RTC->>RTC: buildSystemInstruction
  RTC->>G: live.connect gemini-3.8-live
  UI->>RTC: 麦克风 PCM
  RTC->>G: sendRealtimeInput
  G-->>RTC: 音频与转写
  RTC->>UI: input_transcript / output_transcript
  Note over RTC,API: 回合中可调用工具；相关记忆与心情以 user 角色补进同一会话
  RTC->>API: POST /api/affect/appraise
  RTC->>API: POST /api/memory/consolidate
  API->>G: gemini-3.8-flash 整理
  API->>DB: memories, thoughts, consolidation_receipts
```

回复后的处理，已确认实现：

- 事实类工具发出前，`discardUngroundedCompanionSpeech` 会作废这一轮里工具尚未返回时已经说出的文本，并发 `output_retract`。
- 慢工具（天气、搜索、回忆）在她还没开口时，用 `asides.ts` 里预录的 PCM 垫一句「我看看 / 我查查 / 我想想」。
- 在场状态为旁听或被要求安静时，`withholdSpeech` 丢掉未播放音频，转写改记入 `withheldText`。
- 用户开口会 `bargeInFromUser`，未说完的句子进入上一场的「她没说完」。

尚未发现：服务端对 Live 回复做第二遍改写或格式化。过滤发生在客户端播放门闩和工具前作废，不在模型返回后再生成一篇文本。

## 4. 提示词与人格机制

### 提示词分布

| 位置 | 内容 |
| --- | --- |
| `Persona.ts` 的 `PERSONA` | 价值观、说话习惯、在意的事、会坚持的看法、口味、13 条说法示范。加载时拒绝空行，对象被冻结。 |
| `systemInstruction.ts` 的 `buildSystemInstruction` | 把人格和此刻状态拼成连线系统提示。每场连接写一次。 |
| `presence.ts` 的 `presenceGuidance` | 旁边有人时出不出声。被系统提示引用。 |
| `sessionTime.ts` 的 `describeSessionTime` | 钟点、星期、时段、距上次连上多久。 |
| `MemoryManager.getContext` / `renderBetween` | 档案、片段、判断、笔记，以及我们之间。 |
| `affect.ts` 的 `describeMood` | 用温度描述心情，不报情绪名。 |
| `ThoughtStore.renderForConversation` | 看法最多 30 条，未决和问题各最多 8 条。 |
| `sessionFunctionDeclarations` | 每个工具一段很长的行为说明。不在系统提示正文里。 |
| `consolidate.ts` 的 `buildPrompt` | 只给整理模型，不给 Live 对话模型。 |
| `appraiseModel.ts` 的 `appraisalPrompt` | 只给情绪方向分类，不生成对用户说的话。 |
| `reunion.ts` / `aside.ts` | 重逢和留言的选材与句子，是规则拼出来的提示或页面文案，不是第二套人格。 |

人格正文没有第二份。前端 `systemInstruction.ts` 和 `RealtimeClient.parsePersona` 各自再声明一份同形类型，用来校验接口返回。内容仍来自服务端 `PERSONA`。若字段对不上，连线会在取身份时失败，而不是静默丢掉人格。

名字在 `Companion` / `companion_profile`，默认「阿七」。改名不改五样人格。

### 已确认的指令关系

系统提示明确把「人」和「此刻」分开：价值观和说话习惯跨场不变；心情只改温度；看法可以改原来那一条；远近分刚认识、常聊、很熟。这是结构化分段，不是另一套可调参数。没有回复长度滑杆、口语化等级或幽默等级。长度约束写在说话习惯里：「一次讲一两句」。

已确认的冲突：

- `Persona.ts` 的示范是：用户问现在几点，回答「我这边看不到时钟，你手机上看一下比较准。」
- `describeSessionTime` 却写入「现在是 YYYY-MM-DD 星期X HH:MM」以及距上次连上的间隔。
- 系统提示又要求不要主动说分开了多久，也不要编空档里做了什么。

模型同时拿到「你知道现在几点」和「被问时间时要说看不到时钟」。哪一条会赢，需要真实对话才能看。冲突本身已经在提示词里。

已确认的重复，还没有证明它造成了不自然：

- 「不要编身体、经历、人设」在系统提示、多个工具说明和整理提示里反复出现。
- 慢工具都要求：若 `lead_in_spoken` 为真，不要把「我看看」再说一遍。
- 心情既在开场系统提示里，变了之后又用一条 user 消息再注入一次。
- 说法示范里，累、难过、不顺都收成「听起来……要不要先讲……」。这是固定示例，不是代码里的字符串模板替换。模型会不会照抄，证据不足。

尚未发现：每轮强制同一个开头或结尾的后处理函数。`nudgeReply` 只在她这一轮没有出声、且不在查工具时，补一条「用你自己的口气接这一句」。那是补沉默，不是统一开头。

提示词长度：开场系统提示是一篇固定骨架加上当次记忆和念头。工具说明，尤其 `remember_memory` 和 `recall_memory`，各自是一整段规则。整理提示 `buildPrompt` 更长，但它不进入实时对话。没有对 Live 系统提示做 token 计数或裁剪。

## 5. 对话历史与上下文管理

### 保存结构

| 数据 | 位置 | 范围 |
| --- | --- | --- |
| 本场与上一场逐句转写 | 浏览器 `localStorage` 键 `companion.talk`，`lastTalk.ts` | 最多 400 行，只留最近一场。 |
| 待整理批次 | 浏览器 outbox，再 `POST /api/memory/consolidate` | 服务端上限 40 轮、合计 12000 字。超限直接 400，不截断后继续。 |
| 长期记忆与念头 | SQLite | 见第 6 节。没有会话表、消息表、用户表。 |

`dialogueWorthKeeping` 会丢掉过短的纯天气询问，避免把查天气整理成记忆。旁边有人的话会保留，整理提示要求不要写成用户自己的档案。

### 每轮带多少历史

一场连线开始时，模型拿到的是系统提示里的记忆摘要，不是上一场原文。摘要上限在 `MemoryManager.renderSections`：陪伴类档案最多 16 条，其他档案最多 12 条，片段 8 条，判断 8 条，笔记 6 条。我们之间每次连线最多带 4 条一直生效的相处方式（`STANDING_LIMIT`）。看法最多 30 条。

连线过程中的轮次由 Gemini Live 自己保存。本地没有滑动窗口、没有对话中摘要、也没有 `maxOutputTokens` 或温度设置。`live.connect` 的配置只有模态、语音、转写、主动音频、系统提示和工具。

因此：

- 同一场里，多轮指代依赖供应商会话。本地不能证明早期句子还在窗口里。
- 挂断再呼叫，逐句指代会断。能接上的只有整理成功写入的片段、档案和念头。
- 整理若因配额、刷新或 400 还没写上，下一场就既没有原文，也没有新记忆。客户端有 outbox 重试，这是已确认的补救，不是原文回放。
- 不同「会话」在服务器上没有用户维度。本机这一份库就是全部上下文。浏览器换了，上一场原文没有了，服务器记忆还在。

排序：档案按重要程度再按时间；片段按 key（日期）降序。注入相关记忆时用 `contentKey` 去重。尚未发现把历史顺序颠倒后再送给 Live 的代码。截断是硬上限丢掉尾部，不是摘要。

## 6. 记忆系统现状

| 能力 | 状态 | 证据 |
| --- | --- | --- |
| 当前对话上下文 | 部分实现 | Gemini Live 会话。挂断即丢。 |
| 短期记忆 | 尚未发现独立存储 | 没有单独的短期记忆表。最近一轮只活在 Live 会话和待整理缓冲里。 |
| 长期记忆 | 已确认实现 | 表 `memories`。 |
| 用户画像 | 已确认实现 | `MemoryPolicy.ts` 的固定 key。单值替换，多值追加。 |
| 事件记忆 | 已确认实现 | 类别 `episode`，由整理写入，不由当场 `remember_memory` 写。 |
| 记忆提取 | 已确认实现 | 当场工具 `remember_memory`；挂断后 `consolidateConversation`。 |
| 记忆检索 | 已确认实现 | 连线时 `getContext`；句中 `relevantText`；工具 `recall_memory`。 |
| 记忆更新 | 已确认实现 | 单值替换并归档旧行；多值按全文匹配标成 historical；整理可收回判断和约定。 |
| 去重与冲突 | 部分实现 | 相同正文不重复插入。冲突靠「以用户现在说的为准」的提示，以及单值替换。没有单独的冲突合并器。 |
| 过期 | 尚未发现记忆过期 | 记忆行没有 TTL。留言和向量判定缓存另有时间窗，不是记忆过期。 |
| 用户查看、修改、删除 | 已确认实现 | `MemoryPanel`：列表、过滤、`PATCH`、`DELETE`。删除是物理删除。 |

### 存储与触发

`memories` 字段：`id`、`category`、`key`、`content`（最长 500 字）、`importance`、`status`（`current` / `historical`）、`source`（`user` / `companion`）、时间戳。

当场记住：模型调用 `remember_memory`，`POST /api/memory/remember` 强制 `source: "user"`。`profileFacts.ts` 拒绝没说出口的难过方式，并规范在意的日子。假设、玩笑、转述、密码是否被拒绝，主要靠工具说明；`rememberMemory` 没有密钥样式扫描。

事后整理：回合结束后客户端异步送批次。同一 `batchId` 加相同 `payloadHash` 不重复写入（`consolidation_receipts`）。模型调用在事务外；配额错误返回重试，不把失败当成已记住。

检索：`selectByMeaning` 先嵌入、取短名单，再让模型打分，低于 `MIN_SCORE`（0.67）就空。结果缓存 30 秒。没有这套依赖时用字面匹配。对不上就返回空，不用另一条旧事顶上。

注入：开场进系统提示。句中 `relevantText` 最多 4 条，包在「内部状态」里发给当前会话。默认 scope 是 `current`。只有 `memoryScope.ts` 判定这句话在问往事时才纳入 `historical`，并要求标成「以前的」。

临时情绪：情绪在 `companion_affect`，不写入 `memories`。整理提示要求闲聊、天气、没说出口的推断不要进档案。这是提示和规则，不是情绪分类器拦截。

用户纠正：单值 key 再记住一次会把旧 current 标成 historical 并插入新行。多值必须 `forget_memory`，而且 `content` 全文一致才归档，不能用「忘掉某一句」改姓名或城市。`memoryScope.ts` 写明：`historical` 同时表示「真实往事」和「已被纠正的错误」，库里分不开。问过去时两者都可能出现。

用户隔离：没有 `userId`。行 id 如情绪、名字多为 `"main"`。能通过令牌访问本机服务的调用者，读写的是同一份记忆。不存在「把 A 用户的记忆塞给 B 用户」的第二条用户通道；也没有按用户分开的能力。

向量存在运行时自建表 `memory_vectors`（`meaning.ts` 的 `CREATE TABLE IF NOT EXISTS`），不在 Drizzle 迁移里。

记忆面板的类别类型没有 `between`。显示时用 `categoryLabels[category] ?? category`，所以相处方式会以英文 key 出现。面板搜索过滤的是已加载列表，不调用 `/api/memory/search`。`PATCH /api/memory/:id` 直接 `updateMemory`，不经过 `MemoryPolicy` 的单值/多值检查；允许改的类别枚举也不含 `episode`、`impression`、`note`、`between`。

## 7. 情绪理解与回复策略

情绪是陪伴者自己的心情，不是给用户贴标签。

已确认实现：

- 四轴：效价、唤醒、温暖、好奇。表情七种：`calm`、`happy`、`caring`、`curious`、`worried`、`annoyed`、`wronged`。状态机在 `affect.ts`，表 `companion_affect`。
- 半衰期：好奇 3 分钟，唤醒 12 分钟，效价 90 分钟，温暖 72 小时。未连线时页面约每 20 秒 `POST /api/affect/settle`。
- 连线时 `POST /api/affect/resume`。空档达到 `REUNION_GAP_MS`（3 小时）会推一档重逢情绪。同时计算远近和重逢开场。
- 用户说完一句：`appraiseLocally` 用词表打分。`shouldConsultModel` 为真时再问 `gemini-3.8-flash`，超时 12 秒，温度 0。模型失败保留本地结果。
- 心情写进系统提示的是 `describeMood` 的句子，并要求不要说出情绪名称。连线中变化再 `injectMood`。
- 回复策略不是独立模块。倾听还是给办法，写在人格（先分清要被听见还是要办法）、档案 key `when_sad`、以及我们之间的 `listen` / `hold`。旁边有人时由 `decidePresence` 决定出不出声。
- 用户说别说话、先安静：在场状态进入 `holding`，这一句最多应一声，之后不播。这是规则，不是情绪模型。
- 烦和委屈不会因为换了轻松话题就被清掉。模型评定里有 `repair`，只在已经烦或委屈、且对方在解释时使用。

尚未发现：单独的用户情绪分类器、意图分类器、或每轮在「倾听 / 安慰 / 建议 / 玩笑」之间做离散选择的策略器。这些若发生，来自人格提示和基础模型，加上上面的心情温度。

尚未发现：对情绪推断的数值置信度字段。本地评定有 `confident` 布尔值，只决定要不要再问模型。

跨轮维护：心情行会留下。它约束的是下一句的温度，不是一份「用户现在仍然难过」的状态机。

## 8. 主动陪伴与时间事件

已确认实现，范围限于本机页面：

- 调度不是 cron。`index.ts` 启动时跑一次，之后 `setInterval` 15 秒：`checkTaskReminders` 与 `checkAside`。进程停了，扫描也停。
- 待办：语音工具创建。没有明确提醒时间的不会进到期队列。到期后标 `queued`。人在语音里则领取并让她用自己的口气说；人不在则写成见面页留言。领取有租约（`reminderLease.ts`）。`speaking` 超过 45 秒退回 `queued`。代码注释写明不保证恰好播一次。
- 留言：人不在语音里，且离开至少 3 小时，`decideAside` 从放不下的事、未问完的问题、约定、临近日、到期待办里选一句。没有就不留。同一版本不重复。上一句没听到会挡住新的。
- 重逢先开口：再次连上、空档至少 3 小时、用户还没说话时，`cueReunion` 让 Live 先说。这依赖当时已经连上，不是后台推送。
- `proactiveAudio: true` 允许模型在会话仍连着时主动出声。
- 浏览器若通知权限已经是 `granted`，提醒可以弹系统通知。源码里没有 `requestPermission`。没有邮件、短信或 Web Push。

尚未发现：安静时段的调度开关。很晚要说短，只写在系统提示里。`decideAside` 不看钟点。

尚未发现：用户授权或关闭主动留言的设置。页面开着就会轮询；关着就等下次打开。

频率限制：留言一次一句、同版本不重复；提醒靠租约减轻双播。旧审计里的 P2（完成待办刷新 `updatedAt` 可能弄脏 speaking 租约）是否仍在，本次没有用双标签复现，标为证据不足。

## 9. 数据、安全与稳定性

已确认做到的：

- `COMPANION_ACCESS_TOKEN` 至少 32 字符，缺失则进程退出。比较用 `timingSafeEqual`。`GET /health` 以外的 HTTP 需要 Bearer。Live 升级失败直接 401，不进入上游。
- 服务 `listen` 在 `127.0.0.1:3000`。CORS 只允许 `http://localhost:5173` 和 `http://127.0.0.1:5173`。
- 开发态令牌由 `vite.config.ts` 的代理注入。前端源码不读这个环境变量。`companion-token-leak` 检查脚本存在，本次未跑。
- `GEMINI_API_KEY`、`TAVILY_API_KEY` 只在服务端。`.env` 与 `.local/` 被 gitignore。仓库里没有 `.env.example`。
- 离线测试用临时库，并拒绝指向开发库的路径（`offlineGuard`）。

已确认的风险（本次不改）：

- 单令牌即全部数据。没有用户、没有 CSRF 令牌之外的第二因素。本机其他进程若读到令牌，就能读写记忆和换取 Gemini token。
- `POST /api/gemini/token` 失败时，响应 `message` 带上游 `error.message`（截断前的整段消息）。`GET /api/gemini/health` 返回出口 IP 和代理地址。两者都要先过 Bearer。
- 启动日志会打印代理 URL。`App.tsx` 对每条 `RealtimeMessage` 打 `[App message]`，里面包括转写。`POST /api/memory/remember` 把整条记忆对象打到日志。提醒留下时打印句子正文。没有日志级别，也没有脱敏。
- Git 历史在 `8378b52` 之前跟踪过 `apps/server/companion.db`。`git cat-file -s` 看到的历史 blob 最大 77824 字节。远程 `origin` 指向 GitHub。本审计未读取内容，也未确认仓库是公开还是私有、历史是否已被他人克隆。当前工作树已忽略该文件。
- 工作区有未跟踪文件 `apps/server/companion.db.bak-20261020T055759Z`。`.gitignore` 只忽略精确的 `companion.db` 及 wal/shm/journal，不忽略 `.bak`。本审计未打开该文件。
- `POST /api/affect/appraise` 在等待模型时不锁情绪行，后完成的请求覆盖先完成的。
- `remember_memory` 与 `consolidate` 都能写 `memories`，没有跨请求锁。整理收据降低的是同一批次重复提交，不是两路同时写同一档案。
- 整理用的 `generateContent` 没有 `abortSignal`。情绪评定有 12 秒超时。
- Live 代理在上游仍在连接且缓冲达到 32 条时关闭配对（`LIVE_PROXY_MAX_PENDING`），不再静默丢包。上游超时 15 秒。`voiceSessions` 只计本进程。
- 默认代理 `http://127.0.0.1:1082`，可用 `HTTP_PROXY=off` 关掉。
- SQLite 连接没有在源码里设置 WAL。部分写路径有 `db.transaction`，不是全部。
- 没有记忆导出、静态加密或按用户删除全部数据的接口。`memory:clear` 脚本只清 `memories`。

尚未在本次复现：双标签同时领同一条提醒、多进程 settle、真实 Gemini 断线后的会话恢复。

## 10. 测试体系与工程质量

### 已有检查

根脚本 `pnpm check` 串联类型、lint、前端构建、服务端离线脚本、一批前端检查和身份竞态。没有名为 `test` 的脚本。没有 CI 配置（仓库中没有 `.github/workflows`）。

服务端 `pnpm --filter server test:offline` 在临时库上跑约 22 个 `*.check.ts`，其中包括人格冻结、系统提示字符串、记忆纠正、整理幂等、改名、Live 代理缓冲、提醒租约和访问令牌。这些脚本不代表真实通话。

`check:live:prompt`、`check:live:persona`、`check:live:meaning`、`check:live:between` 会调用 Gemini。它们不在 `pnpm check` 里。本次未运行。

Playwright 四个项目只覆盖整理请求的拦截、刷新、同源和启动排空。配置写明不启动 Gemini Live。没有「呼叫 → 说话 → 记忆出现 → 挂断后上一场还在」的端到端。

尚未发现：用固定对话样本对比回复是否跑出人格的回归测试。`prompt.check.ts` 断言的是提示词字符串里有没有某段话，不是模型说出来的句子。

### 本次执行的检查

| 命令 | 结果 |
| --- | --- |
| `git status --short`、`git rev-parse HEAD`、`git log -20 --oneline` | HEAD `1074393`。已跟踪文件无修改。未跟踪：数据库备份、`docs/功能说明.md`。 |
| `git log -- apps/server/companion.db` 与 `git cat-file -s` | 历史中有该文件。只记录 blob 大小，未读内容。 |
| `pnpm --filter server exec tsc --noEmit --pretty false` | 退出码 0，无诊断。 |

未运行：`pnpm check`、lint、前端 `tsc -b`（会写构建信息）、离线测试（会创建临时库）、Playwright、任何 live 脚本、迁移、开发服务器。前端类型与 lint 的当前结果因此未知。

`apps/web/index.html` 的标题仍是 `web`，`lang="en"`，界面文案是中文。这是页面元数据，不影响对话逻辑。

## 11. 已确认的问题清单

### P0-1 运行时数据库仍留在 Git 历史中

- 优先级：P0。
- 描述：当前工作树已停止跟踪 `companion.db`，但历史提交里仍有这个运行时库。体积最大的 blob 约 76KB。远程名 `origin` 指向 GitHub。
- 证据：`git log -- apps/server/companion.db` 直到 `8378b52`；`git cat-file -s` 最大 77824 字节。`.gitignore` 现在忽略该文件。未读取内容。
- 当前行为：新的提交不会再加入这个文件。旧提交若已推送，历史里的库还在。
- 可能影响：库按产品用途存放记忆、心情、念头和待办。若历史被克隆或仓库公开，这些内容会离开本机。是否已经发生，证据不足。
- 建议：先确认远程可见性和是否已推送这些提交。若需要清除，用单独的历史改写，并轮换可能曾落在库里的令牌。不要在陪伴感改造里顺手做。
- 涉及模块：Git 历史，不是运行时读写路径。
- 需要对话测试：否。
- 复杂度：高（改写已推送历史）。

### P1-1 时间事实和「看不到时钟」互相矛盾

- 优先级：P1。
- 描述：人格示范要求被问时间时否认能看时钟；连线系统提示同时写入精确的本地时间。
- 证据：`Persona.ts` 说法示范（用户问现在几点）。`sessionTime.ts` 的 `describeSessionTime` / `formatLocalClock`。`systemInstruction.ts` 把 `timeContext` 放进「时间」一节。`RealtimeClient.connect` 在 `live.connect` 时调用 `buildSystemInstruction`。
- 当前行为：每一场连线的系统提示同时包含这两段。
- 可能影响：问时间时一会儿说不知道、一会儿说出钟点；或在不该报时的时候报时。哪一种会发生，要听真实回复。
- 建议：只保留一条时间策略。若希望她知道钟点但不主动报「分开了多久」，示范句要和这条策略一致。
- 涉及模块：`Persona.ts`、`systemInstruction.ts`。不改记忆和传输。
- 需要对话测试：冲突已证实；用户听到的句子需要测。
- 复杂度：低。

### P1-2 当轮相关记忆赶不上正在说的这句

- 优先级：P1。
- 描述：用户转写到达后，相关记忆延迟注入，且不把这一回合标成结束。模型通常已经开始根据音频回答。
- 证据：`RealtimeClient.scheduleRelevant` 延迟 500ms；`refreshRelevant` 调用 `GET /api/memory/relevant`；`injectBetween` 使用 `sendClientContent` 且 `turnComplete: false`。服务端 `relevantText` 还会做嵌入和判定。开场系统提示里的记忆是另一条路径，有条数上限，不随每一句更新。
- 当前行为：开场带一批记忆。句中补的记忆更可能影响下一句，而不是正在说的这句。模型仍可自己调用 `recall_memory`，那条路径会等工具结果。
- 可能影响：刚提到的人或旧事，这一轮答不上，下一轮才想起来；或根本不调用工具，于是像没记住。
- 建议：先用固定句子对比「只靠开场记忆」「等到 relevant 注入」「模型调用 recall」三种时序，再决定是提前注入、还是在明显回忆句上让工具先返回。不要先换检索模型。
- 涉及模块：`RealtimeClient.ts`、`MemoryManager.relevantText`。
- 需要对话测试：是。时序已经能从代码确定。
- 复杂度：中。

### P1-3 内部说明和用户话语共用 user 角色

- 优先级：P1。
- 描述：心情、看法、未决、相关记忆、在场和重逢提示，都作为 `role: "user"` 的 `sendClientContent` 进入 Live 会话。
- 证据：`injectMood`、`injectViews`、`injectSessionViews`、`injectOpen`、`injectBetween`、`sendPresenceNote`。多数带「（内部状态，不是用户说的话」且 `turnComplete: false`。重逢和 `nudgeReply` 会 `turnComplete: true`，从而要求模型开口。
- 当前行为：一场里的上下文会不断追加假用户轮次。提示要求不要复述。
- 可能影响：模型把内部说明当成用户又说了一句；或每一小段都被切成新的问答，连续聊天变弱。也可能提示足够，模型并不念出来。后一种要听对话才能排除。
- 建议：先在测试会话里记录这些内部轮次是否被说出来、是否打断刚才的话题。确认有影响后，再改注入时机或角色，而不是先改人格正文。
- 涉及模块：`RealtimeClient.ts` 与 Live 会话。记忆正文不用改。
- 需要对话测试：是。
- 复杂度：中。

### P2-1 日志记下转写、记忆正文和提醒句子

- 优先级：P2。
- 描述：浏览器和服务端用 `console.log` 打印对话内容和记忆对象。
- 证据：`App.tsx` 消息处理里的 `[App message]`。`index.ts` 记住成功时打印 `result.memory`，提醒留下时打印 `delivery.line`。`RealtimeClient.resumeAffect` 打印心情原因。
- 当前行为：只要开发者工具或服务终端开着，这些内容就留在本地输出里。没有远程日志库。
- 可能影响：把终端或截图交给别人时，对话和记忆一并离开本机。
- 建议：保留事件名，去掉正文。不要为了这个引入日志框架。
- 涉及模块：`App.tsx`、`index.ts`、`RealtimeClient.ts`。
- 需要对话测试：否。
- 复杂度：低。

### P2-2 鉴权之后仍回传上游错误和出口信息

- 优先级：P2。
- 描述：令牌接口失败时返回上游错误文本；健康检查返回出口 IP 和代理 URL。
- 证据：`index.ts` 的 `POST /api/gemini/token` 与 `GET /api/gemini/health`。两者经过 `createCompanionAccessMiddleware`。
- 当前行为：没有令牌拿不到这些字段。拿到令牌的调用者可以看到上游消息、出口 IP 和代理地址。启动日志也会打印代理 URL。
- 可能影响：代理地址和上游错误被复制出去。本次没有看到源码把 API key 写进这些字段；不排除上游消息里夹带请求细节。
- 建议：对浏览器只返回固定错误码。健康检查的出口信息留在服务端日志。
- 涉及模块：`index.ts`。
- 需要对话测试：否。
- 复杂度：低。

### P2-3 面板修改记忆不走档案基数规则

- 优先级：P2。
- 描述：记忆面板的更新直接改行，不检查单值还是多值。相处方式类别不在面板类型里。
- 证据：`index.ts` 的 `PATCH /api/memory/:id` 调用 `memoryStore.updateMemory`。允许的类别只有 identity、preference、fact、event、relationship。`MemoryPanel.tsx` 的 `categoryLabels` 没有 `between`，未知类别回退成原始字符串。
- 当前行为：语音里的记住和忘记受 `MemoryPolicy` 约束。面板可以改内容和重要程度，也可能改到策略没管的状态。`between` 在列表里显示英文 key。
- 可能影响：面板改出和语音规则不一致的档案；用户看到「between」而不知道是相处方式。
- 建议：面板更新沿用同一套基数和类别。显示名补上相处方式。不要另做一套记忆模型。
- 涉及模块：`MemoryPanel.tsx`、`index.ts`、`MemoryStore.updateMemory`。
- 需要对话测试：否。需要在面板上点一次才能确认显示，代码路径已经确定。
- 复杂度：低。

### P2-4 向量表不在迁移里

- 优先级：P2。
- 描述：语义检索把向量写进运行时自建的 `memory_vectors`。
- 证据：`meaning.ts` 的 `ensureVectorTable`。`schema.ts` 和 `drizzle/` 没有这张表。
- 当前行为：第一次检索时执行 `CREATE TABLE IF NOT EXISTS`。迁移不能创建或删除它。
- 可能影响：换库、备份或清迁移时漏掉向量，检索退回重新嵌入或字面匹配。不是正确性上的跨用户串数据。
- 建议：下次正常加迁移时把这张表纳进去。不必单独为它做一轮架构调整。
- 涉及模块：`meaning.ts`、Drizzle。
- 需要对话测试：否。
- 复杂度：低。

### P2-5 情绪评定和记忆写入没有跨请求锁

- 优先级：P2。
- 描述：评定在等待模型时不锁行。当场记住和整理可以同时写记忆。
- 证据：`POST /api/affect/appraise` 在 `await gemini.models.generateContent` 之后调用 `affectStore.follow`。`remember` 与 `consolidateConversation` 没有共享锁。同一整理批次有收据。
- 当前行为：后完成的评定覆盖先完成的。两路记忆写入各自成功，单值替换仍在各自事务里。
- 可能影响：连续两句的心情被慢的那句盖掉。极少见的并发下，档案先后覆盖。
- 建议：先测量是否真的叠在一起。若要改，只加行级条件更新，不要引入队列服务。
- 涉及模块：`AffectStore`、`MemoryStore`、整理路由。
- 需要对话测试：否。需要并发请求才能看覆盖。
- 复杂度：中。

### P2-6 对话整理没有超时

- 优先级：P2。
- 描述：整理调用的 `generateContent` 没有中止信号。情绪评定有 12 秒。
- 证据：`index.ts` 里交给 `registerConsolidateRoute` 的 `generate`。对照同文件 `appraise` 的 `AbortSignal.timeout(12_000)`。
- 当前行为：供应商若挂起，这一次整理一直占着请求。客户端 outbox 会按自己的重试再送，收据可以防止同一批写两次。
- 可能影响：挂断后记忆迟迟不出现，页面看起来像忘了。
- 建议：给整理调用加上与评定同类的超时，失败时走已有的可重试结果。
- 涉及模块：`index.ts`、`consolidateRoute.ts`。
- 需要对话测试：否。
- 复杂度：低。

### P2-7 数据库备份文件没有被忽略

- 优先级：P2。
- 描述：工作区存在未跟踪的 `apps/server/companion.db.bak-20261020T055759Z`。忽略规则不覆盖这个名字。
- 证据：`git status` 显示未跟踪。`.gitignore` 只列出 `companion.db`、`-wal`、`-shm`、`-journal`。未打开文件。
- 当前行为：文件在磁盘上，还没进索引。一次把未跟踪文件都加入提交，就会把备份库推进仓库。
- 可能影响：与 P0-1 同类的记忆数据再次进入 Git。
- 建议：把 `companion.db*` 一类备份名纳入忽略。不要提交这个文件。
- 涉及模块：`.gitignore`。改忽略规则会动配置，本次未做。
- 需要对话测试：否。
- 复杂度：低。

### P2-8 很晚只约束说话，不约束留言

- 优先级：P2。
- 描述：系统提示要求深夜和清晨把句子收短。留言决策不看钟点。
- 证据：`sessionTime.ts` 的 `quietHours`。`aside.ts` 的 `decideAside` 只看是否在语音里、是否已有未听留言、是否离开够 3 小时、以及有没有可说的事。15 秒定时器在 `index.ts`。
- 当前行为：凌晨只要离开够久且有悬着的事，仍会留一句。她不会在浏览器关掉时推送。
- 可能影响：打开页面就看到一句夜里留下的话。是否打扰，取决于内容，不是代码强制的长篇。
- 建议：若产品要安静时段，在 `decideAside` 加钟点条件即可。没有使用证据之前不必做。
- 涉及模块：`aside.ts`。
- 需要对话测试：否。体感需要一次深夜打开页面。
- 复杂度：低。

### P2-9 已纠正的记忆和真实往事共用 historical

- 优先级：P2。
- 描述：归档状态同时表示「以前确实如此」和「这句话已经错了」。
- 证据：`memoryScope.ts` 文件头注释。`relevantScopeForUtterance` 在明确问过去时返回 `all`。`refreshRelevant` 的注入文案要求把「以前的」不要说成现在仍成立。
- 当前行为：默认注入只取 current，纠正后的旧值不会当现事实。一问「以前呢」，旧的错误值和真实往事可能一起出现，靠提示和 `recall_memory` 约束。
- 可能影响：用户改口之后又问从前，她把改掉的错值再说成历史事实。
- 建议：先用 `memory-correction` 已有脚本加上一条「问以前时不回放被替换的单值」的期望，再决定要不要给行加原因字段。不要先拆表。
- 涉及模块：`memoryScope.ts`、`MemoryStore`、相关记忆注入。
- 需要对话测试：是，才能看她会不会说出来。数据模型限制已经写在代码里。
- 复杂度：中。

### P2-10 长会话没有本地上下文预算

- 优先级：P2。
- 描述：一场语音的轮次完全交给 Gemini Live。本地不截断、不摘要。跨场摘要则有硬条数上限。
- 证据：`live.connect` 配置无窗口参数。`renderSections` 的 16/12/8/8/6。整理超过 40 轮或 12000 字直接拒绝。
- 当前行为：短对话不受影响。很长的一场里，早期句子是否还在，由供应商决定。挂断后只有整理结果，而且整理本身拒绝过长正文。
- 可能影响：长谈后半段忘记前半段；或整理失败导致下一场更空。本次没有测量实际窗口。
- 建议：先记录一场真实长对话在第几分钟开始丢失指代。没有这个记录之前，不要加摘要服务。
- 涉及模块：`RealtimeClient.ts`、`MemoryManager.getContext`、`consolidate.ts`。
- 需要对话测试：是。
- 复杂度：高，如果要做会话内摘要。

### P2-11 没有对话回归门禁，也没有持续集成

- 优先级：P2。
- 描述：人格和提示词测试断言的是字符串。会打模型的 live 脚本不在 `pnpm check` 里。仓库没有 CI。
- 证据：根 `package.json` 的 `check` 与 `apps/server/package.json` 的 `check:live:*`。`apps/web/playwright.config.ts` 写明不启动 Gemini Live。无 `.github/workflows`。
- 当前行为：整理、鉴权、租约、提示词拼装可以被本地脚本挡住。模型说出来的话没有自动对比。
- 可能影响：改一句人格或注入时序，类型检查仍然通过，说话方式已经变了。
- 建议：阶段 1 若改提示词，先加不调用模型的字符串断言，再用少量固定口播做人工记录。不要把 live 脚本放进每次提交的门禁。
- 涉及模块：`apps/server/src/scripts/prompt.check.ts`、`persona.check.ts`。
- 需要对话测试：门禁缺口本身不需要；说话质量需要。
- 复杂度：中。

### P3-1 没有主动行为的用户开关

- 优先级：P3。
- 描述：留言、重逢先开口和 `proactiveAudio` 没有设置页。
- 证据：`App.tsx` 只有 meet、memory、talk。`docs/功能说明.md` 也写了没有设置页。
- 当前行为：规则固定在代码里。
- 可能影响：不想被主动开口的人无法关掉。页面关掉就不会推送。
- 建议：等真实使用里确认打扰之后再做开关。不要先做设置系统。
- 涉及模块：`aside.ts`、`reunion.ts`、见面页。
- 需要对话测试：否。
- 复杂度：中。

### P3-2 单机单份数据

- 优先级：P3。
- 描述：没有用户表。令牌通过即可读写全部记忆。
- 证据：`schema.ts` 无用户列。情绪与名字使用固定 id。`accessToken.ts` 只校验一把共享令牌。
- 当前行为：符合现在的本地单人产品。不存在第二用户被串数据的路径，因为没有第二用户。
- 可能影响：同一台机器上的另一个人若有令牌，看到的是同一份陪伴。
- 建议：保持单用户。多账号会牵动每一张表，不应作为陪伴感的下一步。
- 涉及模块：全部持久化。
- 需要对话测试：否。
- 复杂度：高。

### P3-3 离开浏览器没有推送

- 优先级：P3。
- 描述：没有邮件、短信、系统通知权限申请。
- 证据：`decideAside` 只写 SQLite。功能说明与源码一致。通知只在权限已经授予时使用。
- 当前行为：下次打开页面才能看到留言和到期待办。
- 可能影响：不到页面就没有主动陪伴。这是当前产品边界。
- 建议：先把页面内的留言做稳。推送会带来权限和后台进程，不值得现在做。
- 涉及模块：`aside.ts`、提醒轮询。
- 需要对话测试：否。
- 复杂度：高。

### P3-4 记忆没有过期

- 优先级：P3。
- 描述：记忆只分 current 和 historical，没有按时间失效。
- 证据：`schema.ts` 的 `memories` 无过期字段。检索默认只取 current。
- 当前行为：一句被记住的偏好会一直留在开场上下文里，直到被替换、忘记或面板删除。开场条数有上限，所以不是无限塞进提示。
- 可能影响：旧偏好占着 12 条名额，更新的低重要记忆进不了开场提示。
- 建议：先看真实库里被截掉的是什么，再决定要不要衰减。不要先加遗忘算法。
- 涉及模块：`MemoryManager.renderSections`。
- 需要对话测试：否。需要看真实数据分布。
- 复杂度：中。

### P3-5 页面标题仍是模板默认值

- 优先级：P3。
- 描述：`apps/web/index.html` 标题为 `web`，`lang="en"`。
- 证据：该文件第 2 与第 7 行。
- 当前行为：不影响对话。
- 可能影响：无障碍和浏览器标签不准确。
- 建议：改标题时顺手做。不必单开一轮。
- 涉及模块：`index.html`。
- 需要对话测试：否。
- 复杂度：低。

## 12. 尚待验证的问题清单

下面这些不能从静态阅读判定成缺陷。

1. 说话是否显得没有个性、口头禅不稳、或读起来磕绊。代码里有「一次一两句」、台湾口语用词，以及多条「听起来……要不要先讲」的示范。没有真实回复样本。
2. 「每轮都像独立问答」发生在同一场里，还是只发生在挂断再呼叫之后。同一场有 Live 会话；跨场故意不回放原文。两种体感的原因不同。
3. P1-1 在真实语音里，她被问时间时到底说哪一句。
4. P1-3 的内部 user 轮次会不会被念出来，或让她丢掉刚才的话题。
5. 长对话（大约超过整理上限 40 轮或供应商窗口）从哪一句开始丢失指代。
6. 双标签、播报中途点完成、多进程同时 settle，是否仍会重复提醒。相关租约代码在，本次没有跑浏览器。
7. GitHub 仓库是否公开，历史中的数据库是否已经在远程上。
8. 前端 `tsc -b` 与 lint 的当前结果。本次只跑了服务端 `tsc --noEmit`。
9. `AffectStore.noteSeen`、`MemoryStore.search`、`MemoryStore.findByKey`、`MemoryStore.findByImportance` 仍像无调用方。未把「无调用」再标成功能缺失。

## 13. 已具备且应该保留的设计

- 人格只有 `Persona.ts` 一处正文，冻结、不进库、没有修改接口。名字和人分开。
- 系统提示按人、远近、时间、心情、记忆、我们之间、看法、在场分段。工具规则放在工具说明里，不把档案字段表再塞进每场系统提示。
- 记忆 key 白名单、单值替换、多值全文匹配后才归档。默认检索不把 historical 当现事实。
- 整理有批次收据，配额失败不会记成成功。短天气询问不会进长期记忆。
- 情绪先本地、再可选地问模型，失败保留本地结果。心情以句子注入，不让她报情绪名。
- 远近取时间、温暖、留下的记录三者的最低档。重逢和留言都要隔满 3 小时，且没有事就不说。
- 在场状态能在旁边有人时停止播放。事实工具返回前会作废没有依据的那句回答。
- 访问令牌不进前端包，服务只听本机，CORS 收到开发源。离线测试拒绝打开开发库。
- 同一连接上的服务端消息串行处理，避免转写和工具回调交错造成重复回答。

这些都直接服务于「同一个人、记得住、不编、不在失败时假装记住了」。后续改造应加在这条链上，而不是平行再做一套人格或记忆。

## 14. 建议暂缓的功能

- 多用户、账号、多设备同步。
- 离开浏览器的推送。
- 把每一场逐句原文存进服务器。跨场连续感应先看整理是否够用。
- 在界面里调节幽默、长度、口语化，或让用户改写人格。
- 更换模型供应商、数据库或整体前后端。
- 为了「更像框架」而拆分 `index.ts` 或 `RealtimeClient.ts`。文件长，但调用链清楚。
- 自动遗忘算法、独立情绪分类服务、独立意图分类服务。现有心情和 `when_sad` 还没有被对话测试证明不够。

## 15. 后续改造阶段建议

建议的下一阶段只处理已经证实、并且直接碰到「她怎么接上一句」的部分。不要把本报告里的全部问题放进同一轮。

建议顺序：

1. 对齐时间指令（P1-1）。范围只限人格示范和系统提示里的时间段。
2. 用 8 到 12 句固定口播，记录相关记忆注入前后她实际说了什么（验证 P1-2、P1-3 和第 12 节）。不改检索架构。
3. 只有口播证明当轮记忆赶不上，或内部轮次被说出来，才改 `RealtimeClient` 的注入时机。
4. 提示词密度要不要减，等口播记录后再定。现在减，可能拆掉已经在防编造和防改人设的句子。

P0-1 和 P2-7 是隐私卫生，应单独处理，不和说话风格混在一次改动里。历史改写需要明确授权。

不建议把「阶段 1」定义成人格参数化、新记忆类型或新模型。

## 16. 已检查范围、未检查范围与审计限制

### 已检查

- 根与两个应用的 `package.json`、workspace、README、`.gitignore`、现有 `docs/audit` 与 `docs/功能说明.md`。
- `App.tsx` 的呼叫、转写、提醒与留言轮询。
- `RealtimeClient.connect`、系统提示、转写处理、工具前作废、相关记忆、心情和在场注入、整理触发点。未逐行复述音频播放和 outbox 状态机的每一种失败分支。
- `systemInstruction.ts`、`Persona.ts`、`presence.ts`、`sessionTime.ts`、`lastTalk.ts`、`dialogueBatchPolicy.ts`。
- `index.ts` 的鉴权、路由、定时器、整理与评定调用。
- `MemoryManager`、`MemoryPolicy`、`MemoryStore` 的记住/忘记/上下文、`memoryScope.ts`、`meaning.ts` 的检索参数、`consolidate.ts` 的提示与上限。
- `affect.ts`、`appraise.ts`、`appraiseModel.ts`、`reunion.ts`、`aside.ts`、`ThoughtStore` 的上下文上限、`accessToken.ts`、`schema.ts`、`liveProxyBridge.ts` 的缓冲与超时。
- `MemoryPanel.tsx` 的类别显示与接口。
- Playwright 配置的覆盖范围，未逐行读每个 e2e 断言。

### 未检查或只抽样

- `RealtimeClient.ts` 余下的音频队列、整理 outbox/handoff 的全部恢复分支。这些路径已有大量检查脚本，本次没有运行。
- 每条 Drizzle SQL 的正文。
- 天气码表与 Tavily 结果整形的细节。
- `apps/web/src/realtime/asides.ts` 里的预录 PCM 字面量。
- 历史数据库和未跟踪备份的内容。
- 真实 Gemini、真实麦克风、双浏览器标签。
- 前端类型检查、lint、`pnpm check`、离线脚本和 Playwright 的当前退出码。

### 限制

结论只代表 HEAD `1074393` 的源码。旧审计文档不能当作现在的行为说明。没有对话样本的体验判断都放在第 12 节，没有写成已确认缺陷。
