# ai-provider-system `ai-chat-service :3001`

多 AI provider 编排子系统：Agent loop 常规模型通过 DSH Pi adapter、GLM 通过 Nebula JWT adapter；canonical provider/model 配置驱动启动 preflight，`/api/v1/ai/generate` 为无 session/tool 的单次 DSH LLM stream。

- [shipped] Provider 注册与加载：`services/ai-chat-service/src/services/provider/`（registry / resolver / loader / preflight / errors / error-classifier / token-estimator / adapters/glm / types）；统一使用 AI SDK 7 的 `LanguageModelV4` 契约。
- [shipped] Provider 别名与 SDK 包名规范化（I/O 前完成）：
  - `normalizeNpmPackage()`：bare names（如 `openai`）→ `@ai-sdk/openai`；省略 → `@ai-sdk/openai-compatible`；invalid → `ProviderError(CONFIG_INVALID)`。
  - `parseProviderModel('provider/model/variant')`：保留首个 `/` 后所有 model 段。
  - Registry 通过 `KNOWN_FACTORIES` 反向映射按名发现 factory export；`deriveFactoryName` 作 best-effort fallback。
- [shipped] GLM 专用 JWT adapter：`createGLMAdapter`，通过 `ALIAS_ADAPTERS` 接入；其他 alias 走 generic `@ai-sdk/*` 包路径。
- [shipped] 错误分类体系：`CONFIG_INVALID`（配置时校验）→ `INSTALL_FAILED`（import 解析）→ `INIT_FAILED`（factory 调用）。
- [shipped] `ProviderError` 立即阻断（无重试）；非 provider 错误保留 3 次 `job_error` 路径。
- [shipped] API 边界：未知 provider → 400；不可用 provider → 503（含 error detail）。
- [shipped] 启动 preflight（异步）：逐个探测 provider 真实就绪状态；部分失败仅 warning，全部不可用才阻断。
- [shipped] 启动 preflight 状态探测路由只有 `POST /api/v1/test-ai`；返回 provider/model 与 gateway capability 状态，不暴露 key 预览。另有一条按需的 `POST /api/v1/chat/connectivity-test` 用于单 provider 连通性测试，不属于 preflight 状态探测。
- [shipped] Token 估算：`services/ai-chat-service/src/services/provider/token-estimator.ts`。
- [shipped] 双模型角色配置：`defaults.decision` 是分析/决策模型，负责理解需求与浏览器证据并规划动作；`defaults.vision` 是视觉模型，为无原生视觉能力的分析模型提供视觉/DOM 定位证据。provider/model 名仅是角色实现配置。
- [shipped] 主代理与子代理均可调用视觉模型；视觉模型只处理单次、完整且经 proxy binding 校验的不可变 snapshot，不持有连续任务状态、不调度脚本、不调用 MCP、不操作浏览器。
- [shipped] 内部视觉工具仅为 `vision.analyze_page` 与 `vision.resolve_target`：输入 `VisionSnapshotBindingV1`，输出页面/DOM 摘要或可序列化 locator candidates；所有环境均无旧视觉定位工具。
- [shipped] MCP transport 的 `HarnessRuntime.callTool` 直接复用上游公开 `McpResult` 类型，返回已由 DSH 验证的原始 envelope；浏览器 schema 只由 Chat 内共享结果入口校验，通用 transport 不强制浏览器结果。MCP transport、启动期一次性 ToolRegistry product projection 与 DSH ToolRuntime 位于 ai-chat-service；产品工具通过 `src/harness/gateway-tool-bridge.ts` 使用原始 JSON Schema，Chat/Agent Task 共用唯一 DSH Agent Loop，raw proxy operation 仅存在于模型不可见 child scope，运行期不热同步组合树。未使用的 `src/tools/adapters/{vercel-ai,json-schema-to-zod,index}.ts` 及其导出已退出；`ai` 仍用于 Vision/provider 连通性和错误分类，`zod` 保留为 AI SDK 必需 peer。
- [shipped] `services/ai-chat-service/src/harness/model-tool-name.ts#modelToolName` 是模型工具安全名的唯一纯函数，GatewayToolBridge 与 Agent Task executor 的本地命名副本已退出。保留 `nebula__` 前缀、连续非法字符→`__`、连续横杠→`_`；归一名超过 64 字符时使用前 51 字符、`_`、原始产品名 SHA-256 前 12 位。bridge 仍拒绝 `Product tool safe-name collision`，模型安全名不替代业务产品名。
- [shipped] ai-chat-service 已提供通用受限 Agent 任务核心，按任务约束精确工具白名单、预算和不透明关联信息，并以 decision model 返回调用方 Schema 校验后的结构化结果；与 Chat 共用 loop、分离 session/tool scope 与公开控制面。
- [shipped] `POST/GET /api/v1/agent-tasks*`、乐观 commands、安全 checkpoint、snapshot-first events/event-log 和 `GET /api/v1/capabilities` 已实现；browser binding 对模型、普通日志、持久请求和 HTTP 响应不可见。完整契约见 `services/ai-e2e/docs/service-api-event-contract.md`。
- [shipped] Agent task 是一次有界执行，不是 ai-e2e 的持久主代理；authoring 阶段、candidate、coverage、decision、actor/认证状态和激活留在 ai-e2e。browser binding 区分 `observe/control`（ai-e2e 协调器已按主代理 observe / 执行型页面子代理 control 派发），ai-chat-service 不切换 BrowserContext/storage state，也不授权子代理自行登录。
- [shipped] E2E Agent task 接收 ai-e2e 冻结的 policy evaluation、风险投影 hash、当前语义步骤/effectId/数量边界和可选 grant 引用；工具 wrapper 每次调用求权限交集。ai-chat-service 不决定 environment、不签发审批，模型/Skill/页面内容不能扩大授权。
- [shipped] Skills runtime 归属 ai-chat-service；v1 从 `AI_SKILLS_DIRS` 加载本地只读、按 id/version/hash 固定的声明式指令包，每个 Agent task 最多精确 pin 一个当前 Skill，并对工具和预算继续缩权；不执行附带代码、不联网安装、不扩大 task 权限。
- [shipped] `/api/v1/capabilities` 已声明 Agent task/Skill/browser operation 协议、任务命令/事件、Skill runtime、Vision v2、逐 effect policy/grant 交集及限制；`GET /api/v1/skills` 提供不含指令和路径的安全 catalog。操作动画仍待后续。
- [shipped] AI 网关管理以 `data/ai-chat-service/gateway-config.sqlite` 的 active revision 为运行配置权威源；新数据目录首次启动从既有 JSON 导入，失败报告 repair_required，不静默切回 JSON。`AI_CHAT_DATA_DIR` 可指定数据目录。revision 支持草稿、校验、发布、历史、回滚、脱敏导入/导出；运行中的 Chat/Agent 按已 pin 的配置版本执行，后续发布不改写既有工作版本。
- [shipped] 凭据由服务本机 Windows 当前用户 DPAPI vault 保存，配置仅持有引用；provider 与 API origin 绑定，管理 API 与日志不返回明文凭据。
- [shipped] 管理 API 位于 `/api/v1/admin/*`，本机管理会话以 loopback/same-origin 来源校验并保护写请求；管理 UI 通过同源入口访问，不将本地管理能力暴露为远程管理 API。
- [shipped] 远端 MCP 管理由显式发现、工具目录审批和目录变更隔离组成；管理界面不改变部署锁定的 required gateway、可信同进程插件及其精确版本边界。
- [shipped] provider 调用用量按逻辑请求与上游尝试分别记录 Token/结果/耗时等元数据；不存费用、prompt/response 正文、图片或凭据。Token 缺失时保持未知，不估成账单。
- [shipped] Chat 页面与调用记录按 `sessionId` 双向跳转；Chat 显示会话固定的配置 revision，只在空闲/完成/取消状态允许显式切换到当前发布的决策模型。
- [shipped] 远端 MCP 的 approve 以用户确认的 discovery SHA-256 做 CAS；目录在发现后发生变化时，旧摘要不能批准新工具集合。
- [shipped] 配置草稿写入与 publish 以客户端展示的 `expectedUpdatedAt` 及 `expectedActiveRevisionId` 做 CAS；publish 必须同时传 `draftId` 与两项 expected 值，多标签的过期写/发布返回 409。rollback 重新校验目标 revision 的凭据并产生新的 revision ID；已有旧 base 草稿仍可按 ID 读取，但当前草稿按新的 active base 查找。
- [shipped] 已运行的远端 MCP connector 被 disable 时状态为 `disabled_pending_restart`，当前进程保留已装载 connector；重启后才会卸载并显示 disabled。
- [shipped] Provider 真实探测在实际发起上游请求前不创建 usage attempt；本地配置/凭据/能力校验未通过时返回 `attempted: false`，不计入尝试次数。
- [shipped] 备份只含经校验的管理 SQLite 数据与 Harness 文件，不包含 Windows DPAPI vault 凭据文件或加密部署快照。若还原后的配置库引用了缺失/不可解密快照，服务只启动本机管理恢复面；`POST /api/v1/admin/config/recover-deployment` 校验本机写 token，从进程启动时指定的配置源重建快照，不接受请求文件路径，完成后需重启。
- [shipped] 验收面：`loader.test.ts`、`adapters/glm.test.ts`、`errors.test.ts`、集成测试。
