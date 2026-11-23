# vision-analysis `ai-chat-service :3001`

ai-chat-service 内部 Vision v2 能力。生产工具只注册 `vision.analyze_page` 与 `vision.resolve_target`，不通过 MCP Server 暴露，也不接受调用方 raw screenshot/base64。

- [shipped] `VisionSnapshotBindingV1` 位于 `libs/shared/types/vision-snapshot.ts`；固定 proxy session/Tab/operation/request hash/lease sequence/snapshot/status 与 DOM artifact id/SHA-256/MIME/size，不携带 lease token 或 artifact bytes。
- [shipped] `VisionSnapshotLoader` 经 `src/tools/browser-operation-result.ts#readBrowserOperationResult` 只读取 MCP structuredContent，并一次校验 shared BrowserOperationRecordSchema 后核对 proxy operation ledger 的 session/Tab/lease/request hash/status/artifact metadata（所绑定 DOM artifact 的 sizeBytes 与 snapshotId 也必须一致；非 DOM artifact 的可选 snapshotId 不被收紧），再下载 immutable artifact，复核 HTTP MIME/size/SHA/ETag 并内容寻址保存到 DSH attachment store；任何漂移都 fail closed。
- [shipped] `vision.analyze_page` 输出页面、区域、dialog、form、table 和异常状态摘要；`vision.resolve_target` 输出有序 locator candidates、置信度与证据。真实 `Page` / `Locator` / `ElementHandle` 不跨服务，当前 DOM 重解析仍归 proxy-adapter。
- [shipped] 主代理与子代理均可调用；每次调用只完成一个具有完整输入的分析任务，不保存流程状态、不连续执行、不调度脚本、不操作浏览器。
- [shipped] 所有环境都不注册 `vision.find_element`，也不接受 raw screenshot/base64 适配输入。
- [shipped] Vision role 来自 `defaults.vision` Harness model route；provider/secret 缺失时 fail closed 且工具不发布。
- [shipped] Vision 每次从可信运行上下文读取 pinned config revision，并由 `VisionAnalyzer` resolver 解析该 revision 的模型身份与 `VisionConfig`；工具输入不能选择 revision。每次模型请求通过 usage instrumentation 按实际 provider/model 记录。
- [shipped] 模型故障切换资格由 `admin/model-failover.ts#isEligibleModelFailover` 统一判断，仅临时限流、服务端、网络和超时错误允许候选切换；Vision 工具调用本身已跨越工具边界，不在 Vision 分析内部重试或换版。
- [shipped] 验收面：`vision-analyzer.test.ts`、`vision-tool-provider.test.ts`、`snapshot-loader.test.ts`、`browser-tool-wrapper.test.ts` 及真实进程 `agent-browser-loop.e2e.test.ts`；真实链由 proxy/Chromium 生成 DOM artifact，经 operation ledger 与 HTTP bytes 校验后调用本地受控视觉 provider，覆盖成功分析/定位、篡改 hash、Tab 漂移、歧义与低置信度 fail closed；Vision 输入 Schema 另由 DSH `assertObjectJsonSchema` 门禁防止工具被 quarantine。
