# debug-ui — 产品规格 (PRODUCT-SPEC)

> 一句话目标：提供本机 AI 网关管理工作台与浏览器调试面板；通过同源 API 连接 ai-chat-service、proxy-adapter 和 ai-e2e。
> 端口：`:5173`（Vite dev / `pnpm start` 同源入口） ｜ 路由：HashRouter ｜ base path：`/debug/`

---

## 1. 包级目标与边界

### 目标

- 管理界面提供总览、供应商与模型、模型路由、调用与 Token、工具连接；调试界面保留 Monitor/Control/AI 和右侧 DOM Elements/配置面板。History 与 Interactions 活动视图尚未实现。
- 提供"双画布系统"：MJPEG 30FPS 实时视频流 + 带标注的截图画面。
- 提供统一 Agent 活动渲染：optimistic user turn + Agent Stream snapshot/live 单一数据源。
- 提供 LiveKit 升级路径：新用户默认 MJPEG，选择 WebRTC 时按需加载 LiveKit；既有持久化传输选择继续生效，token 拉取成功后切换到 LiveKit 视频传输。

### 边界

| Owns                                                                                  | Consumes                                                                      | Does NOT own                                         |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------- |
| 全部前端代码（React 19 + Vite + CSS Modules + Zustand + TanStack Query）              | `ai-chat-service` :3001 的 Chat SSE 与 control API                            | 后端逻辑                                             |
| 6 大 feature 模块（layout / runtime / chat / playwright-control / config / liveview） | `proxy-adapter` :3000 的 browser debug REST + MJPEG + DOM 快照 + debug stream | 浏览器引擎、AI provider、MCP Server                  |
| E2E 测试（`e2e/`，Playwright）                                                        | `@nebula-link-evo/shared` 类型                                                | 任何后端业务逻辑                                     |
| App Shell（HashRouter、routes、layout）                                               |                                                                               | `services/proxy-adapter/src/static/debug/` 历史路径（已废弃） |
| Zustand stores（layout / runtime / chat / playwright-control）                        |                                                                               | Tailwind / CSS-in-JS（仅用 CSS Modules）             |
|                                                                                       |                                                                               | SSR / server components / 宽泛路由或组件代码分割     |

### 硬约束

- **不**把前端代码放回 `services/proxy-adapter/src/static/debug/`。
- **不**在 module 代码中硬编码 `localhost` URL（用 same-origin `/api`、`/debug/api`）。
- **不**在后端验证已在 UI 中重复实现。
- **不**使用 CSS-in-JS 或 Tailwind。
- **不**做宽泛路由/组件 code splitting 或 lazy loading；LiveKit 视图（`MonitorMainShell` 动态 import）是唯一批准的按需加载边界，配套 `vite.config.ts` 的 vendor-react / vendor-livekit 分组。
- **不**使用 SSR / server components（纯 SPA）。
- **不**使用 plain DOM 或 `window.*` 全局模式（用 React idioms）。
- **`/#/chat` 必须以 Agent Stream SSE 作为唯一历史与 live 源**；公开消息历史 GET 已移除。
- Chat `useChatStream` 仅接 `@nebula-link-evo/agent-stream-client` snapshot/events 到 store，旧连接/parser/5次重试/RAF 全部退出；连接状态独立于业务 streamingState，header 显示恢复状态和立即重连。只在合法快照后 live，持续 30 秒封顶退避，清理丢 batch 保留内容。StatusIndicator 在公共 owner 支持 reduced-motion。独立 dev/build/test:e2e 构建公共依赖，Playwright 用生产 preview 与真实 API。
- **每次 Chat SSE 连接必须先接收 `agent_stream.snapshot`，随后只接收 `agent_stream.event`**。长会话也由服务端一次返回完整快照，前端从该快照的 seq 续接。事件必须通过 shared 运行时守卫和 shared 唯一纯 reducer（由公共 UI 包直接重导出），不接收其他 wire discriminant。
- Chat 生命周期由后端 `sessions_state` 唯一持有，由后端每应用实例的 `ChatSessionController` 转换；正常完成保留 `completed`，cleanup 不覆盖 `paused/interrupted/cancelled/completed/blocked`。UI 消费 fresh snapshot 的既有顶层映射：`completed` → `completed`、`interrupted` → `recovering`、`cancelled` → `idle`，继续复用公共 renderer。
- 本地 TS import 保留 `.js` 后缀；`@/` alias 指向 `src/`。

---

## 2. 模块清单

| 模块                       | 路径                                                                                                                                                                                                                            | 状态    | 职责                                                                                                | 边界/契约                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| App Shell                  | `src/main.tsx`、`src/app/`（App、routes、layout）                                                                                                                                                                               | shipped | 入口、HashRouter、路由表                                                                            | 管理路由 `/overview`、`/providers`、`/routing`、`/calls`、`/settings`；调试路由 `/`、`/chat` |
| Admin feature              | `src/features/admin/`（api、hooks、components、`lib/config-editors.ts`）                                                                                                                                                       | shipped | 网关总览、供应商/模型、决策与视觉路由、调用 Token、MCP/版本设置；E2E 关注摘要                              | `ProviderManagementPage.tsx` 独立承载 provider 编辑；管理 API 经同源 `/api/v1/admin/*`；E2E attention 由 ai-e2e 提供 |
| Layout feature             | `src/features/layout/`（store/layout.store、index）                                                                                                                                                                             | shipped | 全局布局状态                                                                                        | Zustand store                                                                            |
| Runtime feature            | `src/features/runtime/`（store/runtime.store、lib/{debug-stream-client,apply-playwright-status,refresh-browser-status}、hooks/{useDebugStream,useBrowserStatus}、components/{MonitorSidebarShell,MonitorMainShell}）                                   | shipped | 运行时状态、debug stream 客户端、监控主面板                                                         | 监控面板                                                                                 |
| Chat feature               | `src/features/chat/`（store/chat.store、hooks/useChatStream、components/{MessageList,Composer,SessionSelector}、types）                                                                                                                         | shipped | 会话选择、optimistic user turn、Agent Stream 连接与控制操作                                           | comfortable 公共 renderer；无独立 Thinking/Tool/Message 卡片                             |
| Agent activity UI          | `@nebula-link-evo/agent-activity-ui`                                                                                                                                                                                            | shipped | 直接重导出 shared reducer/replay、renderer、主题与业务 slots                                                              | 本包不维护协议 adapter                                                                    |
| Playwright-control feature | `src/features/playwright-control/`（store/control.store、lib/{dom-elements,logger}、components/{BrowserBasicShell,PageInteractionShell,OperationLogsShell,DomElementsTable,SelectedElementCard}、api/{control.adapters,index}） | shipped | 浏览器控制 UI、操作日志、DOM 元素表                                                                 |                                                                                          |
| Config feature             | `src/features/config/`（api、components/{ConfigPanel,HealthStatusCard,McpStatusList,McpToolsModal,ConnectivityTest,AiTest}、types）                                                                                                                                                                     | shipped | 无 secret 运行配置、健康检查、MCP 工具展示、AI connectivity test                                    | 不提供 key preview/verify UI                                                             |
| Liveview feature           | `src/features/liveview/`（components/{LiveViewCanvas,LiveKitView,LiveViewOverlayLayer,TransportToggle}、hooks/useLiveKit、lib/{mjpeg-parser,coordinates}）                                                                      | shipped | MJPEG 画布 + 按需 LiveKit 升级路径 + 覆盖层                                                         | 新用户默认 MJPEG；选择 WebRTC 才加载 LiveKit；加载/不可用时保留 LiveViewCanvas；LiveKit 必须保留最后一帧 + overlay 状态跨瞬时断连 |
| Shared UI                  | `src/shared/ui/`（Tabs、StatusIndicator、Modal、LoadingSpinner、ImagePreviewModal、Accordion）                                                                                                                                  | shipped | 可复用组件                                                                                          |                                                                                          |
| Shared API                 | `src/shared/api/`（client、endpoints）                                                                                                                                                                                          | shipped | REST 客户端与端点定义                                                                               |                                                                                          |
| Shared Query               | `src/shared/query/`（query-client、query-keys、hooks、QueryProvider）                                                                                                                                                           | shipped | TanStack Query 配置                                                                                 |                                                                                          |
| Shared lib                 | `src/shared/lib/date.ts`                                                                                                                                                                                                        | shipped | 日期工具（Day.js）                                                                                  |                                                                                          |
| Shared testing             | `src/shared/testing/testids.ts`                                                                                                                                                                                                 | shipped | 集中式 testid 注册表                                                                                | 必须从这里取，禁止散落                                                                   |
| Vite config                | `vite.config.ts`                                                                                                                                                                                                                | shipped | base `/debug/`；默认 `/api/v1/{chat,ai,test-ai,config}` → :3001、其余 `/api`、`/debug/*`、`/mcp` → :3000；E2E 可注入隔离 target | canonical v1 AI 路径必须排在通用 `/api` proxy 之前                                       |
| 类型补充                   | `src/vite-env.d.ts`                                                                                                                                                                                                             | shipped | Vite 环境类型                                                                                       |                                                                                          |
| E2E                        | `e2e/`（specs、fixtures、utils）、`scripts/{run-e2e,start-ai-chat-e2e}.mjs`、`tools/e2e-process-lifecycle.mjs`                                                                                                                       | shipped | Playwright 启动真实 proxy/ai-chat/Vite；每轮独立 `.tmp` runroot 和动态端口覆盖 shell、debug SSE 连接/失败/重连及 Chat session/SSE assistant 响应 | 不复用已有服务，不调用外部模型；proxy cwd、AI 配置/数据、报告/测试产物均归本轮目录；结束、启动失败或中断均精确回收 PID 树后删除本轮目录 |
| 单元测试                   | `src/**/*.test.tsx`、`vitest.config.ts`                                                                                                                                                                                          | shipped | Vitest + @testing-library/react + 全包覆盖率防回退                                                  | 测试 setup 隔离 Canvas、LiveKit 与网络副作用                                             |

---

## 3. 页面 / 路由登记

| 路由（HashRouter）                   | 页面/Shell                                                                                                        | 状态    | 主要数据源                                                | 说明                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------------------------- | ----------------------------- |
| `/`（DebugPage）                     | Monitor（MonitorSidebarShell + MonitorMainShell）                                                                 | shipped | `proxy-adapter` :3000（debug stream、MJPEG、DOM 快照）    | 监控浏览器状态、AI 分析结果   |
| `/`（DebugPage → Control 标签）      | Control（BrowserBasicShell + PageInteractionShell + OperationLogsShell + DomElementsTable + SelectedElementCard） | shipped | `proxy-adapter` :3000（playwright control、DOM elements） | 浏览器控制台                  |
| `/chat`（ChatPage）                  | comfortable Agent 活动面板                                                                                         | shipped | `ai-chat-service` :3001（Agent Stream SSE、control）      | snapshot/live 唯一呈现源       |
| `/chat?sessionId=<id>`               | 指定 Chat session                                                                                                  | shipped | `ai-chat-service` :3001                                  | 可从调用记录按 sessionId 返回；Chat 也可跳到带相同 sessionId 的调用页 |
| `/overview`（管理总览）              | 网关总览与跨项目待处理事项，数量和最近 6 项同步刷新，按类型提供“处理决策”或“查看证据”入口                               | shipped | ai-chat-service 管理 API + ai-e2e attention API           | 管理首页                         |
| `/providers`（供应商与模型）         | Provider、模型与凭据状态                                                                                              | shipped | ai-chat-service 管理 API                                  | 凭据仅显示状态                   |
| `/routing`（模型路由）               | 决策/视觉主备线路与运行参数                                                                                            | shipped | ai-chat-service 管理 API                                  | 通过草稿验证与发布               |
| `/calls`（调用与 Token）             | 模型调用记录、结果与 Token 用量                                                                                       | shipped | ai-chat-service 管理 API                                  | 仅元数据与 Token；无费用、请求/响应正文；session 记录可跳回对应 Chat |
| `/settings`（工具连接）              | 远端 MCP 管理与配置导入/导出/历史                                                                                     | shipped | ai-chat-service 管理 API                                  | deployment-locked 设置只读       |
| `/`（DebugPage → DOM Elements 右面板标签） | DOM Elements 面板（DomElementsTable + SelectedElementCard）                                                      | shipped | `proxy-adapter` :3000                                     | 元素详情与可执行操作          |
| `/`（DebugPage → 配置 右面板标签）    | 配置面板（ConfigPanel：health、MCP 工具、public AI config、AI test）                                              | shipped | `ai-chat-service` :3001                                   | 无 secret 运行状态            |
| History / Interactions 活动视图       | （规划）History 面板、Interactions 面板                                                                           | planned | `proxy-adapter` :3000（规划数据源）                       | 历史交互记录 / 按操作过滤     |

> LiveView 画布是 imperative canvas island（LiveViewCanvas.tsx），作为子组件嵌入到 Monitor 中，不是独立路由。

### 跨包数据源契约

| 路径                                                         | 后端              | 用途                                                  |
| ------------------------------------------------------------ | ----------------- | ----------------------------------------------------- |
| `/api/v1/chat/*`、`/api/v1/ai/*`、`/api/v1/{test-ai,config}` | `ai-chat-service` | Chat SSE/session/control、单次 AI、无 secret 运行状态 |
| `/api/v1/admin/*`（不含 `/e2e`）                            | `ai-chat-service` | 本机管理会话、配置草稿/发布/回滚、provider、用量与 MCP 管理 |
| `/api/v1/admin/e2e/attention`                               | `ai-e2e`          | 跨项目失败 Run/待决策关注项分页 |
| `/debug/api/*`（dev proxy → :3000）                          | `proxy-adapter`   | browser control、DOM elements                         |
| `/debug/api/stream`（SSE）                                  | `proxy-adapter`   | debug event stream                                    |
| MJPEG 流                                                     | `proxy-adapter`   | 实时视频流（30FPS）                                   |
| `/api/v1/livekit-token`                                      | `proxy-adapter`   | LiveKit 升级                                          |

---

## 4. 功能清单

| 功能                                                     | 入口                                                       | 状态    | 验收面                                                               | 关联模块           |
| -------------------------------------------------------- | ---------------------------------------------------------- | ------- | -------------------------------------------------------------------- | ------------------ |
| 活动视图与右面板监控（Monitor/Control/AI + DOM Elements/配置） | features/{runtime,playwright-control,chat,layout,config}  | shipped | 单元 + parity 测试                                                   | 全部 features      |
| 浏览器远端状态单源（开闭、URL、服务状态与 hydration）          | features/runtime、features/playwright-control            | shipped | `apply-playwright-status.test.ts`、`useBrowserStatus.test.ts`、`useDebugStream.test.ts`、`browser-runtime-state.test.tsx` | runtime、playwright-control |
| Optimistic user turn 与服务端 turn 去重                  | features/chat/hooks/useChatStream + chat.store             | shipped | `chat.store.test.ts`                                                  | chat               |
| Agent Stream snapshot/live 单源                          | features/chat                                              | shipped | `useChatStream.test.ts`                                               | chat、shared       |
| RAF 批处理与跨 session 隔离                              | features/chat/hooks/useChatStream                          | shipped | `useChatStream.test.ts`                                               | chat               |
| comfortable 公共活动渲染                                | features/chat/components/MessageList                       | shipped | renderer/store 单元测试                                               | chat、agent UI     |
| pause/blocked/resume/cancel 控制状态                     | app/pages/ChatPage + features/chat                         | shipped | store 与路由交互测试                                                  | chat               |
| MJPEG 双画布（视频流 + 标注截图）                        | features/liveview/components/LiveViewCanvas                | shipped | parity 测试 + `LiveKitView.test.tsx`                                 | liveview           |
| LiveKit 按需升级路径                                     | features/runtime/MonitorMainShell、features/liveview       | shipped | `runtime.store.defaults.test.ts` + `LiveKitView.test.tsx` + `useLiveKit.test.ts` + `page-load.spec.ts` | runtime、liveview |
| LiveKit 跨瞬时断连保帧                                   | features/liveview                                          | shipped | parity 测试                                                          | liveview           |
| 刷新 DOM 截图（兼容 base64 与 gzip JPEG）                | features/runtime（MonitorSidebarShell）                    | shipped | README "Debug UI Monitor Sidebar" 章节                               | runtime            |
| 截图解码失败可见错误（不仅"暂无截图"占位）               | features/runtime                                           | shipped | README                                                               | runtime            |
| DOM 快照 v2 element 归一化（`id` + `locator_bundle`）    | features/playwright-control/lib/dom-elements               | shipped | README + parity 测试                                                 | playwright-control |
| 元素选择器（hover 高亮 + click 详情）                    | features/playwright-control                                | shipped | parity 测试                                                          | playwright-control |
| 历史交互过滤（按操作类型/状态/策略/时间）               | features/runtime（规划）                                    | planned | —（History/Interactions 活动视图未实现）                              | runtime            |
| 集中式 testid                                            | shared/testing/testids                                     | shipped | `testids.test.ts`                                                    | shared/testing     |
| 配置面板（health、MCP tools、public AI config、AI test） | features/config                                            | shipped | parity 测试                                                          | config             |
| AI 网关管理工作台（overview/providers/routing/calls/settings） | features/admin                                         | shipped | 管理页面与服务端管理 API                                           | admin              |
| Chat 与调用记录按 sessionId 双向跳转及配置版本显示             | app/pages/ChatPage、features/admin/CallUsagePage       | shipped | sessionId query 参数                                               | chat/admin         |
| Chat 空闲时显式切换为当前发布的决策模型                        | app/pages/ChatPage                                    | shipped | session config revision 与状态门禁                                  | chat               |

---

## 5. 修改维护协议 [MUST-MAINTAIN]

> **强制约束**：以下任何变更必须同步本文件，禁止漂移：
>
> 1. 新增 / 删除 / 重命名 feature 或顶级目录（`src/features/<name>/`）
> 2. 新增 / 删除 / 修改 HashRouter 路由或页面
> 3. 新增 / 删除 Zustand store
> 4. 新增 / 删除 / 修改 shared UI 组件、shared API endpoint、testid
> 5. 修改 Vite base path 或 dev proxy 配置
> 6. 修改 Chat 渲染行为（必须遵守 optimistic user turn + Agent Stream 单源 + snapshot-first + 公共 renderer）
> 7. 修改 LiveView 升级路径（LiveKit ↔ LiveViewCanvas）或断连保帧契约
> 8. 修改 DOM 快照 v2 归一化字段（`id`、`locator_bundle`）
> 9. 修改截图渲染容错（base64 与 gzip JPEG 都必须支持）
> 10. 与 `proxy-adapter` / `ai-chat-service` 之间的契约变更
> 11. 修改管理页面、同源 API 路由、凭据/配置编辑流程或调用 Token 展示范围

### 浏览器状态维护契约

- `runtime.store` 是远端浏览器开闭与 URL 的唯一可写事实源；Monitor、BrowserBasic 与 PageInteraction 共同订阅。SSE snapshot/status、health fallback 与 REST status 确认都经 `applyPlaywrightStatus` 使用 `setPlaywrightState` 原子更新状态及 hydration。
- runtime 不再提供服务状态、开闭或 URL 的独立 setter；保留 hydration setter 供未返回浏览器状态的 health 探测使用。
- REST 初始化、打开、关闭、导航成功与重连通过 `refreshBrowserStatus` 确认状态；导航展示 status 返回的真实重定向后 URL，确认失败保留最后确认值并提示错误。health 保持 4 秒轮询、SSE 断流 5 秒宽限。
- `control.store` 仅保留 viewport、DOM/selection、picker、action busy/error/log；不保留开闭、URL 或对应 setter/selectors。显式 viewport 更新仍由 control 保存，未提供 viewport 时保留当前值、null 清空。control reset 不重置 runtime；URL 输入草稿留在组件，不被远端 URL 覆盖。

### 维护检查清单

| 变更场景              | 必须更新                                                                    |
| --------------------- | --------------------------------------------------------------------------- |
| 新增 feature          | 模块清单 + 页面/路由登记 + 功能清单 + `src/features/AGENTS.md`              |
| 新增页面/路由         | 页面/路由登记 + 跨包数据源契约 + 功能清单                                   |
| 新增 Zustand store    | 模块清单 + 功能清单                                                         |
| 修改 Chat 行为        | 包级目标与边界 + 功能清单 + `agent-activity-ui`/`ai-chat-service` PRODUCT-SPEC |
| 修改 LiveView         | 模块清单 + 功能清单 + README "Debug UI Monitor Sidebar"                     |
| 修改截图/DOM 快照容错 | 模块清单 + 功能清单 + README                                                |
| 跨包契约变更          | 本文件 + 所有消费方 PRODUCT-SPEC + `docs/PRODUCT-SPEC-INDEX.md`             |

---

## 6. 已知缺口与技术债

| 缺口                                               | 类型      | 状态    | 备注                                                   |
| -------------------------------------------------- | --------- | ------- | ------------------------------------------------------ |
| History / Interactions 活动视图未实现              | tech-debt | planned | UI 上不可达；恢复时需同步路由登记、功能清单与 shipped/debug-ui-panels.md |
| 1024px 及以下侧栏与右面板相互遮挡                  | bug | open | `max-width: 1024px` 下 sidebar 与 rightPanel 均为 fixed，left 均从 activitybar 起算，导致重叠；在基线 `83ffc3e` 已复现，布局另行处理 |

---

## 7. 关联文档

- `apps/debug-ui/AGENTS.md` — 开发约束与目录指引
- `apps/debug-ui/src/features/AGENTS.md` — feature 级约束
- `apps/debug-ui/src/features/{chat,config,runtime,liveview,playwright-control}/AGENTS.md` — feature 子约束
- `apps/debug-ui/src/shared/AGENTS.md` — 共享约束
- `apps/debug-ui/e2e/AGENTS.md` — E2E 规则
- `docs/PRODUCT-SPEC-INDEX.md` — 跨包契约与全局索引
- 根 `README.md` 的 "Debug Chat Rendering" 与 "Debug UI Monitor Sidebar" 章节 — Chat 渲染与监控面板契约
- 根 `AGENTS.md` — 仓库范围约束

## 运行时流媒体交互修复 [shipped]

- 实时画面 header 在窄中栏中必须保留 MJPEG/WebRTC 切换控件的可见与可点击区域，URL 文本只允许收缩和截断，不得溢出到右侧面板下方。
