# SuperAgent 管家（@local/dsh-superagent-butler）

当前版本 **0.5.1**（2026-12-09）

改动记录见 [CHANGELOG.md](CHANGELOG.md)。

本机 dsh session 的**只读管家**，跟进自己派出的 worker 的进度和卡点、审查计划、派活、代批低风险操作，所有高风险动作都转回给你。

设计规格见 [`docs/dsh-superagent-butler-design.md`](docs/dsh-superagent-butler-design.md)（下称"设计"）。本文件只写**怎么用、怎么验证、哪些还没验证**。

配套文档：[问题与优化清单](docs/dsh-superagent-butler-issues.md) · [Backlog](docs/dsh-superagent-butler-backlog.md) · [二期方案](docs/dsh-superagent-butler-phase2-plan.md) · [对话内提醒改造方案](docs/dsh-superagent-butler-chat-actions-plan.md) · [三项改动开发计划](docs/dsh-superagent-butler-optimization-plan.md)

## 一期做了什么

| 能力 | 实现位置 | 设计 |
|---|---|---|
| 只读管家 session（read/read_image/glob/grep，支持 ask_user_question 向用户提问） | `src/butler/index.ts` + `cordis.patch.yml` 的 `preset-superagent-butler` | §3、§12.3 |
| 11 个管家工具，查状态、看收件箱、读 session、派活、发消息、改派、收尾派发、管理 thread、处理卡点、切模式、查审计 | `src/butler-tools.ts` | §12.2 |
| 两个 worker 工具：上报状态、交计划 | `src/worker-tools.ts` | §12.4 |
| 硬门禁 + 计划审查 + 审批代批 | `src/service.ts`（`gate` / `answerApproval`）、`src/risk.ts`、`src/plans.ts` | §7 |
| 卡点检测（审批/提问/待审计划/重复失败/打转/中断/待决策） | `src/blockers.ts`、`src/status.ts` | §6.1 |
| 卡点提醒与进度提醒（`【SuperAgent 提醒】`/`【SuperAgent 进度】`，按 owner 投递，审批逐项投卡并唤醒，普通进度进入面板时间线，结果显示在对话） | `src/service.ts`（`maybeRemind` / `queueProgress`）、`src/blockers.ts`（`buildBlockerNotice`） | §6.3、§6.4 |
| 会话路由候选与 Host 校验 | `src/router.ts` | §5 |
| 持久化（meta/projects/sessions/dispatches/plans/blockers/approvals/audit/threads 九张表） | `src/store.ts` | §9 |
| 重启恢复（保留卡点/计划，补投未投递 dispatch） | `src/service.ts`（`recover`） | §6.3 |
| 三条认证 HTTP 路由（快照 / SSE / 动作） | `src/host/routes.ts` | §8.4 |
| `/superagent` 命令（status/inbox/mode/dispatch/butler/refresh/help） | `src/host/command.ts` | §8.5 |
| 对话内可交互提醒（抢注带 `superagent-notice` source 的消息行 + 按钮直接打 `/api/superagent/action`） | `src/client/index.ts`（`superagent-notice` Definition、`NoticeRow`） | §8.6 |
| Web 面板（**只读**：概览 / 日志 / 明细，没有任何改变状态的动作） | `src/client/index.ts` | §8 |
| 原生 session 行的卡点徽标与软状态 | `src/client/index.ts`（`sidebar.session.row.*`） | §8.3 |
| 管家标题旁的 worker 选择器（运行数量、任务、状态、卡点和会话跳转） | `src/service.ts`（`snapshot.activeWorkers`）、`src/client/index.ts`（`SessionWorkers`） | |
| 管家模型与 worker 的 default/complex/vision 档位 | `src/models.ts`、`src/service.ts` | |

门禁矩阵（`src/service.ts` 的 `gate`）：

| 项目模式 | 有进行中的管家 dispatch | 风险 | 结果 |
|---|---|---|---|
| `plan_review` | 是 | 计划外 / 高危 / 未知 | 原生审批 → 你 |
| `plan_review` | 是 | 计划内 | 自动放行 |
| `plan_review` | 是 | 写操作但**还没批计划** | 直接 deny（`先交计划`） |
| `gate_confirm` | 是 | 低风险白名单 | 自动代批并写审计 |
| `gate_confirm` | 是 | 其他 | 原生审批 → 你 |
| 任意 | 否（手动 session） | 任意 | 插件不介入，审批走 dsh 原生流程 |

申请 `sandbox_permissions` 升级的调用一律按高危处理，不会被代批。

**bash 管家审查**（`src/bash-review.ts`，配置 `bashReview.enabled`，默认开）：管家派发的任务里，规则判不了的 bash 先交给 worker 当前的模型审一次，**只有真正危险的才转你**。
- 计划审查、计划还没批准：只读命令放行，其余拒绝并要求先交计划（不打扰你）。
- 其余情况（卡点确认，或计划已批准后的计划外命令）：普通开发操作都放行，包括管道、heredoc、脚本改项目内文件、读项目外的普通文件、清理 `/tmp` 和构建产物。只有能说出具体危险的才转你：删除不是 worker 创建的源码/数据、推远程/发布/上传、下载并执行、读写凭证、提权、混淆执行等。
- `rm`、`curl`、`deploy` 这类关键词只作为提示交给模型核对，不再直接转你（`grep deploy` 不会被拦）。sandbox 升级不送审，始终转你。
- 转给你的审批写明原因：模型判定危险时是「危险原因：<具体操作、对象、后果>」；审查没跑成（超时、没有模型路由、两次输出都不合协议）时写「管家没能完成审查（原因），请你判断」。审批卡点的标题带上命令本身。
- 审计动作：`bash_review_allow` / `bash_review_deny` / `bash_review_failed`。代价：每条送审命令多一次模型请求，同一命令的结论在进程内缓存，失败不缓存。

计划待审或计划审查下还没批准计划时，worker 上报「done 非空、next 为空」不会把 dispatch 判为完成。

## 安装到 profile

```bash
# 装进现有的 web profile（写 ~/.dsh，需要该目录的写权限）
# 注意 -w：profile 目录自带 pnpm-workspace.yaml，不加会被 pnpm 当成 workspace root 拒绝
# 在仓库根目录执行：$PWD 就是本插件的绝对路径
dsh plugin --profile web add -w "link:$PWD"

# 重启 dsh web 后生效（插件在启动时组装，热装不会进已在跑的进程）
dsh web
```

安装会同时做两件事：把包加进 `~/.dsh/profiles/web/package.json` 的 `dependencies`，并把 `@local/dsh-superagent-butler` 追加进 `dsh.profile.bundles`（bundle patch 由插件自己的 `cordis.patch.yml` 提供）。

bundle patch 会插入两项：`superagent-butler`（Host 服务 + 面板）和 `preset-superagent-butler`（只读管家 preset，含 `tool-fs` 只读配置与 `tool-fs-search`）。

插件清单声明的宿主范围为 `^0.2.1-rc.2`，包含 `0.2.1` 起的 `0.2.x` 正式版。按标准 semver，其他补丁版本的 RC 需要单独匹配。本机已有 dsh `0.2.2-rc.1` 的运行记录，其他宿主版本仍需分别验证。

卸载：`dsh plugin --profile web remove -w @local/dsh-superagent-butler`（并把 bundles 里那一条删掉）。

## 用起来

在项目目录打开管家后，默认新建的 worker 会使用管家当前的工作目录。普通派发只自动复用同目录的 worker。你也可以指定另一个目录，或用 `@` 点名已有 worker。DSH 会在首轮加载适用的 `AGENTS.md`，列出项目 skill 的名称和描述，worker 需要时再读取 skill 正文。其他项目文档可在 `AGENTS.md` 中写明相对路径和阅读时机。

1. 侧栏出现「管家」图标 → 点开面板 → 「创建管家会话」；之后所有事都在和它的对话里说，例如「让 worker 把 util 的 isInside bug 修了」——管家自己挑 session 或新开一个。
2. 管家派活后，worker 的写操作会被门禁拦住，先要求交计划；对话里会出现一张带 [批准] / [提修改意见] / [驳回] 的提醒卡片，点一下就行。
3. 需要用户拍板的卡点会以**带按钮的消息**出现在管家对话里。每项审批独立给 [允许一次] [拒绝] [忽略]，问题卡显示最多五个原选项并追加 [其他]，点击 [其他] 后可填写自定义回答。卡住给 [重试] [忽略]，有在跑的派发还会多 [标记完成] [放弃任务]。点完就地变「✓ 已处理」，不跳页、不用回面板。由宿主持有的审批提供 [打开 worker 审批]。
4. 普通进度留在面板时间线，任务完成、任务失败和无需审查的方案提交显示结果卡。管家空闲时，审批和问题会主动唤醒管家，问题由管家在对话里发起用户选择。
5. 面板（侧栏「管家」）现在是**只读**的。概览优先显示需要处理的事项、任务态势、最近完成、交付健康和最近活动。日志保留审计表，明细保留卡点、计划、派发、项目模式等低频排查信息。审批、回答和销账仍在管家对话里完成。
6. 可以开多个管家（新建 session 时选「SuperAgent 管家」preset；先建普通会话、发第一条消息前再切到管家 preset 也可以，插件会卸掉 worker 注入）。每个管家只管理、读取和接收自己派出的 worker。进度、卡点和重启汇总按归属投递，离线时留在原管家的落盘队列，下次打开时恢复。
7. 管家对话标题旁的 **Worker · 1/2 运行中** 表示本会话还有两个 worker 在处理派发，其中一个正在运行。点开可看每个 worker 的任务、运行状态和卡点，选择一项就打开对应会话。全部收尾后入口自动隐藏。

## 开发与验证

```bash
cd dsh-superagent-butler
npm run build          # Host + Client 编译到 lib/
npm run typecheck      # Host 类型检查
npm test               # 单测与 Host 集成测试（node:test，无外部依赖）
npm run check:client   # 校验 client 产物的装载协议、6 个挂载点、提醒 Definition 的匹配规则
npm run check:notice   # 假 React 渲染提醒卡片、worker 选择器、结果和只读面板，检查过滤与按钮链路
npm run smoke:cold-start # 真实 dsh 启动及来宾来源健康检查
npm run smoke:upgrade    # 历史存储副本升级后逐表核对
npm run verify         # build + check:client + check:notice + test + smoke:cold-start + smoke:upgrade
```

2026-12-09 在 dsh `0.2.2-rc.1` 的隔离 profile 中通过了冷启动、交付结果和历史存储升级验证。使用内存模型驱动真实 worker 工具和宿主队列，原管家忙时重复交付，主会话收到一条结果并回复一次，另一管家收到零条。历史 v1/v2 存储使用临时副本。验证通过宿主服务接口完成，浏览器和 Web HTTP 路径需另测。

浏览器级验证（用真实 Chrome 打开面板，检查挂载、tab、控制台异常）：

```bash
# 1. 起一个隔离 profile（不碰你自己的 ~/.dsh）
mkdir -p .verify/home/profiles
cp -R ~/.dsh/profiles/web .verify/home/profiles/web
# 把 .verify/home/profiles/web/package.json 里的依赖改成
#   "@local/dsh-superagent-butler": "link:<绝对路径>/dsh-superagent-butler"
# 并把 bundles 加上 "@local/dsh-superagent-butler"，然后软链 node_modules
DSH_HOME=$PWD/.verify/home dsh --profile web --port 3081 --no-open

# 2. 另开一个带 CDP 的 Chrome，然后跑脚本
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
  --remote-debugging-port=9222 --user-data-dir=/tmp/sab-chrome about:blank &
node scripts/verify-web.mjs http://127.0.0.1:3081 "<启动日志里的 token>"
```

`scripts/verify-web.mjs` 会检查：侧栏有「管家」按钮、主面板挂载、三个 tab、审计表格有行、没有未捕获异常。

`scripts/verify-panel-readonly.mjs` 用一份假快照（有卡点、在审计划、进行中派发、项目）打开面板，检查 tab 只有「概览/日志/明细」、三个 tab 都能切、面板里**没有任何**改变状态的按钮，并且只浏览面板不会发出任何 `/api/superagent/action` 请求（同一个 Chrome CDP 会话，先起 `--remote-debugging-port=9222`）。

## 已验证 / 未验证

**已验证（自动化）**

- 手动收尾派发（标记完成 / 放弃）：门禁立即解除、待审计划被关闭、失败时通知 worker、对已结束派发重复标记被拒、两种标记都写审计 —— `test/integration/service.test.ts`。
- 提醒的结构化协议，注入消息的 `source.kind === 'superagent-notice'`、`form === 'notice'`、`notice.actions` 按卡点类型给对按钮，模型可见文本前缀仍是 `【SuperAgent 提醒】` —— `test/integration/service.test.ts`、`test/unit/notices.test.ts`。
- 已处理卡点出现在 `snapshot.resolvedBlockers`，提醒卡片据此回显「已处理」 —— 同上。
- 客户端装载的 6 个挂载点为侧栏面板入口、主面板、侧栏 session 标记、侧栏 session hover 摘要、对话提醒消息行、管家标题旁的 worker 选择器。检查 Definition 匹配、节点形状和只读面板 —— `scripts/check-client.mjs`。
- 客户端渲染覆盖 worker 选择器的 owner 筛选、运行数量、跳转和收尾隐藏，以及普通进度、内部 wake、离线汇总的过滤和结果卡恢复 —— `scripts/check-notice-render.mjs`。

- 门禁六种组合、计划批准前后、计划外转审批后再放行、卡点确认下代批与拒绝、dispatch 完成后解除门禁 —— `test/integration/service.test.ts`。
- 里程碑提醒去重、完成时关闭 dispatch、手动 session 不推送 —— 同上。
- 路由候选过滤与 Host 校验、状态推导、卡点阈值、风险分级、计划 scope 匹配、存储 schema —— `test/unit/*.test.ts`。
- HTTP 路由：`GET /api/superagent/state`、SSE 首帧、`POST /api/superagent/action` 的各 action 及其错误分支。
- 重启后管家 session 复用同一条记录（`ensure_butler` 返回同一个 sessionId），审计里有 `recovery/startup`。
- 多管家状态、收件箱、审计、候选、直接修改及关联卡点隔离，历史 owner 兼容，原 owner 离线恢复，共享项目 per-butler 模式和全局模式覆盖清除均有集成回归用例 —— `test/integration/service.test.ts`。
- 模型档位与回退、vision 输入校验、忙 worker 换模拒绝、改派沿用模型、管家 preset 模型生命周期，以及逐项审批卡、唤醒重试、子任务审批、过期与取消、并发点击和离线逐卡恢复 —— `test/integration/service.test.ts`、`test/unit/butler-tools.test.ts`。
- 管家 slash 命令携带实际 caller id，普通用户会话及无 agent 调用使用全局范围，归属拒绝正确返回 —— `test/unit/command.test.ts`。
- 状态上报的字符串和数组入参兼容，落盘和快照归一为数组 —— `test/unit/status.test.ts`、`test/unit/tools.test.ts`、`test/integration/service.test.ts`。

**未验证（诚实清单）**

- **没有在真实浏览器里跑过新的提醒卡片**：`agent.inject` 的结构化消息需要重启 `dsh web` 才会由新的 Host 产出，而重启会关掉当前会话，所以只做到「构建 + 单测 + 集成 + 客户端装载自检」。`scripts/verify-panel-readonly.mjs` 需要带 `--remote-debugging-port=9222` 的 Chrome，这次也没跑。
- **没有跑过真实模型的端到端流程**：隔离 profile 里没有 API 凭证，管家/worker 的 LLM 回合会以 `error` 结束（插件本身不崩）。所以"管家自己挑 session 派活"、"worker 交计划、批准后继续"这两条链路的**模型行为**没有实测，只有 Host 侧的确定性测试。
- `tools/pre-execute` 是否覆盖 PTC `run_code` 子调用（设计 §12.7-1）没做 spike；当前把 `run_code` 归为高危工具直接拦。
- `sessionController.prompt` 的 `requestId` 幂等跨重启（§12.7-3）、`userQuestions.answer` 对 continued question 的行为（§12.7-6）没实测。
- 多标签页同时打开时的 SSE 广播一致性（§12.7-9）没测。
- 视觉细节（窄屏、深色、卡片在回答流里的间距）只做了代码层面的约束，没有真机截图。

## 自检

`POST /api/superagent/action {"action":"diagnostics"}` 返回运行期实况，包括管家 sessionId、当前每个 root agent 的 preset/状态、**本插件是否真的给它装了门禁和 worker 工具**（`installed: true` 表示五个注册点全部成功）、以及 projects、sessions、dispatches、plans、blockers、approvals、audit、threads 的记录数。排查"为什么没拦"时先看这里。

诊断、`snapshot()` 和**每一条审计**都带 `version`：`codeVersion`（`git describe --tags --always --dirty`；脱离 git 安装时降级为 `pkg@x.y.z+unknown`）与 `configHash`（有效配置的 sha256 前 12 位）。目的很具体：事后能回答「这条决策是哪版代码、哪版配置下做的」。面板右上角显示当前 `codeVersion`，悬停看完整信息。

## 多来源（二期 P1：Claude Code 只读）

`SourceKind = dsh | claude | codex | remote`，`source` 字段贯穿 session/dispatch/blocker/audit 与面板；缺字段一律按 `dsh` 解释，**不迁移**旧数据。

Claude Code 来源是**只读旁路**，默认关闭：

```yaml
- id: superagent-butler
  name: "@local/dsh-superagent-butler"
  config:
    sources:
      claude:
        enabled: true          # 默认 false，显式开启才扫描
        home: ~/.claude        # 可指向 fixture
        scanDays: 14           # 只扫最近有更新的会话
        maxSessions: 500
        tailBytes: 65536       # 只读文件尾部，不读全文
        includeSubagents: true
        watch: true            # fs.watch 触发缓存失效；另有 15s 定时扫描兜底
```

能力边界：`list/readEvents/readDigest/subscribe/hardStatus = true`，`send/create/resume/queue/cancel/approvals/questions/plans/softStatusTool/reassign = false`。只读来源**不进派发候选**、显式指定会返回 `target_read_only`；`prompt()`/`create()` 直接抛错，不会静默失败。

它只读三类文件：`~/.claude/projects/**`、`~/.claude/sessions/*.json`（活进程表）、`~/.claude/history.jsonl`（取 goal）；**不读** `sessions/<pid>.key`，**不写** `~/.claude`。

真实机器自检：`npm run probe:claude`（本机 189 个 session：首扫 ~90ms，缓存后 ~33ms）。

## 面板多来源可见性（二期 P3）

- **来源徽标**：`dsh`（品牌色）/ `Claude`（橙）/ `Codex`（绿），彩色圆点 + 名字，颜色由主题 token 决定、三者互不相同；会话表、卡点卡片、计划卡片、派发卡片、提醒卡片（`superagent-notice`）上都带。
- **来源筛选**：概览页会话区顶部有 `全部 / dsh / Claude / Codex` 药丸筛选，带计数，点一下只看该来源。
- **只读降级**：外部来源的会话不能在这里打开（`打开` 按钮渲成 disabled + 「该来源不支持：只能看状态与摘要」）；卡点/计划/派发的「在对话里处理」按 `capabilities` 置灰——`approvals`/`questions`/`plans`/`send` 为 false 就不渲染可点按钮（R6：渲了就必须能用）。
- **已知限制**：出现 Codex 会话时，会话区底部固定显示「Codex 不区分主会话与子会话，这里列出的都按 root 处理」。

验证脚本：`SAB_BASE=<url> SAB_TOKEN=<token> node scripts/verify-sources-ui.mjs`（用假快照同时渲染三种来源，断言徽标/筛选/置灰/限制文案）与 `SAB_BASE=<url> SAB_TOKEN=<token> node scripts/verify-panel-readonly.mjs`（断言面板无任何会改状态的按钮、浏览不发 action 请求）。

## 进度通知（B-1）

进度事件（里程碑 / 阶段结束 / 卡点消失 / 停滞）现在**落盘并进快照**，面板概览页的「进度」时间线靠现有 2 秒轮询实时刷新——不需要你先发消息。

- 快照通过 `progressNotices: ButlerNotice[]` 提供进度时间线，dsh 来源可跳转到 worker 会话。
- 生命周期：`status: open → expired`，`progress.ttlMs` 默认 24 小时，`progress.queueLimit` 默认 50 条。
- 普通进度注入带 `modelOnly: true`，对话过滤阶段进度并保留任务完成、任务失败和无需审查的方案提交结果卡。旧进度消息缺少 `modelOnly` 时也按内容过滤。离线恢复汇总通过 `dispatchNotices` 保留结果卡，汇总正文用于恢复模型上下文。
- 内部唤醒消息使用 `superagent-butler:wake:` requestId，宿主写入 `source.rpcId`。客户端按该标识过滤内部 wake，路由用的用户消息读取和 `digestText` 摘要也跳过它 —— `src/source.ts`、`src/client/index.ts`。
- 下列配置控制普通进度唤醒。worker 交付结果使用独立消息。

```yaml
progress:
  wake:
    enabled: true        # false 关闭普通进度唤醒
    kinds: ['stage_end', 'watchdog']   # 纯里程碑不唤醒
    maxPerDispatch: 2    # 同一条派发最多唤醒几次
    minGapMs: 120000     # 两次唤醒最小间隔；管家 running 时不唤醒
```

真机验收脚本：`SAB_BASE=<url> SAB_TOKEN=<token> node scripts/verify-progress-live.mjs`（断言无消息时 2 秒内出现、刷新后仍在、未污染 `blockerNotices`）。

## 来源健康与启动隔离（P0 修复）

来宾来源（claude/codex）坏掉**不会**再拖垮插件：

- 注册（构造 + `start()`）整体 try/catch，失败只标记该来源不可用；
- `list()` 的失败按来源隔离（`SourceRegistry.list({onError})`），其它来源照常；
- 会话落库前校验 `sessionId` 必须是 storage 的合法 per-record key（`^[A-Za-z0-9_-]+$`），非法就跳过持久化而不是抛；
- 万一是服务本身创建失败，`apply()` 会加载**降级服务**并照常 `provide('superagent')`——管家仍然能说话、工具会返回原始错误，而不是"整个管家失联"。

快照 `snapshot.sources` 会给出每个来源的 `{kind, enabled, available, error?, at}`，面板/工具都能看到原因。

冷启动回归（已进 `npm run verify`）：

```bash
npm run smoke:cold-start   # 真实 dsh web + claude/codex 双开（fixture 含子会话）
```

## 按「活」聚合与销账（P2）

调度单位本来是「一条派发消息」，但**活和消息不是一回事**：同一件活可能派发多次、换过会话，卡点、计划、进度都该挂在活上。现在引入 `Thread`（一件持续进行的活）：

- **建活**：派发时自动建一条活并挂上 `threadId`；如果这次派发取代了上一条没结束的派发（同一 session 追加指令），**沿用同一条活**——它是同一件事的延续，不是新任务。
- **状态机**：`active`（有未结束派发）→ `waiting_human`（派发都结束了，等你确认）→ `done` / `abandoned`。
- **不做自动销账**：worker 自报「完成」只把活推进到 `waiting_human`，绝不自动 `done`。因为销账会取消待审计划并解除 plan gate，一错就是放开 worker 的写权限。人（面板/对话）或管家显式确认才关。
- **销账即归档**：活关闭时，它名下还开着的卡点统一转 `auto_resolved`。今天收件箱里那 8 条 open 里 7 条是 11-09 的僵尸，这条规则就是治它们的。
- **管家工具**：`butler_thread`（`action=list` 看还开着的活、`action=close` 销账；只能按用户明确指令关）。
- **面板**：「明细」页有「进行中的活」表（活的标题、状态、派发数、未结束数、卡点数、最近活动）。
- **双写期**：`dispatch.status` 的语义**完全不变**，门禁和 watchdog 继续看 dispatch，thread 只做聚合。关掉 `thread.enabled` 就回到 P1 之前的行为。

```yaml
thread:
  enabled: true
  idleAbandonMs: 604800000   # 7 天无活动、无未结束派发、无待审计划 → 自动标 abandoned（绝不自动 done）
```

### 存储升级到 v2（升级前务必看这条）

`threads` 是第 9 张表，`STORAGE_SPEC.version` 从 1 升到 2。**`compatibleVersions: [1]` 是必须的**：per-record 布局下每条记录自带版本戳，不在接受集合内的记录会被**读作不存在**（不是迁移，是静默消失），漏写这一行用户会以为数据全丢了。

防回归：`npm run smoke:upgrade` 把**真实存储目录的副本**放进隔离 home，用当前代码冷启动后逐表核对 counts。反向验证过——把 `compatibleVersions` 删掉，这个冒烟会红（`sessions 84 → 0`）。

### MCP 工具分级与计划卡片（A 组第二轮）

- **MCP 工具按方法分级**（不再整批判「未知」）：只读方法（`take_snapshot` / `list_pages` / `take_screenshot` / `list_console_messages` / `list_network_requests` …）自动放行；会改状态的方法（`click` / `fill` / `navigate_page` / `evaluate_script` …）需审批；**表里没有的方法仍回落到「要人确认」**。`evaluate_script` 能执行任意 JS，**不算只读**。
- **同类批一次**：同会话、同 `server.method` 批准过一次后不再逐次问（依据已落盘的审批记录，重启仍有效），放行时写审计 `mcp_batch_allow`。

```yaml
mcp:
  batchApprove: true    # false = 每次都要批
```

- **计划进对话**：待审计划的卡片上直接有「批准 / 提修改意见 / 驳回 / 查看完整方案」，正文带「几条计划、几条路径」和方案摘要；点「查看完整方案」才按需拉全文（不塞进每 2 秒的快照轮询）。`gate_confirm` 下不阻塞，但通知会明确写「本次不阻塞」并给出 planId。

### 建议销账与 TTL 兜底（A 组修复）

活看起来干完但没人收尾时，系统**只建议、不擅自销账**：

- **建议销账**：条件为「会话 idle + worker 的 `next` 为空 + 有完成信号」。会出现一条「疑似完成」卡片，按钮是 **确认完成，销账** / **还在干，继续观察**。点前者等价于人工 `dispatch_mark`（连带关 thread、归档卡点）；点后者 6 小时内不再提。
- **完成信号**：worker 经 `butler_report_status` 报完（done 非空、next 空、无 blocker）或检测到阶段结束时，把 `suspectDoneAt` 记到 dispatch 上——这是**事实记录**，不是推断。
- **TTL 兜底**：默认**关闭**。开启后，仅当「超时 + 无活动 + 无待审计划 + 无其它未处理卡点」才会自动转 completed（`by=butler-auto`，写审计 `settle_ttl`）。销账会解除 plan gate，所以这条路默认不启用。

```yaml
settleSuggest:
  enabled: true
  cooldownMs: 21600000   # 忽略后 6 小时内不再提
settleTtl:
  enabled: false         # 默认关闭：自动销账风险高
  minutes: 1440
```

> 另外两条同源修复：`awaiting_approval` / `awaiting_answer` 期间不再报「没进展」（等的是人，不是 worker）；已报过阶段结束的派发把巡检间隔退避为 2 倍，并把文案从「做到哪了」换成「要不要销账」。

### 真唤醒与离线恢复（I-32 部分 / I-34 补）

**只对「确实需要人」的卡点真唤醒管家**（起 turn），其余类型仍然只 inject（不唤醒）：

| 卡点类型 | 投递方式 |
|---|---|
| `approval` | 每次请求在管家对话里单独投一张审批卡。管家空闲时独立唤醒，投递唤醒失败由巡检重试。 |
| `question` / `decision` / `error` | `source.prompt` 唤醒管家，受派发配额和间隔限制。 |
| 其余（`stall` / `repeated_failure` / 计划待审 …） | `inject`，进上下文等下一次 turn。 |

唤醒去重和配额按卡点类型生效。

- 同签名只唤醒一次（签名落盘到 `dispatch.progress.woke` 或 `blocker.woke`）
- 非审批卡点默认每派发最多唤醒 3 次，间隔至少 5 分钟。审批按请求单独去重，管家忙时先投卡，空闲后再唤醒。
- 管家自己的卡点不会触发自我唤醒。
- 审批唤醒成功后才记录签名。巡检同时处理常规扫描窗口外的待审批 worker，管家恢复空闲或投递失败后可重试。

```yaml
blockerWake:
  enabled: true
  kinds: ['approval', 'question', 'decision', 'error']
  maxPerDispatch: 3
  minGapMs: 300000
```

**离线队列**（I-34 补）按原管家 sessionId 落盘，每个管家恢复时只取自己的队列。原管家离线或已不存在时，提醒持续保留，`pendingNotices` 与面板「明细 · 未送达提醒」显示目标、条数、来源工作区和摘要。旧 `*` 广播队列会丢弃，带明确管家键的旧纯文本提醒可以恢复，结构化提醒中的 worker 必须归属该管家。

### 逐项审批与过期回收（I-38）

- 每次待审批请求各自建立 approval 和 blocker，卡片绑定本次请求。普通提醒队列保留最近 20 条，审批卡按 blocker 去重并单独保留。离线恢复逐张投递仍有效的审批，投递失败的原卡留队重试。
- 重启遗留或丢失应答句柄的 pending 审批转为 `expired`，旧卡返回 `approval_expired` 并提示 worker 重新发起操作。取消信号使审批结清为 `cancelled`，并发点击在首个决定结算期间返回「正在处理」。
- 根事件总线接管托管 worker 的宿主审批及其 `origin=subagent` 子任务审批。嵌套子任务沿 parentSession 查到派发 worker，记录 `requestSessionId` 并通知该 worker 的 owner。手动会话和普通 fork 的审批交给宿主。
- 其他宿主 answerer 已持有的请求依据 `approval/asked` / `approval/decided` 日志形成定位卡，用户打开 worker 的宿主审批框处理，决定后待办自动消失。turn 开始和结束时清理残留宿主审批状态。
- 显式沙箱授权仅用于本次工具调用。操作和沙箱模式一起经用户确认后，匹配的宿主提权请求可消费一次授权。工具、参数、理由、signal、turn 或 dispatch 改变及请求重放均需重新审批，计划门禁和其他插件的拒绝继续生效。

## 自动决策准确率与 shadow（P1）

系统替你做过的判断（发提醒、拒命令、派任务）现在**都进台账，并且事后会被判定对错**——用来回答一个问题：这条规则现在还准吗。

- **台账**：每条决策写审计，带 `ruleId`（哪条规则）、`dispatchId` / `blockerId`（归属）、`shadow`（是否只记录）、`outcome`（事后判定）。
- **标注只用确定性信号，不调模型**（用可能出错的智能评估自己，只会更自信）：

| 规则 | 判成误报的依据 |
|---|---|
| `watchdog_stall` | 提醒后 15 分钟内 worker 自己产出真实进度，且期间没有人工介入 |
| `blocker_repeat_failure` / `blocker_edit_thrash` | 卡点在 15 分钟内条件自行消失（没人管就好了） |
| `bash_deny` | 被拒的命令 10 分钟内被人工批准（判太严，记漏报） |
| `dispatch_route` | 该派发随后被 superseded |

- **口径两种并存**：`self_heal`（默认，没人管自己好了就算误报，样本来得快）与 `strict`（只认人工动作，样本少但准）。判不了的一律留 `unknown`，不推断凑数。
- **统计用 Wilson 下界**，不用裸命中率：`watchdog` 到现在只醒过 14 次，3 次误报就是 79% 命中率，但这在三五个样本上没有意义。样本少于 `minSamples` 时面板显示「不下结论」。
- **双向迁移**：下界跌破 `demoteBelow` 自动降级为 shadow（规则退休），升破 `promoteAbove` 自动晋升回生效。规则会腐烂，所以必须有退休机制。
- **首发只 shadow 两条**（`watchdog_stall` + `blocker_repeat_failure`）：只记账、不发提醒、不打扰你，正好覆盖 I-19 / I-20 / I-21 三个假唤醒问题，用真实流量攒证据。
- 面板「明细」页有「自动决策准确率」表：样本 / 命中率 / 下界 / 对·误报·漏 / 误报依据，模式列标「生效」或「只记录」。

```yaml
policy:
  enabled: true
  shadowRules: ['watchdog_stall', 'blocker_repeat_failure']  # 只记录不动作
  minSamples: 20        # 样本不足不下结论
  demoteBelow: 0.70     # 下界跌破 → 降级为 shadow
  promoteAbove: 0.90    # 下界升破 → 从 shadow 晋升
  windowDays: 7
  standard: self_heal   # 或 strict
  labelIntervalMs: 300000
```

> shadow 期间**不推进 `reminderCount` 配额**，但会推进节流时间——否则每轮扫描都会刷一条审计。审计里能看到 `shadow: true` 和「本会提醒……」的原因。

## worker 归属与提醒投递（I-37）

归属隔离默认生效，无需配置开关。worker 的 owner 从该 session 派发历史中最新一条带 `fromButlerSessionId` 的记录推导，任务完成或失败后仍保留归属。历史记录缺少此字段时继续向前查，整个历史均无 owner 的手动 worker 保持未分配。用户入口续派已有 worker 时继承历史 latest owner。

- 管家的状态包含本会话和自己的 worker，收件箱、审计、路由候选、规则统计和 thread 按 worker 归属筛选。读取背景、发消息、改派、收尾和处理卡点都校验调用管家的归属，越权返回 `worker_not_owned`。混合 owner 的 thread 拒绝由管家销账。
- 未分配 worker 可由管家显式指定并首次成功派发，随后归属该管家。自动路由候选只列自己的 worker，`relatedSessionIds` 也必须属于自己。
- 共享工作区内各管家有自己的项目模式覆盖。管家切模式只影响自己的 worker、待审计划和后续派发，项目须有自己的历史 worker 或属于自己的工作区，否则返回 `project_not_owned`。用户全局切模式作用于所有 worker，并清除管家模式覆盖。
- 项目模式更新按项目串行处理，并发切换保留各 owner 的覆盖。取消计划落盘失败后可重复执行模式切换，继续处理自己的 pending plan。
- 进度、审批和卡点只投给 owner，重启汇总也按 owner 分组。owner 离线时落盘等待其恢复，禁止改投和广播。无归属手动 worker 的通知返回 `{delivered:false, queued:false, targets:0}`。
- 管家工具和管家会话内的 `/superagent` 命令使用实际调用会话 id。普通用户会话、无 agent 的命令调用和认证 HTTP 用户动作使用全局范围。
- 唤醒要求 owner 在线。唤醒 prompt 要求报告新的决定、待拍板事项或结果，已处理且没有新结论时可省略回复。当前整轮没有助手文本时，`turn/end` 仍写审计 `wake_silent`。

> 唤醒监测**已落盘**（`meta.wakeWatch`）：turn 结束前重启也不会漏账——启动时会做一次对账，能读到该轮有助手文本就按实际判定，读不到则**补记** `wake_silent` 并在 note 里写明「进程重启补记」（宁可误报不漏报）。`turn/end` 结算**先写审计再清记录**，补记按（会话 + 卡点 + 时间）**幂等**，所以结算中途重启既不漏账也不会重复记。

## 提问应答通道（I-36）

管家代答 `ask_user_question`（worker 阻塞提问）时，行为是这样的：

- **插件持有该提问时**（正常路径：worker 提问 → 插件的 `user-questions/request` answerer 持有 waiter → 卡点进收件箱）：管家的回答会**真正 resolve 回那个 tool call**，并且按**问题自己的 id** 组包（文本命中选项时放 `selected`，否则放 `custom`），不再是写死的 `id:"answer"`。
- **插件没持有时**（例如进程重启丢了内存里的 waiter）：宿主的 `userQuestions.answer()` 只对 `continued`（超时转后续轮次）的提问有效，对仍 `open` 的会**返回 `false` 且不抛错**。现在这种返回会被显式判失败：
  - `butler_resolve` 返回 `{ok:false, reason:"question_not_pending"}`，提示「在界面上直接回答，或先取消提问」；
  - **不再**把卡点标成「已处理」（这是之前的假成功）；
  - 审计写 `answer_question_failed`。

> **够不着的提问会被明确标注**：插件收到提问时会把 `callId / 正文 / 选项` 落盘（`meta.pendingQuestions`）；进程重启后内存句柄丢失，凡仍在的待答提问会自动标成「需到界面回答」——卡点 `neededAction` 改写、快照 `pendingQuestions` 与面板「明细 · 待界面回答的提问」都会列出来（带选项，可直接照着选）。
>
> **已知限制**：宿主没有「事后认领 open 提问」的 API（`ask()` 的 promise 不在我们手里就无法 join），所以这类提问**只能到界面回答**，插件侧无法代答。详见问题清单 I-36。

## worker 状态上报兼容（I-39）

v0.4.5 后的提交 `e2c606e` 让 `butler_report_status` 的 `done`、`next`、`blockers`、`decisions` 同时接受字符串或字符串数组，工具 schema 仅要求 `goal`。

```json
{"goal":"修复状态上报","done":"已定位问题；已修改解析","next":"校验结果","blockers":[]}
```

字符串按换行或中英文分号拆分，去掉列表前缀、首尾空白和空项。每字段最多 20 项，每项最多 500 字。中文逗号和顿号保留在原句中。落盘与快照继续输出数组，已有数组调用继续可用。工具参数仍需合法 JSON。实现见 `src/worker-tools.ts`、`src/tools.ts`、`src/status.ts`（`parseReportStatus`）。

### 交付结果给派发管家（v0.5.1）

worker 把派发消息中的 `dispatchId` 原样带回。工作完成时用 `outcome: "delivered"` 和 `result` 提交完整结论。`next` 可以保留用户验收或可选后续动作。

```json
{
  "goal": "修复卡片按钮",
  "dispatchId": "dsp_example",
  "outcome": "delivered",
  "result": "已修正按钮点击区域。桌面端和移动端回归通过，请在真机上验收。",
  "next": ["用户真机验收"]
}
```

执行中、被阻塞或等待计划审批时用 `outcome: "progress"`。交付结果只通知原派发管家，由它在主会话汇报。管家离线时结果持久保留，恢复后重投。同一派发的重复交付按派发 ID 去重。交付与派发销账分别处理，原有计划审批继续生效。旧 worker 仍可使用 `done` 和 `next` 上报。

## `/superagent doctor`（只读自检，I-22）

为了「看一眼配置到底生效没有」而去改 `~/.dsh`，历史上把 turn 挂起过几次。所以加了一条纯只读命令：

```
/superagent doctor
```

输出：插件版本（`codeVersion` + `configHash` + 启动时间）、管家会话与「门禁/worker 工具已装载的会话数」、管家工作区（含是否存在）、各来源是否启用与不可用原因，以及**关键配置项的实际生效值**（扫描间隔、计划门禁、policy/shadowRules、thread、mcp.batchApprove、settleSuggest/settleTtl、watchdog、progress.wake、bashReview、外部来源开关）。

- **只读**：不写 `~/.dsh`、不写审计、不改任何状态（单测断言「零写入」）。
- 启动失败时也能用：会说明降级原因并提示检查 `cordis.patch.yml`。

> 改插件配置目前**没有**受支持的写入通道（详见问题清单 I-22 的评估：`dsh --dump-config` 只读、`dsh plugin` 只转发 pnpm、plugin-manager 只读 patch 文件、settings API 管的是应用设置而非插件加载配置）。改配置仍需手改 profile 的 `cordis.patch.yml` 并重启 dsh。

## 配置项

默认值见 `src/types.ts` 的 `DEFAULT_CONFIG`，可在 bundle patch 的 `config` 下覆盖（如 `butler.title`、`butler.cwd`、`planReview.allowReadOnlyBash`、`progress.notifyMilestones`、`scanIntervalMs`）。提醒相关的 `reminderCooldownMs`/`maxRemindersPerBlocker` 只作用于本插件，**不受**工作区 `AGENTS.md` 的安静时段与每日上限约束（设计 §6.2）。

### 管家与 worker 模型

在 profile 的 `cordis.patch.yml` 中覆盖 `superagent-butler` 插件的配置。把示例中的 `provider/model` 替换成宿主已注册的供应商 ID 和模型 ID。

```yaml
- id: superagent-butler
  name: "@local/dsh-superagent-butler"
  config:
    butler:
      model: "my-provider/butler-model"
    workerModels:
      default: "my-provider/worker-model"
      complex: "my-provider/reasoning-model"
      vision: "my-provider/vision-model"
```

- `butler.model` 缺省时，管家沿用宿主默认模型。
- `butler.model` 应用于新建、恢复和手动切入管家 preset 的会话。切出 preset 时，若模型仍是插件配置值且此前有完整模型路由，则恢复先前选择。
- `workerModels` 缺省或为 `{}` 时，worker 沿用宿主的模型选择。配置了路由后，未指定档位时选 `default`，`complex` 和 `vision` 缺省时回退到 `default`。default/complex 没有对应或回退路由时沿用宿主，vision 缺少路由时返回 `worker_model_unavailable`。
- worker 路由须由宿主模型目录注册，`vision` 对应模型的元数据须在 `inputModalities` 中包含 `image`，回退模型也按 vision 要求检查。模型检查在创建新 worker 前执行。
- 管家在新开或复用 worker 的派发决策里用 `decision.modelTier` 表达任务需求。需要看截图、图像等视觉素材时优先选 `vision`。其余任务按推理难度选择 `complex` 或 `default`。已有图片可以通过 worker 可访问的文件路径传递，现场浏览器操作则描述让 worker 打开和观察的页面。如果素材仅作为管家对话的附件提供，请补充 worker 可访问的路径。
- 复用 worker 时先选择模型再投递。正在执行或有排队任务的 worker 若需切换模型，派发被拒，已有任务保留。当前模型匹配时可继续排队派发。`modelTier` 和 `modelRoute` 随 dispatch 落盘，改派和重启补投沿用原选择。
- 修改 profile 配置后重启 dsh，使工具 schema、模型配置和客户端产物生效。

## 目录

```
src/index.ts          Host 入口：建服务、暴露 superagent、注册路由与命令
src/service.ts        业务核心：门禁、审批、计划、卡点、派发、进度、恢复
src/host/routes.ts    三条认证 HTTP 路由
src/host/command.ts   /superagent 命令
src/butler/index.ts   管家 preset 子插件（只读工具面 + 提示词）
src/butler-tools.ts   管家工具
src/worker-tools.ts   worker 上报/交计划工具
src/client/index.ts   Web 面板（单文件 client module）
src/router.ts         路由候选与校验
src/models.ts         模型路由解析与 worker 档位回退
src/risk.ts           风险分级
src/blockers.ts       卡点检测
src/status.ts         事件折叠与状态推导
src/plans.ts          计划 scope 匹配
src/store.ts          storageDomain 封装
test/unit             纯函数单测
test/integration      fake ctx 的 Host 集成测试
scripts/              客户端装载自检、浏览器验证
```
