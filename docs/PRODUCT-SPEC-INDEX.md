# Nebula-Link Evo — 产品规格索引 (PRODUCT-SPEC-INDEX)

> 一句话目标：作为整个平台的**产品规格根索引**，登记各包 PRODUCT-SPEC、跨包契约、依赖方向、共享协议，防止跨包漂移。
> 本文件 = 全局索引 + 跨包契约层。每个包级 PRODUCT-SPEC 在自身目录维护，本文件只维护**跨包视角**。

---

## 1. 全局产品规格索引

| 包                                     | 端口            | 角色                                    | PRODUCT-SPEC                                                                                                      | 包级 AGENTS                                                 |
| -------------------------------------- | --------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `shared`                               | —（库）         | 共享类型与工具（依赖图最底层）          | [`libs/shared/PRODUCT-SPEC.md`](../libs/shared/PRODUCT-SPEC.md)                                                             | [`libs/shared/AGENTS.md`](../libs/shared/AGENTS.md)                   |
| `agent-stream-client` | —（React 连接库） | Agent 与 named-event SSE 连接/持续恢复/RAF | [`libs/agent-stream-client/PRODUCT-SPEC.md`](../libs/agent-stream-client/PRODUCT-SPEC.md) | [`libs/agent-stream-client/AGENTS.md`](../libs/agent-stream-client/AGENTS.md) |
| `agent-activity-ui`                    | —（UI 库）      | Agent 活动 React renderer 与 shared 回放重导出 | [`libs/agent-activity-ui/PRODUCT-SPEC.md`](../libs/agent-activity-ui/PRODUCT-SPEC.md)                                       | [`libs/agent-activity-ui/AGENTS.md`](../libs/agent-activity-ui/AGENTS.md)                             |
| `proxy-adapter`                        | `:3000`         | 纯浏览器 MCP 网关                       | [`services/proxy-adapter/PRODUCT-SPEC.md`](../services/proxy-adapter/PRODUCT-SPEC.md)                                               | [`services/proxy-adapter/AGENTS.md`](../services/proxy-adapter/AGENTS.md)     |
| `ai-chat-service`                      | `:3001`         | AI 对话服务（provider 编排 + Chat SSE） | [`services/ai-chat-service/PRODUCT-SPEC.md`](../services/ai-chat-service/PRODUCT-SPEC.md)                                           | [`services/ai-chat-service/AGENTS.md`](../services/ai-chat-service/AGENTS.md) |
| `debug-ui`                             | `:5173`（dev / local launcher） | AI 网关管理与浏览器调试 SPA              | [`apps/debug-ui/PRODUCT-SPEC.md`](../apps/debug-ui/PRODUCT-SPEC.md)                                                         | [`apps/debug-ui/AGENTS.md`](../apps/debug-ui/AGENTS.md)               |
| `ai-e2e`                               | `:3002`         | PRD 驱动 E2E 自动化测试编排器           | [`services/ai-e2e/PRODUCT-SPEC.md`](../services/ai-e2e/PRODUCT-SPEC.md)                                                             | [`services/ai-e2e/AGENTS.md`](../services/ai-e2e/AGENTS.md)                   |
| `integrations/browser-control-client`  | —（客户端）     | 受控 HTTP/MCP 客户端与 CLI              | [`integrations/browser-control-client/PRODUCT-SPEC.md`](../integrations/browser-control-client/PRODUCT-SPEC.md)   | [`integrations/AGENTS.md`](../integrations/AGENTS.md)       |
| `integrations/deepseek-harness-plugin` | —（DSH bundle） | DeepSeek Harness 受控浏览插件           | [`integrations/deepseek-harness-plugin/PRODUCT-SPEC.md`](../integrations/deepseek-harness-plugin/PRODUCT-SPEC.md) | [`integrations/AGENTS.md`](../integrations/AGENTS.md)       |

### 系统拓扑

```
Browser ←→ management host / debug-ui (:5173)
               ↕ Chat SSE              ↕ REST (Browser / Debug / Config)
         ai-chat-service            proxy-adapter
             (:3001)                   (:3000)
               ↕ DSH MCP transport ─→  ↕ MCP Server (StreamableHTTP, /mcp)
               ↕ HTTP                      ↕ Playwright
         AI Providers                 Chromium
   (GLM / OpenAI / Anthropic / Kimi / NVIDIA)

         ai-e2e (:3002) — semantic 自动化测试编排
   ├── AgentTaskClient → ai-chat-service (:3001) /api/v1/agent-tasks
   └── SemanticBrowserClient → browser-control-client HTTP → proxy-adapter (:3000) /api/v1/browser-execution/*

   nebula-browser / DeepSeek Harness plugin
   └── browser-control-client → proxy-adapter (:3000) HTTP + /mcp

   shared (@nebula-link-evo/shared) — 跨包类型与工具
```

---

## 2. 依赖方向（严格不可逆）

```
shared  ←──  proxy-adapter
        ←──  ai-chat-service
        ←──  ai-e2e
        ←──  debug-ui（间接，通过类型）
        ←──  browser-control-client
        ←──  deepseek-harness-plugin
        ←──  agent-stream-client（React 传输）
        ←──  agent-activity-ui（React renderer + 纯回放重导出）

agent-stream-client  ←──  debug-ui / services/ai-e2e/ui
agent-activity-ui    ←──  debug-ui / services/ai-e2e/ui

proxy-adapter  ←──  ai-chat-service（DSH MCP transport → /mcp）
               ←──  ai-e2e（SemanticBrowserClient → browser-control-client HTTP → /api/v1/browser-execution/*）
               ←──  debug-ui（REST + SSE + MJPEG）
               ←──  browser-control-client（HTTP browser-execution + /mcp operation）

browser-control-client  ←──  deepseek-harness-plugin
                        ←──  ai-e2e（仅 HTTP 方法，领域错误/Buffer 适配）

ai-chat-service  ←──  debug-ui（Chat SSE）
                 ←──  ai-e2e（AgentTaskClient 消费 Agent task create/get/commands）

ai-e2e  ←──  （仅被用户/UI 消费）

debug-ui  ←──  （仅被用户消费）
```

### 硬约束

- **shared** 是依赖图最底层，**不反向**依赖任何上层包。
- **proxy-adapter** 不依赖任何上层包的代码（仅被消费）。
- **ai-chat-service** 通过 MCP-over-HTTP 消费 `proxy-adapter`，不直连 Playwright。
- **ai-e2e** 通过 `AgentTaskClient` 与 `SemanticBrowserClient` 消费两个后端；后者只依赖 `browser-control-client` 的 HTTP 方法和 shared browser-execution DTO，保留 E2E FIFO/outbox/lease/operation 生命周期，不使用 `ControlledBrowserSession` 或客户端 MCP execute/cancel。零 `@ai-sdk/*` 依赖；不存在单次文本生成或 debug-browser facade。
- **debug-ui** 仅消费 `ai-chat-service` 与 `proxy-adapter` 的 HTTP/SSE。
- **browser-control-client** 只消费 proxy 的 loopback HTTP 控制面与 `/mcp`，不直连 Playwright/CDP；**deepseek-harness-plugin** 只消费该客户端。
- 跨包数据库**互不共享**：每个后端包维护独立 SQLite。

### 2.1 核心产品分层与目标状态

| 层                               | 状态        | 产品职责                                                                                                                                                                                                                                                                         |
| -------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 浏览器能力层：`proxy-adapter`    | shipped     | Playwright/CDP 集成的唯一所有者；分析页面、生成 DOM/截图证据、执行浏览器动作，并只以 3 个 `browser-control.operation_*` MCP 工具、browser-execution HTTP 控制面和受仲裁调试面服务。                                                                                              |
| 受控本地接入层：`integrations/*` | shipped     | 复用既有 browser-execution HTTP + `/mcp`；提供 CLI 与只暴露 observe/act、逐 act 审批的 DeepSeek Harness bundle，不拥有浏览器引擎或业务编排。                                                                                                                                     |
| AI 基础能力层：`ai-chat-service` | in-progress | 每 Fastify 实例独立 Cordis root，Chat/Agent Task 共用唯一 DSH Agent Loop；Pi/GLM、JSONL persistence/SQLite projection、单一 DSH MCP transport/ToolRuntime、Vision v2、Skills、预算/调度/删除/留存/备份、正式 Run policy/grant 交集和部署锁定插件已交付；生产切换演练仍 pending。 |
| E2E 业务层：`ai-e2e`             | shipped     | 纯 semantic 项目初始化、业务版本、结构化 Authoring/Run、Vision v2、逐 effect 授权、可视语义执行、证据闭环与生产工作台已交付；不提供旧资产导入或兼容。                                                                                                                            |

跨层原则：浏览器执行证据只能来自 `proxy-adapter`；通用 AI/MCP/Skills 能力只能归属 `ai-chat-service`；E2E 的页面、模块、脚本和修复语义只能归属 `ai-e2e`。

---

## 3. 跨包契约（修改任一侧必须同步本节）

### 3.1 端口与基址

| 端口    | 包                | 默认基址                       | 说明                                                    |
| ------- | ----------------- | ------------------------------ | ------------------------------------------------------- |
| `:3000` | `proxy-adapter`   | `http://127.0.0.1:3000`        | 浏览器 MCP 网关                                         |
| `:3001` | `ai-chat-service` | `http://127.0.0.1:3001`        | AI 对话服务（localhost-only，无 auth）                  |
| `:3002` | `ai-e2e`          | `http://127.0.0.1:3002`        | E2E 编排器；UI 挂载 `/ai-e2e/`                          |
| `:5173` | `debug-ui`        | `http://127.0.0.1:5173`        | Dev: Vite. `pnpm start`: same-origin local host; `/` → `/debug/#/overview`, `/debug/` and `/ai-e2e/`; API paths proxy to owning backend |
| `:5174` | `ai-e2e` ui       | `http://127.0.0.1:5174`（dev） | services/ai-e2e/ui Vite dev；prod 由 ai-e2e (:3002) 挂载 `/ai-e2e/` |

### 3.2 关键 HTTP/SSE 契约

| 契约                            | 提供方                              | 消费方                                                  | 路径                                                                                                                                 | 备注                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ----------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP Server (StreamableHTTP)     | `proxy-adapter`                     | `ai-chat-service` / `browser-control-client`            | `POST /mcp`；`GET /mcp` 返回 405                                                                                                     | 无状态 JSON 响应；只暴露 3 个受控 operation 工具；客户端通过 HTTP 查 capability/session/lease/artifact/ledger，原始工具不进入模型作用域                                                                                                                                                                                                                                                                                         |
| LiveKit token                   | `proxy-adapter`                     | `debug-ui`                                              | `GET /api/v1/livekit-token`                                                                                                          | 用于 LiveView 升级                                                                                                                                                                                                                                                                                                                                                                                                              |
| Health                          | `proxy-adapter` / `ai-chat-service` | 任意                                                    | proxy `GET /api/v1/health`；ai-chat `GET /health`                                                                                    | 健康检查；无旧路径别名                                                                                                                                                                                                                                                                                                                                                                                                          |
| Config                          | `ai-chat-service`                   | `debug-ui`                                              | `GET /api/v1/config`                                                                                                                 | 当前 AI/MCP 运行配置；proxy 不提供配置 API                                                                                                                                                                                                                                                                                                                                                                                      |
| AI gateway admin                | `ai-chat-service`                   | `debug-ui`                                              | `/api/v1/admin/*`                                                                                                                     | Local same-origin session guard; versioned config, provider credentials, MCP administration and token usage metadata; not remotely exposed                                                                                                                                                                                                                                                                                      |
| Deployment recovery             | `ai-chat-service`                   | 本机管理 UI                                              | `POST /api/v1/admin/config/recover-deployment`                                                                                         | 写操作需本机 admin token；只读取进程启动指定的部署源，不接受路径参数；成功后重启服务。备份不含 DPAPI 凭据 vault/加密部署快照，缺失时服务仅开放管理面                                                                                                                                                                                                                                                                               |
| E2E admin attention             | `ai-e2e`                            | `debug-ui`                                              | `GET /api/v1/admin/e2e/attention?limit=&offset=`                                                                                      | 返回跨项目失败运行与待决策事项。总览沿用 `workspaceUrl`，有 `job` 的编排入口默认展示候选变更，运行入口默认展示证据和运行决策。管理主机与 Vite 均优先于通用 `/api/v1/admin/*` 匹配该路由。                                                                                                                                                                                                                                                                                                                        |
| Browser debug REST              | `proxy-adapter`                     | `debug-ui` / `ai-e2e`                                   | `/debug/api/*`（SSE 流为 `/debug/api/stream`）                                                                                        | browser control、DOM 快照、MJPEG、SSE                                                                                                                                                                                                                                                                                                                                                                                           |
| Chat Agent Stream               | `ai-chat-service`                   | `debug-ui`                                              | `GET /api/v1/chat/sessions/:sessionId/stream`                                                                                         | 仅发送 `agent_stream.snapshot` → `agent_stream.event`；可见历史与 live 同源，公开消息历史 GET 不存在                                                                                                                                                                                                                                                                                                                           |
| Chat sessions                   | `ai-chat-service`                   | `debug-ui`                                              | `* /api/v1/chat/sessions`                                                                                                            | 会话 CRUD                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Chat control                    | `ai-chat-service`                   | `debug-ui`                                              | `POST /api/v1/chat/sessions/:sessionId/{pause,resume,interrupt,cancel}`                                                              | 暂停/恢复/中断/取消                                                                                                                                                                                                                                                                                                                                                                                                             |
| Provider preflight              | `ai-chat-service`                   | 任意                                                    | `POST /api/v1/test-ai`                                                                                                               | provider/model 探测和 gateway capability 状态；不返回 key 预览                                                                                                                                                                                                                                                                                                                                                                  |
| AI 生成                         | `ai-chat-service`                   | 无当前消费方（预留）                                     | `POST /api/v1/ai/generate`                                                                                                           | 无 session、无 tool 的单次 DSH LLM stream；ai-e2e 语义重写后不再调用，仅 debug-ui 的 AI 测试走 `/api/v1/test-ai`                                                                                                                                                                                                                                                               |
| 受限 Agent task（shipped）      | `ai-chat-service`                   | `ai-e2e`                                                | `POST/GET /api/v1/agent-tasks*`、`POST /:taskId/commands`、`GET /:taskId/{events,event-log,activity,activity-log}`、`GET /api/v1/skills` | `/events` 是控制面审计；`/activity` 是脱敏呈现流，两者序号和职责独立。模型只提交冻结 stepId，target/args 与 policy/grant/effect/数量/lease 由 wrapper 注入                                                                                                                                                                                                          |
| 业务版本资产（shipped）         | `ai-e2e`                            | `ai-e2e ui`                                             | `/api/v1/projects/:projectId/business-versions`、`/api/v1/business-versions/:versionId/*`、workspace/分类资产/revision 读            | 项目初始化、版本 create/list/get/copy、不可变 current revision、验证失效与工作台聚合读模型已交付                                                                                                                                                                                                                                                                                                                                |
| 资产 authoring（shipped）       | `ai-e2e`                            | `ai-e2e ui`                                             | Authoring job/snapshot/SSE、context thread、结构化 amendment、范围审批、安全边界、Agent/browser 验证、原子激活与 `locate_in_browser` | bootstrap/recheck/repair 和生产浏览器中心 UI 已闭环                                                                                                                                                                                                                                                                                                                                                                             |
| E2E Run（shipped）              | `ai-e2e`                            | `ai-e2e ui`                                             | formal create、控制/恢复/决策、snapshot-first SSE、outbox 驱动的 Agent/browser 协调、可视语义执行、证据提升与生产工作台已交付        | run 命令、决策、证据、跨服务协调与持久 event log                                                                                                                                                                                                                                                                                                                                                                                |
| E2E Agent 活动（shipped）       | `ai-e2e`                            | `ai-e2e ui`                                             | `GET /api/v1/{authoring-jobs/:jobId,runs/:runId}/{activity,activity-log}`                                                            | additive 本地单调序列；独立 activity cursor 聚合 Agent Task 活动并投影审批/验证/激活/依赖跳过等控制事实；按业务上下文隔离                                                                                                                                                                                                                                                                                                      |
| 环境与副作用策略（shipped）     | `ai-e2e`                            | `ai-e2e ui` / `ai-chat-service`                         | Run/Authoring snapshot、decision/event、policy evaluation/active grant 与 Agent task 输入                                            | local/test 自动放行、staging 高风险审批/active grant、production 业务写硬拒绝，以及逐 effectId/数量/grant runtime 交集已交付                                                                                                                                                                                                                                                                                                    |
| 浏览器执行控制面（in-progress） | `proxy-adapter`                     | `ai-e2e` / `ai-chat-service` / `browser-control-client` | `/api/v1/browser-execution/*`                                                                                                        | session/lease/operation query、artifact、snapshot-first SSE/event-log、TTL/hold 原始产物清理与 operation/idempotency 7 天账本清理 worker 已交付；CLI/Harness 客户端不增加路由。单活动 session/单 Context、opaque token hash、SQLite WAL、直接调试访问仲裁和重启 `outcome_unknown` 已生效；v1 在安全边界撤销/重发 control lease，不提供原地续租；未处理证据保持 `restricted/pending`，不承诺通用自动脱敏；video 和动画仍 pending |
| 能力协商（shipped）             | 三个后端服务                        | 其他服务/UI                                             | `GET /api/v1/capabilities`                                                                                                           | 三服务均已交付各自 capability；ai-e2e 已声明 structured amendment、Authoring/Run command 与 snapshot-first SSE。协议 major、功能和限制不含 secret，run preflight 不兼容时禁止静默回退                                                                                                                                                                                                                                           |

### 3.3 MCP 工具契约

- `proxy-adapter` MCP Server 只暴露 `browser-control.operation_execute/get/cancel`。旧 15 个 browser tools 不再进入 MCP consumer；Vision-agent 工具已移除。
- `ai-chat-service` 将 MCP transport 装配在模型不可见的 Cordis child scope；required server/discovery 失败即启动失败，只有显式 optional 的 remote HTTP MCP 可 quarantine。Schema 先编译为 DSH 支持的严格子集，不支持的 input/output schema 不发布；discovery timeout 会 abort transport、dispose scope 并拒绝迟到注册。
- 模型可见产品工具由 `GatewayToolBridge` 在启动时一次性投影到 DSH ToolRuntime，并使用部署期稳定 DSH-safe name；运行期不热同步组合树，原始 `operation_execute/get/cancel` 不进入该工具表。调用 timeout/cancel、retry、token meter 与 compaction 由 Harness runtime 统一承载。
- 视觉分析由 `ai-chat-service` 内部 `VisionAnalyzer` + `VisionToolProvider` 提供，仅注册 `vision.analyze_page` 与 `vision.resolve_target`。二者只接受通过 `VisionSnapshotBindingV1` 校验的 proxy-managed immutable bytes，不通过 MCP Server 暴露；所有环境均无 `vision.find_element`。
- `browser-control.operation_execute/get/cancel` 是 proxy MCP 的唯一浏览器工具面。`ai-chat-service` 只在隔离 DSH transport 中持有它们；受限 Agent 模型只看见预授权 `stepId`，wrapper 注入冻结 target/args、session/Tab/lease/token/leaseSequence/operation ID，get/cancel 不暴露给模型。
- `browser-control-client` 通过 HTTP 管理 capability/session/event-log/lease/artifact/ledger，只通过 `/mcp` 调用 execute/cancel；`nebula-browser` 和 DeepSeek 插件复用该客户端与受控会话，ai-e2e 只复用 HTTP 方法。event-log 支持 afterSeq/limit，session close 支持可选 leaseId/token（活动会话要求 control 凭证）；HTTP 错误保留 status/标准 Problem/cause，非标准错误统一 dependency_unavailable。DeepSeek profile 不得同时向同一 proxy 挂载未包装的通用 MCP bridge。
- DeepSeek 插件只向模型暴露 `nebula_browser_observe` / `nebula_browser_act`；后者逐次要求 Harness `allowed-once`，所有 binding/凭证/operationId 隐藏注入。
- wrapper 把模型调用限制为调用方冻结的 `stepId`，并对冻结 target/args、kind/operation/effectId、数量、policy evaluation/风险投影/active grant 与 lease Tab/operation 求交集；`proxy-adapter` 不解释 environment 或审批，只执行通用 operation 约束。
- `vision.analyze_page`/`vision.resolve_target` 只读取一次不可变 snapshot，返回页面摘要或可序列化 locator candidates，不操作浏览器；最终定位重解析仍归 proxy。
- 模型工具名规则：`nebula__<normalized-product-id>`，超过 64 字符附稳定 SHA-256 短 hash；product-id↔safe-name mapping 在启动装配时固定，更新需修改部署锁并重启。
- 配置入口：`PROXY_ADAPTER_URL + /mcp`（默认 `http://127.0.0.1:3000/mcp`）。
- dotenv 所有权按独立进程入口固定：服务进程分别从 `services/proxy-adapter`、`services/ai-chat-service`、`services/ai-e2e` 工作目录启动。proxy 与 ai-chat 依次读取 `.env`、`../.env`、`../../.env`；ai-e2e 依次读取 `.env.local`、`../.env`、`../../.env`，全部缺失时由 dotenv 回退工作目录 `.env`。既有 `process.env` 优先，`libs/shared`、UI 和可复用应用工厂不得加载环境文件。ai-chat 首次创建管理数据库时按原配置搜索链加载 JSON 并导入 `gateway-config.sqlite`；其后 SQLite active revision 是运行权威源。显式 `configPath` 仍决定初次导入源，`AI_CHAT_DATA_DIR` 指定管理数据目录。

### 3.4 共享类型契约（`@nebula-link-evo/shared`）

| 类型/模块                        | 路径                         | 消费方                                                                                  |
| -------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------- |
| 浏览器操作结果 schema/派生类型 | `types/browser-operation-result.ts` | `proxy-adapter`、`ai-chat-service`、`ai-e2e`、`browser-control-client`、`deepseek-harness-plugin` |
| 浏览器执行线协议与操作常量       | `types/browser-execution.ts` | `proxy-adapter`、`ai-chat-service`、`ai-e2e`、`browser-control-client`、`deepseek-harness-plugin` |
| Vision snapshot/artifact binding | `types/vision-snapshot.ts`   | `ai-chat-service`（消费）；proxy-adapter operation/artifact（权威生产语义）             |
| Agent Stream v1                 | `types/agent-stream.ts`      | `ai-chat-service`、`debug-ui`、`ai-e2e`、`agent-activity-ui`                            |
| Debug 事件                       | `types/debug-events.ts`      | `proxy-adapter`、`debug-ui`                                                             |
| 视觉标记                         | `types/vision-marker.ts`     | `proxy-adapter`、`debug-ui`                                                             |
| 常量                             | `types/constants.ts`         | 全部                                                                                    |
| Agent Stream 纯回放              | `utils/agent-stream.ts`     | `ai-chat-service`、`ai-e2e`、`agent-activity-ui`（直接重导出供 `debug-ui`、`services/ai-e2e/ui` 使用） |
| 域状态→AgentStreamState 映射     | `utils/agent-stream-state.ts` | `ai-chat-service`、`ai-e2e`                                                            |
| Snapshot-first SSE 写入器/帧编码 | `utils/snapshot-first-sse.ts`、`utils/sse-frame.ts` | `ai-chat-service`、`proxy-adapter`、`ai-e2e`                              |
| Frame counter                    | `utils/frame-counter.ts`     | `proxy-adapter`、`debug-ui`                                                             |
| 测试 mocks                       | `test-utils/mocks/*`         | 各包测试                                                                                |

> 修改这些契约 = 跨包变更，必须同步所有消费方 PRODUCT-SPEC 与本节。

### 3.5 Agent 活动投影与渲染契约

- shared 定义唯一 `AgentStreamSnapshotV1/EventV1/TurnV1/SectionV1`；所有事件带稳定 stream/turn/section 身份、单调 seq 和时间。
- `ai-chat-service` 只从已持久 DSH/Task 事实投影活动，必须 persist-before-publish；默认 reasoning 仅为确定性阶段摘要，只有服务端显式 `visibility=public` 才传正文。
- Tool/Skill 只公开脱敏名称、状态、摘要、版本/hash、预算与 artifact 引用；摘要最多 4 KiB，不嵌入原始 Skill 指令、secret、lease token 或超大 Tool 结果。
- Chat SSE 与 Agent Task activity SSE 只发送 `agent_stream.snapshot` 和 `agent_stream.event`。Task `/events`/`event-log` 继续作为控制面审计，不能被 UI 呈现流替代。
- Chat 生命周期以 `ai-chat-service` 的 `sessions_state` 为唯一权威，状态转换只经过本应用 `ChatSessionController`；正常完成保留 `completed`，cleanup 不覆盖 `paused/interrupted/cancelled/completed/blocked`。fresh snapshot 的顶层状态沿用既有映射：`completed` → `completed`、`interrupted` → `recovering`、`cancelled` → `idle`；公共 renderer 继续消费既有 Agent Stream 类型。
- `debug-ui` 使用 comfortable、ai-e2e Authoring/Run 使用 compact 公共 renderer；业务操作通过 slots 注入。公共 UI 包不拥有 API、SSE、store、router 或权限。
- shared `utils/agent-stream.ts` 唯一持有 `createEmptyAgentStream/reduceAgentStream/replayAgentStream`，经 root/`./utils` 导出；copy-on-write 不修改输入，跨 stream 和非递增 seq 原样忽略，允许间隙，同 sectionId 异 type 后 content delta 替换旧 section，empty generatedAt 固定 epoch。UI 入口直接重导出保持既有 API，两个后端直接调用 shared，不依赖 React；
- Chat 保留消息→turn 映射、持久 state 覆盖与当前 generatedAt；ai-e2e 保留业务事件投影、本地 seq 去重、activity 顶层 state 聚合和最后事件/空流当前时间。纯核心不含业务策略；
- `@nebula-link-evo/agent-stream-client` 是 Chat、Authoring、Run 的 React 活动传输 owner（shared + React，build-only/no-port），由 `src/connection-core.ts` 共享资源、代次、退避、snapshot gating、RAF 与 context teardown。`useAgentStreamConnection({ endpoint, streamId, enabled, onSnapshot, onEvents })` 保持既有行为：仅合法匹配 snapshot 后 live/reset backoff；open 不算 live，快照前 delta 丢弃，新快照取代旧 batch。错误持续以 1/2/4/8/16/30 秒退避；手动只立即连接/清 timer。
- 同一入口新增 `useSnapshotEventConnection<TSnapshot, TEvent = unknown>({ endpoint, contextKey = endpoint, enabled, snapshotEvent, eventFilter, onSnapshot, onEvent, validateSnapshot }) → { status, reconnect, disconnect }`，用于 generic snapshot envelope 与 named-event invalidation。envelope 缺少 `snapshot` 字段时忽略该帧（不回调、不进入 live）；可选验证拒绝的 snapshot 按退避自动重连，只有合法 snapshot 才进入 live；事件逐条交付且可在 snapshot 前交付，默认排除 heartbeat/comment。原生 EventSource 不支持任意 named event wildcard，通用 Hook 通过包内 SSE parser adapter 读取完整事件名集合，连接状态机仍与 Agent Hook 共用。services/ai-e2e/ui 语义业务事件流已迁移至该入口（`useSemanticEventStream` 为其薄封装，保留 snapshot 缓存替换与事件 invalidation 契约），工作区内不再存在手写 SSE parser。
- ai-e2e 控制事件投递机制：`semantic-workflow/asset/coordinator/run-control/amendment` 写仓储在事务提交后向进程内 `SemanticControlEventHub` 发布 authoring/run 控制事件与 authoring 消息；`/activity` 呈现流经 `ingestControlEvent/ingestAuthoringMessage` 增量投影（cursor 语义与 syncControlEvents 一致，5s 慢速同步兜底），`/events` 审计流订阅 hub 实时推送并以 5s poll 兜底、writer 按 seq 去重；两通道 wire 面、cursor 独立性与 afterSeq 语义不变。
- ai-e2e 子 Agent 活动摄取：coordinator 不再在 500ms tick 中轮询 `activity-log`；`AgentActivityIngester` 直连 ai-chat `/activity` SSE（fetch 流解析），接入/重连前按持久活动 cursor 做补读，snapshot 后再补读一次弥合竞态，错误按 1/2/4/8/16/30s 退避；append 幂等与 cursor 独立性保持，audit `listTaskEvents` 轮询不变。
- Chat wrapper 保留 store 与 optimistic 协调，E2E wrapper 保留局部 snapshot/shared reducer，状态带 endpoint/真实 job/run id，切换首 render 隐藏旧内容；semantic invalidation 流本轮仍独立，Run 恢复只读、不发送命令。宿主独立 dev/build/test:e2e 准备 `libs/shared`、`libs/agent-activity-ui`、`libs/agent-stream-client` dist；root build/dev 与 start.bat 的 ai-e2e UI build 遵循该依赖顺序。
- shared reducer 负责 seq 去重、稳定 section 更新、snapshot/live 恢复；UI 连接层以 RAF 批处理 live 更新，乐观 user turn 必须与服务端 turn 去重。
- ai-e2e 使用独立 activity cursor 消费 Agent Task activity-log，并以 additive 表保存 Authoring/Run 本地单调呈现序列；不得复用控制面游标或从活动文本推断业务状态。

### 3.6 浏览器目标定位与视觉标记契约（`proxy-adapter` 内部）

- **浏览器操作结果单源（shipped）**：`libs/shared/types/browser-operation-result.ts` 经显式 `./types/browser-operation-result` 唯一声明 operation record/status、artifact、resolved target 与 problem schema，Static 派生类型由旧 browser-execution type-only 重导出；root 不构造 schema。proxy 三个 MCP 工具直接引用同一 outputSchema，operation 使用既有 observe/act 词表，locator strategy 复用 browser-target；chat wrapper 只追加本地 Vision binding 类型，原完整接口与 provider 本地 schema 已退出。required/optional、SHA/size/snapshotId/target 整数边界保持，HTTP/DB/MCP 集合与 wire major 保持。
- 浏览器操作只接受 `libs/shared/types/browser-execution.ts` 的 operation 白名单和严格 target/args Schema；`BrowserOperationRequestV1` 以 kind/operation 判别到精确 args 映射，proxy 执行分支直接获得收窄参数；已删除旧跨包 `Action` 联合及其映射层。
- 7 级目标链：nebula-id → role → testid → aria → text → css → xpath。
- DOM 快照 v2.0：含 `data-nebula-id` 属性；element 归一化字段 `id` + `locator_bundle`。
- 视觉标记（Vision Marker）系统：通过 `data-nebula-id` 关联操作坐标与 DOM 元素；生产 Vision v2 不接收调用方 raw base64，而是通过 `VisionSnapshotBindingV1` 校验 proxy operation/artifact 的 session、Tab、lease sequence、request hash、status、SHA、MIME 与 size 后加载 immutable bytes。
- Vision 配置（ai-chat-service 内部）：`config.json` 的 `defaults.vision.{provider,model}` 映射为 Harness model route；缺失 secret fail closed，provider 不可用时工具不发布。

### 3.7 ai-e2e 后端消费契约

- AI 调用：只通过 `AgentTaskClient` 到 `/api/v1/agent-tasks` create/get/commands；Authoring 可申请 `vision.analyze_page`/`vision.resolve_target`，不存在单次文本生成或聚合 facade。
- Semantic 功能脚本 `nebula.ai-e2e.functional-script/1.0` 的入口页字段固定为 `pageScope.entryPageId`，运行时不读取旧根字段；三服务发布门禁以真实 HTTP/MCP/Chromium 验证候选激活、正式运行及未知结果禁止重放。
- 浏览器调用：`SemanticBrowserClient` 通过共享 browser-control-client HTTP 方法到 `/api/v1/browser-execution/*`，DTO 直接消费 shared；不得调用 debug 路由、客户端 MCP 操作或直连 Playwright/CDP。E2E 协调器继续持有 FIFO/outbox 与租约/操作生命周期。
- 下游服务缺失或 capability 不兼容时，依赖其执行的请求返回可判定失败，不静默回退。
- 脚本执行：只执行结构化 semantic 步骤，由 proxy-adapter 可视运行；不存在任意 TypeScript/JavaScript 执行路径。
- 并发：Authoring 与正式 Run 共享一个 FIFO 浏览器控制槽；同一时刻只有活动执行者持有 control lease。
- semantic 跨服务调用：`ai-e2e` 先写 integration outbox，再以原幂等键创建/查询 Agent task 与 browser session/lease/operation；SQLite 写事务内不等待网络。启动把遗留 dispatching 恢复为可重放状态，一次性 lease token 只进入本机加密 secret store。
- Agent 活动消费：通过 `/agent-tasks/:taskId/activity-log` 使用独立 cursor 聚合，并与 authoring/run 控制事实投影到各自 `/activity`；跨项目、URL 或业务上下文不得返回不可见活动。
- v1 三服务新控制面只允许 loopback/local 单用户部署；proxy 与 ai-chat 的可配置启动入口拒绝非 loopback host，ai-e2e 固定监听 `127.0.0.1`。capability、Origin 和 lease 不替代认证；远程/多用户属于产品范围扩展，在启用前必须另行定义并交付统一身份、授权与租户隔离，但不是当前 v1 技术债。
- browser lease 使用短期 32-byte opaque token，proxy 只持久化 hash/policy/expiry/process epoch；operation ledger 默认使用 proxy 自有 SQLite WAL。observe 默认最多 30 秒/一次指定观测，control 默认最多 5 分钟；客户端只在原子操作安全边界撤销并重发租约，v1 不提供原地续租。
- environment 来自 immutable deployment revision。local/test 自动允许已声明有界副作用；staging 单项非不可逆 create/update 自动，删除/批量/不可逆/上传在 browser job/control 前做一次当前 run/job 计划级审批；production 只允许显式认证会话变化和只读行为，业务写/上传硬拒绝且 v1 无绕过。权威契约见 `services/ai-e2e/docs/environment-side-effect-policy-contract.md`。

### 3.8 AI 双模型、MCP 与 Skills 契约

- **Harness runtime**：每个 `buildApp()` 实例创建独立 Cordis root；Chat 与 Agent Task 共用唯一 DSH Agent Loop。DSH zstd JSONL append-only log 是模型 transcript 事实源，SQLite 只保存控制面、幂等、公开事件投影与 durable watermark。
- **分析/决策模型**（`ai-chat-service` `defaults.decision`）：理解 PRD/文档与浏览器证据并规划动作；常规模型映射 Pi provider profile，GLM 使用专用 JWT adapter。`/api/v1/ai/generate` 是无 session/tool 的单次 DSH LLM stream。
- **视觉模型**（`ai-chat-service` `defaults.vision`）：主代理和子代理均可调用，每次只处理一个完整、不可变且经 proxy binding/hash/MIME/size/status 验证的 snapshot；生产工具为 `vision.analyze_page`/`vision.resolve_target`，不保存流程状态、不调度脚本、不操作浏览器。
- **目标引用**：跨服务只传递可序列化的 `snapshot_id` / `nebula_id` / `locator_bundle` / confidence / evidence；`Page` / `Locator` / `ElementHandle` 等真实 Playwright 对象只存在于 `proxy-adapter` 进程内。
- **MCP**：`proxy-adapter` 只提供浏览器 MCP 服务；隔离 transport、严格 schema quarantine、模型可见产品 wrapper 与 DSH ToolRuntime 归 `ai-chat-service`。raw operation 只允许 wrapper 内隐藏调用。
- **Skills**：可复用 Skills 的发现、加载、注册、权限和执行隔离归 `ai-chat-service`；v1 从 `AI_SKILLS_DIRS` 加载本地只读、固定 id/version/hash 的声明式指令包，不执行附带代码、不联网安装、不能扩权。每个 Agent task 最多固定一个当前 Skill，工具与预算只能在 task 和既有浏览器授权内继续收缩。
- **Agent Task 协议单源（shipped）**：`libs/shared/types/agent-task.ts` 经显式 `./types/agent-task` 导出 TypeBox schema/Static DTO、status、command、event 和 BrowserStep（含 videoSegment）；Chat create/commands 在 HTTP 唯一结构校验，服务处理授权/预算等语义并派生内存 steps，executor/pause/resume 直接复用，重启不重放脱敏请求。创建绑定含 lease token；公开/持久请求独立脱敏 schema 永不含 token。`libs/shared/types/browser-target.ts` 经 `./types/browser-target` 唯一声明 target/locator，browser-execution 维持原 type 入口，proxy MCP 与 Agent Task 共用，框架构造不经 shared root 进入 UI。
- **受限 Agent 任务（shipped）**：`ai-chat-service` 的 `/api/v1/agent-tasks` 接收不可变输入、工具白名单、可选单 Skill 精确 pin、预算、模型不可见 browser binding、冻结步骤和 policy/grant 快照；模型只选择 stepId，wrapper 注入 target/args 并做 effect/数量/grant/lease 交集。stateVersion、command 幂等、安全 checkpoint、queued cancel、event-log、snapshot-first SSE 与 Skill 审计已交付；环境矩阵和审批仍由 ai-e2e 权威持有，proxy 操作账本归 proxy。
- **可信插件**：同进程扩展仅支持部署期 lock 精确固定的 direct dependency，并校验 realpath/entry/tree/config digest/DSH-Cordis ABI/peer closure；全部 required，加载失败即启动失败。运行期禁止安装、HMR 或修改组合树；低信任扩展仅允许 optional remote HTTP MCP quarantine。
- 完整双模型、Skill manifest、权限交集与 prompt injection 边界见 `services/ai-e2e/docs/ai-model-skill-contract.md`；精确 Agent task API/事件见 `services/ai-e2e/docs/service-api-event-contract.md`。
- provider alias/model name 只是角色实现配置，不改变“分析/决策模型”和“视觉模型”的产品职责。

### 3.9 ai-e2e 业务版本、脚本与代理编排契约

- **页面锚点（in-progress）**：页面 current revision 保存不含 Origin 的 route mode/template/identity query 和唯一签名，命名 baseline variant/revision 表已交付；完整参数 Schema、运行匹配、动态参数和基线采集仍 pending。
- **功能模块（in-progress）**：semantic v1 已有页面→业务模块→功能模块→多个稳定 FunctionalScript 身份/修订关系；公开资产 authoring 与 semantic 执行仍 pending。
- **模块需求文档（in-progress）**：不可变 requirement revision 与逐功能点 coverage 数据基座已交付；PRD/DOM/截图融合生成和公开 authoring 接口仍 pending。
- **功能脚本与场景（shipped）**：版本隔离的功能脚本/场景稳定身份、不可变 current revision、模块归属、场景调用引用、无环校验、结构化 Authoring、TODO/尝试与语义执行已接通；功能脚本 valid/current 写入统一经过可导出 TypeBox JSON Schema 与独立静态引用 validator，不接受旧字段或兼容转换。
- **业务版本（in-progress）**：用户 create/list/get、来源版本、部署/Git 标识和幂等原子 `copy` 已交付；copy 为 current PRD/变量/决策/基线/需求/coverage/dependency/semantic 资产生成新身份、重写内部引用并增加共享 blob ref count，不复制验证、运行、证据 manifest、实际数据或秘密。目标保持 `needs_recheck`。deployment-profiles 管理路由 pending（当前仅项目创建时内联默认 profile）；版本作用域写路由、validate 与通用资产 revision 写/activation 见 `services/ai-e2e/docs/service-api-event-contract.md` §3。
- **持久化（shipped）**：纯 semantic migration 001、014–020 已交付项目/资产治理、authoring/run/browser queue、decision/policy/evidence/outbox/external link/结构化 amendment、长期证据保留清理（019）与 agent activity（020）表与核心原子仓储；不读取或导入旧表。
- **主代理 / 页面子代理（shipped）**：持久 authoring/run 状态、计划/TODO/变量、browser FIFO 和确定性协调器已接通 Agent task、短期 lease、恢复、依赖跳过与验收；任一时刻只有一个执行型页面任务。
- **上下文（pending）**：大多数派发使用干净子代理上下文；登出等可恢复中断可由主代理在页面状态和副作用检查后续接原上下文，否则从检查点与授权变量重建。
- **串行调度与身份（shipped）**：ai-e2e 持久 `browser_jobs` FIFO、全库单 active 槽、proxy session/lease 派发、显式释放和重启收敛已接入；每个 browser session 固定单 Context/active actor。
- **环境与副作用安全（Run/Authoring shipped）**：共用纯 evaluator，evaluation/grant SQL 唯一归 E2E policy repository，复用 017 表；candidate 构建时冻结实际去重验证计划，审批精确绑定 context/version/deployment/source plan/projection/policy。范围批准不替代副作用批准；queue/start/resume/lease/dispatch 和重启 create/resume outbox 重验，终态同事务失效。staging 整体 approval_required 的低风险 task 子集也必须 active same-hash grant，Chat 保留逐 effect/数量/参数交集。lease 后失败回收控制权，撤销失败持久恢复；无新 revoke endpoint/TTL，上传/集合执行、跨 context 或 locator/缩小计划复用及跨 effects 全局聚合仍 pending。
- **编排与执行分属两层（shipped）**：页面任务图、模块范围与验收标准归 `ai-e2e`；模型调用、MCP 工具和 Skills 执行归 `ai-chat-service`。semantic v1 已接入 Agent task/Skill tool loop；核心服务仅保留 canonical v1 路由和工具面，不提供兼容别名或静默回退。
- **页面任务与控制租约（shipped）**：主代理派发不可变页面任务包并持有共享浏览器生命周期；页面任务只取得指定 TODO、Tab、工具和输出槽的短期租约。跨服务只传稳定引用和非秘密约束，不传 Playwright 对象或凭据值。
- **可视语义执行（shipped）**：结构化脚本确定性投影为受限 `operation_execute` 步骤，冻结 target/args 并关联 operation、截图/DOM 与 evidence manifest；结果不确定先进入决策/恢复。ai-e2e 以持久 seq 游标直接消费 browser session event-log，并以权威 session/operation 查询补全状态与证据。
- **跨服务 API/事件（shipped）**：三服务 capability、Agent/browser 控制面、Vision v2 evidence binding，以及 ai-e2e Project/Authoring/Run API/SSE、outbox coordinator、逐 effect 授权和证据提升已交付；ai-e2e 直接消费 Agent task/browser session 持久 event-log，游标落在 opaque external link，重启后可继续补洞。
- **资产生成/复核/修复（shipped）**：bootstrap/recheck/repair 均创建结构化 Agent 候选，接入同页跨模块/跨 URL 影响审批、安全边界、真实浏览器验证、revision verification 和原子激活。
- **产品切换（shipped）**：ai-e2e 已完成纯 semantic clean cut，只使用独立 semantic 数据库和 canonical v1 路由，不提供旧资产导入、读取或兼容。
- **分层状态与传播（shipped）**：Run/plan/TODO/dependency/page task/attempt/variable/decision/command/event、正式 Run 冻结/命令、Agent/browser 页面执行、依赖传播、恢复/决策与公开 snapshot/SSE 已交付。
- **决策与证据（in-progress）**：版本/运行决策、计划级 grant、内容寻址 artifact、append-only evidence、sealed manifest、proxy operation/截图/DOM 自动提升、proxy 短期原始产物 TTL/hold 清理及 ai-e2e 长期原始证据 7/30 天保留清理已交付；未按项目规则处理的截图/DOM 保持 `restricted/pending`。v1 不承诺通用自动脱敏；开放证据外发、共享、远程/多用户访问或项目级隐私策略前，必须先定义脱敏与权限验收标准并交付实现。生产 UI 恢复仍 pending。
- **DOM 变化局部修复（in-progress）**：当前只有 run 级诊断/自动修复；目标是只修复当前业务版本内受影响的功能脚本并重新验证。

---

## 4. 全局修改维护协议 [MUST-MAINTAIN]

> **强制约束**：以下任一变更必须同步本索引与对应包 PRODUCT-SPEC，禁止漂移。

### 4.1 全局触发器

| 触发                                                                                        | 必须更新                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 新增 / 删除 / 重命名包                                                                      | 全局产品规格索引 + 依赖方向 + 端口与基址                                                                                                                                                                                                                                                                                                                                                         |
| 新增 / 删除 / 修改跨包 HTTP/SSE 路径                                                        | 跨包契约（3.2） + 提供方与所有消费方 PRODUCT-SPEC 的路由登记                                                                                                                                                                                                                                                                                                                                     |
| 修改 MCP 工具集（`browser-control.*`）或 ai-chat-service 内部视觉工具                       | 跨包契约（3.3） + `proxy-adapter` + `ai-chat-service` PRODUCT-SPEC + 对应 API/模型契约                                                                                                                                                                                                                                                                                                           |
| 修改 `@nebula-link-evo/shared` 公共类型                                                     | 跨包契约（3.4） + `shared` + 所有消费方 PRODUCT-SPEC                                                                                                                                                                                                                                                                                                                                             |
| 修改 Agent 活动契约、投影或渲染行为                                                        | 跨包契约（3.2、3.4、3.5、3.7） + `shared`、`agent-activity-ui`、`debug-ui`、`ai-chat-service`、`ai-e2e` PRODUCT-SPEC + 服务事件契约与 shipped 清单                                                                                                                                                                                     |
| 修改 action 类型集合 / 7 级目标链 / DOM 快照格式 / 截图格式                                 | 跨包契约（3.6） + `proxy-adapter` + `debug-ui` + `ai-chat-service` PRODUCT-SPEC + 根 README 相关章节                                                                                                                                                                                                                                                                                             |
| 修改 ai-e2e 后端消费契约                                                                    | 跨包契约（3.7） + `ai-e2e` PRODUCT-SPEC                                                                                                                                                                                                                                                                                                                                                          |
| 修改 ai-e2e 客户端架构（facade 拆分、客户端增删、消费端点变更）                             | 跨包契约（3.7） + `ai-e2e` PRODUCT-SPEC §1 + 根 README "AI E2E 需求基线"                                                                                                                                                                                                                                                                                                                         |
| 修改分析/决策模型、视觉模型、MCP 聚合或 Skills 职责                                         | 跨包契约（3.8） + `ai-chat-service` PRODUCT-SPEC + `services/ai-e2e/docs/ai-model-skill-contract.md` + 根 README "核心产品架构"                                                                                                                                                                                                                                                                           |
| 修改业务版本、页面锚点、功能脚本、场景调用图、主/页面子代理、上下文、可视执行或失败证据     | 跨包契约（3.9） + `ai-e2e` PRODUCT-SPEC + `services/ai-e2e/AGENTS.md` + `services/ai-e2e/docs/requirements-baseline.md`；涉及版本/页面同步 `services/ai-e2e/docs/version-page-asset-contract.md`，功能脚本同步 `services/ai-e2e/docs/functional-script-contract.md`，场景编排同步 `services/ai-e2e/docs/scenario-orchestration-contract.md`，代理/浏览器执行同步 `services/ai-e2e/docs/agent-browser-execution-contract.md` + 根 README "核心产品架构" |
| 修改 Agent 任务输入/工具作用域或浏览器会话、Tab、控制租约、原子操作、结果账本与生命周期事件 | 跨包契约（3.2、3.3、3.8、3.9） + 三服务 PRODUCT-SPEC + `services/ai-e2e/docs/agent-browser-execution-contract.md` + `services/ai-e2e/docs/service-api-event-contract.md`                                                                                                                                                                                                                                           |
| 修改 browser-control-client CLI/退出码/token/attach/恢复语义或 DeepSeek 工具/审批/bundle    | 跨包契约（3.2、3.3、3.4） + 两个 integrations PRODUCT-SPEC + `shared`/`proxy-adapter` PRODUCT-SPEC + 对应 shipped 清单                                                                                                                                                                                                                                                                           |
| 修改 environment、副作用分类/风险投影、计划级审批或逐工具 effectId/grant 门禁               | 跨包契约（3.2、3.3、3.7、3.8、3.9） + 三服务 PRODUCT-SPEC/AGENTS + `services/ai-e2e/docs/environment-side-effect-policy-contract.md` + 语义 Schema/数据/API/迁移契约 + 根 README                                                                                                                                                                                                                          |
| 修改运行/TODO/尝试状态、决策、依赖传播、证据所有权/完整度/保留/脱敏或运行快照事件           | 跨包契约（3.9） + `ai-e2e` PRODUCT-SPEC/AGENTS/UI AGENTS + `proxy-adapter` PRODUCT-SPEC（涉及原始产物时） + `services/ai-e2e/docs/run-state-decision-evidence-contract.md`                                                                                                                                                                                                                                |
| 修改语义脚本 Schema、动作/断言/引用白名单或映射                                             | 跨包契约（3.6、3.9） + `ai-e2e`/`proxy-adapter` PRODUCT-SPEC + `services/ai-e2e/docs/functional-script-contract.md` + `services/ai-e2e/docs/semantic-script-schema.md`                                                                                                                                                                                                                                             |
| 修改业务版本/资产修订/运行/决策/事件/证据/outbox 表、copy 或状态事务                        | 跨包契约（3.9） + `ai-e2e` PRODUCT-SPEC/AGENTS + `services/ai-e2e/docs/target-data-model.md` + `services/ai-e2e/docs/service-api-event-contract.md` + 相关产品契约                                                                                                                                                                                                                                                 |
| 修改 ai-e2e migration baseline、能力门禁、纯 semantic 产品边界或发布验收                    | 跨包契约（3.2、3.9） + 三服务 PRODUCT-SPEC + `services/ai-e2e/docs/target-data-model.md`                                                                                                                                                                                                                                                                                                                  |
| 修改端口分配                                                                                | 跨包契约（3.1） + 全局索引 + 根 README Packages 表 + 根 README Architecture 拓扑                                                                                                                                                                                                                                                                                                                 |
| 修改依赖方向（如新包依赖、facade 拆分）                                                     | 依赖方向图 + 全局索引                                                                                                                                                                                                                                                                                                                                                                            |

### 4.2 包级触发器（在各包 PRODUCT-SPEC 内详细列出）

每个包的 PRODUCT-SPEC 第 5 节定义本包的"修改维护协议 [MUST-MAINTAIN]"，包含模块/路由/功能/store 等的同步要求。包内变更**只需**更新本包 PRODUCT-SPEC；跨包变更**额外**需要更新本索引的跨包契约章节。

### 4.3 维护流程

1. **判断范围**：变更属于包内（仅本包 PRODUCT-SPEC）还是跨包（本索引 + 所有受影响包）。
2. **先读后改**：修改前先读取相关 PRODUCT-SPEC 章节，确认当前状态。
3. **同步更新**：在同一次提交中同步所有受影响的 PRODUCT-SPEC 与本索引。
4. **验证一致性**：检查代码现实、PRODUCT-SPEC、AGENTS、README、长期记忆之间无矛盾。

### 4.4 测试与覆盖率门禁

- 根 `pnpm test` 运行工作区测试；Windows 发布门使用串行工作区执行以避免资源竞争。
- 根 `pnpm test:coverage` 串行运行所有声明覆盖率脚本的工作区，并由各包 `vitest.config.ts` 提供当前防回退阈值；关键状态机、授权、SSE、Vision、投影/协调器和 browser execution 仍须以 lines ≥80%、branches ≥70% 作为完整验收目标。
- `pnpm test:e2e` 串行执行 proxy canonical control plane、ai-chat Agent browser loop、ai-e2e 三服务 semantic 旅程、CLI/Harness 真实消费者、Debug UI Chat/SSE Playwright 与 ai-e2e UI 项目/bootstrap Playwright；只允许真实公开入口、真实 transport 和真实 Chromium，Fastify `inject`、fake client 或直接 executor 调用只能归入单元/集成测试。
- 两个 UI E2E runner 与 Debug AI 子 launcher 共用 `tools/e2e-process-lifecycle.mjs`；每轮在本工作区 `.tmp` 下创建唯一 runroot，所有测试数据库、配置和产物归其所有。成功、启动失败、非零退出与中断均精确停止并等待本轮 PID 树退出后删除目录，不复用开发服务、不写默认数据；Windows 按已登记 PID 与创建身份确认进程，目录验证绝对路径与 reparse 边界，失败清理报告错误。`pnpm test:launchers` 的 Node 内置生命周期回归纳入根 `pnpm test`。
- 全工作区 build/type-check 使用 TypeScript 7 原生 `tsc`；`typescript` npm alias 指向 `@typescript/typescript6`，仅作为 `typescript-eslint` 等编译器 API 消费方的兼容层，依赖门禁必须同时验证两个 CLI 版本和 peer 完整性。
- CI 的 Node 版本必须满足根 `engines`，并执行 frozen install、lockfile dedupe、生产依赖 audit、Harness BOM、metadata/source format、build、全工作区 type-check、lint、串行 test、coverage 与完整根 E2E；Linux 使用 `xvfb-run` 承载所有 headed Chromium 验收。

关键 shipped 能力的自动化证据映射如下；表内 E2E 均由根 `pnpm test:e2e` 在 CI 中执行：

| 规格能力                                                                                                                | 自动化证据                                                                        | 独立命令                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| proxy canonical session/lease/operation、MCP、活动 operation 期间的人机读写仲裁、queued cancel 与崩溃重启恢复           | `services/proxy-adapter/tests/e2e/{canonical-control-plane,restart-recovery}.e2e.test.ts`  | `pnpm --filter proxy-adapter test:e2e`                            |
| ai-chat 受限 Agent、DSH tool loop、Chat 控制/重启恢复、Vision 真实 artifact 成功/拒绝链、隐藏 raw proxy tool 与持久终态 | `services/ai-chat-service/src/agent-tasks/agent-browser-loop.e2e.test.ts`                  | `pnpm --filter ai-chat-service test:e2e`                          |
| ai-e2e semantic candidate、真实浏览器验证、正式 Run 与拒绝策略                                                          | `services/ai-e2e/tests/e2e/semantic-journey.e2e.test.ts`                                   | `pnpm --filter ai-e2e test:e2e`                                   |
| browser-control CLI 与 DeepSeek Harness 受控消费者                                                                      | `integrations/deepseek-harness-plugin/tests/e2e/controlled-consumers.e2e.test.ts` | `pnpm --filter @nebula-link-evo/deepseek-harness-plugin test:e2e` |
| Debug UI 启动、canonical Chat/SSE 与会话恢复入口                                                                        | `apps/debug-ui/e2e/specs/page-load.spec.ts`                                            | `pnpm --filter debug-ui test:e2e`                                 |
| ai-e2e UI Project、bootstrap、candidate 验证/激活、正式 Run、证据与 reload 恢复                                         | `services/ai-e2e/ui/e2e/project-authoring.spec.ts`                                         | `pnpm --filter ai-e2e-ui test:e2e`                                |
| 全工作区单元/集成与覆盖率防回退                                                                                         | 各包 `*.test.ts(x)` 与 `vitest.config.ts`                                         | `pnpm -r --workspace-concurrency=1 test`、`pnpm test:coverage`    |

---

## 5. 仓库范围技术债（影响多个包）

| 缺口                                                                                            | 类型      | 状态  | 影响范围                 |
| ----------------------------------------------------------------------------------------------- | --------- | ----- | ------------------------ |
| 并行 Root `pnpm test` 偶尔触发 Windows Vitest hook/资源竞争超时；Windows 发布门使用全仓串行测试 | tech-debt | known | `proxy-adapter`、两个 UI |

详见各包 PRODUCT-SPEC 的已知缺口/技术债章节与根 README "Tech Debt" 章节。

---

## 6. 关联文档

- 根 `README.md` — 项目级 README（含 Packages、Architecture、Product Spec、Roadmap、Tech Debt）
- 根 `AGENTS.md` — 仓库范围开发约束
- 各包 `PRODUCT-SPEC.md`（见第 1 节索引）
- 各包 `AGENTS.md`（见第 1 节索引）
- `docs/architecture.md` — 系统架构详解
- `docs/reference/ai-operation-flow.md` — AI 操作执行模型
- `docs/reference/debug-page-integration-api-reference.md` — Proxy Adapter API
- `docs/reference/ai-e2e-ui-architecture.md` — ai-e2e UI 架构
- `services/ai-e2e/docs/agent-browser-execution-contract.md` — 页面任务、Agent 作用域、浏览器控制租约、原子操作与可视事件契约
- `services/ai-e2e/docs/run-state-decision-evidence-contract.md` — 分层状态、失败传播、决策、证据与人工控制契约
- `services/ai-e2e/docs/semantic-script-schema.md` — 首期语义功能脚本机器 Schema 与浏览器动作映射
- `services/ai-e2e/docs/target-data-model.md` — 目标关系表、不可变修订、copy/运行事务和内容寻址证据存储
- `services/ai-e2e/docs/asset-authoring-repair-contract.md` — 从零生成、复核、真实验证、影响分析和局部修复
