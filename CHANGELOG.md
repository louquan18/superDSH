# 更新日志

## 0.5.1（2026-12-09）

- 修复 worker 已完成工作、管家仍需用户追问的问题。`butler_report_status` 支持按派发 ID 显式交付结果，用户验收等后续动作可以保留在 `next`。
- 完工结果独立持久化并投给原派发管家，绕过普通进度合并、唤醒间隔及次数配额。管家忙或离线时排队，同一派发的结果在重试和恢复时去重。
- 管家聊天显示完整结果，可以打开对应 worker 会话。历史进度卡继续按原协议展示。
- 417 项自动化测试通过。在 dsh `0.2.2-rc.1` 上用隔离 profile 和内存模型验证了冷启动、worker 实际调用到原管家回复的流程，以及历史 v1/v2 存储副本升级。Web HTTP 冒烟因验证环境禁止监听端口未能完成。

## 0.5.0（2026-12-03）

本版本覆盖 v0.4.5 之后的状态报告兼容提交 `e2c606e`（2026-11-17），以及多管家归属隔离、共享项目 per-butler 模式、模型档位、逐项审批和客户端交互等功能与修复。

### 新增

- 增加多管家归属隔离，按派发历史中最新的 `fromButlerSessionId` 推导 worker owner，完成或失败的派发继续提供归属。历史最新记录缺少 owner 时向前查找，用户入口续派继承历史 latest owner。未分配 worker 可经显式指定并首次成功派发建立归属，自动候选只列自己的 worker。实现见 `src/service.ts` 的 `workerOwner`、`dispatchCandidates`、`dispatchToWorker`。
- 管家对读取和操作执行管理范围校验，状态、收件箱、审计、进度、待答问题、规则统计和 thread 按 caller 过滤。读取 session、相关背景、发送、改派、收尾和处理关联卡点均检查 owner，越权返回 `worker_not_owned`。混合归属的历史 thread 及含其他 owner participant 的 thread 拒绝由管家查看或销账。管家工具及 slash 命令传入实际调用会话 id。实现见 `src/butler-tools.ts`、`src/host/command.ts`，以及 `src/service.ts` 的 `snapshot`、`ownsBlocker`、`ownsThread`。
- 共享项目支持 per-butler 模式，`Project.butlerModes` 为各管家保存模式覆盖，作用于自己的 worker、pending plan 和后续 dispatch。自己的工作区或历史 worker 项目可切模式，其他项目返回 `project_not_owned`。用户全局切换清除所有管家覆盖。更新按项目串行执行，取消计划落盘失败后可重试。实现见 `src/types.ts`、`src/service.ts` 的 `projectForButler`、`setMode`、`updateMode`、`planRequired`。
- 管家与 worker 可配置模型，`butler.model` 应用于默认管家、已存在管家和手动切入管家 preset 的会话，切出时在具备完整先前路由的条件下恢复。`workerModels.default/complex/vision` 供 `decision.modelTier` 选择，默认档位为 default，缺省档位回退到 default。空配置沿用宿主模型。实现见 `src/models.ts`、`src/types.ts`、`src/service.ts` 的 `applyButlerModel`、`selectWorkerModel`。
- worker 在派发前执行模型校验，路由须经宿主目录验证，vision 要求 `inputModalities` 包含 `image`，回退路由也接受相同检查。检查在新建 worker 前执行。dispatch 保存 `modelTier`、`modelRoute`，改派和重启补投沿用选定模型。执行中或有排队任务的 worker 需要换模时拒绝派发，当前模型匹配时可继续排队。实现见 `src/service.ts` 的 `checkWorkerModel`、`dispatchExecute`、`reassign`、`redeliverDispatch`。
- 审批逐项投卡并独立唤醒，每个请求独立生成 approval、blocker 和操作卡，先投卡再唤醒，审批按请求单独去重。管家忙时先收卡，空闲后再唤醒，失败可巡检重试，成功后记录审批唤醒签名。待审批 worker 超出常规扫描窗口时也继续检查。普通提醒最多保留 20 条，审批卡单独保留，离线恢复逐张重放有效卡片。实现见 `src/service.ts` 的 `queueButlerNotice`、`maybeRemind`、`shouldWakeForBlocker`、`flushButlerNotices`、`scan`。
- 托管子任务审批通过根事件总线接入，`origin=subagent` 的嵌套子任务沿 parentSession 关联到有活动派发的 root worker，`Approval.requestSessionId` 记录实际请求子任务，卡片回到该 worker 的 owner。手动会话和普通 fork 的请求交给宿主审批。其他宿主 answerer 已持有的审批生成「打开 worker 审批」定位卡，宿主决定后清理待办。实现见 `src/service.ts` 的 `routeApproval`、`holdApproval`，以及 `src/blockers.ts` 的 `detectBlockers`、`noticeActionsFor`。
- 管家标题旁的worker 选择器显示 `Worker · 运行数量/总数 运行中`，列表展示任务、会话状态与卡点，选择后跳转到 worker。快照从完整派发历史提取每个目标最新的未结束派发，超过最近 50 条历史的活动任务也可见，全部收尾后隐藏入口。当前派发没有 owner 时隐藏该目标，历史 worker owner 继续保留。实现见 `src/service.ts` 的 `snapshot.activeWorkers`、`src/client/index.ts` 的 `SessionWorkers`。
- 问题卡支持自定义回答，取最多五个原选项并追加「其他」，点击后清空回答框供自定义输入。question 加入默认 blockerWake 类型，唤醒 prompt 要求管家用 `ask_user_question` 发起选择，管家只读工具许可集合加入该工具。实现见 `src/blockers.ts` 的 `questionOptionLabels`、`src/client/index.ts` 的 `NoticeCard`、`src/butler/index.ts`、`src/types.ts`。

### 修复

- 通知严格返回 owner，进度、审批、卡点和重启汇总按 owner 投递，原 owner 离线时落盘等待其恢复，同项目和跨项目的其他在线管家均禁止接收。无归属手动 worker 的通知返回 `{delivered:false, queued:false, targets:0}`。重启按 owner 分组汇总，恢复只读取原管家键内的队列。旧 `*` 广播队列丢弃，owner 键下的旧纯文本可恢复，结构化通知及 `dispatchNotices` 必须符合归属。实现见 `src/service.ts` 的 `injectButlerNotice`、`noticeBelongsTo`、`restorePendingNotices`、`recover`。
- 审批支持过期与取消回收，重启遗留或丢失 waiter 的 pending 审批转为 `expired`，相关卡点关闭，旧点击返回 `approval_expired` 并提示重新发起操作。取消 signal 结清为 `cancelled`。首个决定正在结算时，并发点击返回「正在处理」，防止覆盖终态。HTTP `approval_decide` 显式要求 allow 或 deny。实现见 `src/types.ts` 的 `ApprovalStatus`、`src/service.ts` 的 `decideApproval`、`settleHeldApproval`、`finishApproval`、`handleAction`、`recover`。
- 一次沙箱授权限定本次执行，符合条件的显式操作与沙箱模式联合审批通过后，仅匹配的宿主原生提权请求可消费一次授权。关联检查包含工具、callId、参数、理由、signal、turn 和 dispatch，重放或生命周期改变均重新审批。工具内部提权逐条转人工，计划门禁及其他插件的拒绝继续生效。实现见 `src/service.ts` 的 `gate`、`sandboxConsents`、`answerApproval`。
- 审批卡通过串行评估去重，同 session 的日志事件、审批和巡检按序处理，避免生成重复卡点。离线重放跳过已处理、缺失卡点或已丢失应答句柄的旧审批，失败的原卡留队重试。宿主 `approval/asked` 状态在 turn 开始和结束时清理。实现见 `src/service.ts` 的 `evaluateSession`、`flushButlerNotices`，以及 `src/status.ts` 的 `applySessionEvent`。
- 普通进度显示在面板，结果显示在对话，结果包括任务完成、任务失败和无需审查的方案提交。旧 progress 缺少 `modelOnly` 时仍按结果类型过滤，离线恢复汇总保留 `dispatchNotices` 中的结果卡。输入框上方的待处理条入口移除，当前 client 保留 6 个挂载点。实现见 `src/client/index.ts` 的 `isDispatchResult`、`chatNotices`、`NoticeRow`，以及 `src/service.ts` 的 `flushButlerNotices`。
- 内部 wake 文本按标识过滤，内部唤醒采用 `superagent-butler:wake:` requestId，宿主写入 `source.rpcId`。对话 Definition 识别并隐藏内部唤醒消息，`readUserMessages` 与 `digestText` 跳过这类文本。普通用户消息和助手消息按原有渲染协议处理。实现见 `src/source.ts` 的 `promptWake`、`isButlerWake`，以及 `src/client/index.ts` 的提醒 Definition。
- 状态报告接受字符串列表，提交 `e2c606e` 让 `butler_report_status` 的 done、next、blockers、decisions 接受字符串或字符串数组，schema 仅要求 goal，并提供合法 JSON 示例。字符串按换行和中英文分号拆分、去掉列表前缀与空项，保留中文逗号和顿号，每字段最多 20 项且每项最多 500 字。落盘与快照继续为数组。实现见 `src/worker-tools.ts`、`src/tools.ts` 的 `STRING_OR_ARRAY`、`src/status.ts` 的 `parseReportStatus`。

### 升级说明

- 本版本默认启用 worker 归属隔离。既有 dispatch 的 `fromButlerSessionId` 用于推导 owner，整个历史均无 owner 的 worker 保持未分配，可通过显式指定并首次成功派发建立归属。普通用户会话、无 agent 的 slash 调用和认证 HTTP 用户动作使用全局范围。共享项目的全局模式切换清除 per-butler 覆盖。
- 历史 v1 存储继续由 `STORAGE_SPEC.version=2` 和 `compatibleVersions:[1]` 读取。新增模型字段、模式覆盖、审批字段及进度恢复字段采用可选字段或现有 meta 记录，已有缺省字段记录继续可读。实现见 `src/store.ts`、`src/types.ts`。
- 配置模型使用宿主已注册的 `provider/model`，vision 路由需声明支持 image 输入。图片应通过 worker 可访问的路径提供。修改 profile 的 `cordis.patch.yml` 后重启 dsh，使模型配置、工具 schema 和新客户端产物生效。
- 重启前仍 pending 的审批因原应答句柄丢失而过期，worker 需要重新发起操作。离线提醒继续保留给原 owner，恢复后按有效性逐卡处理。

### 验证

- 2026-12-03 的验证记录为 **405 个 tests 通过**，`npm run build`、`npm run check:client`、`npm run check:notice`、`npm run typecheck` 通过。
- Host 回归覆盖多管家隔离、历史 owner、初次派发、间接关联校验、共享项目并发切模式及落盘失败重试、模型选择与拒绝、逐项审批、唤醒重试、子任务审批、过期取消和离线逐卡恢复。用例见 `test/integration/service.test.ts`、`test/unit/butler-tools.test.ts`、`test/unit/command.test.ts`、`test/unit/notices.test.ts`。
- 状态报告字符串兼容覆盖 schema、解析、落盘和快照。用例见 `test/unit/tools.test.ts`、`test/unit/status.test.ts`、`test/integration/service.test.ts`。
- 客户端装载自检校验 6 个挂载点。假 React 渲染自检覆盖 worker 选择器、提醒按钮、进度与结果过滤、内部 wake 过滤、离线结果恢复和只读面板。脚本见 `scripts/check-client.mjs`、`scripts/check-notice-render.mjs`。
- `npm run verify` 实际依次包含 build、check:client、check:notice、test、smoke:cold-start 和 smoke:upgrade。当前环境没有 `dsh` 命令，真实启动与存储升级冒烟尚未完成，完整 verify 尚未验证。冒烟脚本遇到缺少 profile 或历史数据会输出 SKIP 并以 0 退出，需检查实际结果。定义见 `package.json`、`scripts/smoke-cold-start.mjs`、`scripts/smoke-storage-upgrade.mjs`。
- 新客户端的真实浏览器渲染、真实模型端到端派发与视觉素材读取仍待实测，当前结果来自构建、确定性测试和客户端自检。
