# Changelog
## v0.6.4 — 更名同步（无行为改动）

- 文档：全文把旧名 `billion-context` 统一为 `dsh-proactive-compaction`。仅注释/文档/测试断言改动。


本文件记录 dsh-derive-watcher 的所有重要变更。

## v0.6.2 — 旅程注入帧改判为 latest

- `INJECTION_SOURCE` 的 `form` 由 `protected` 改为 **`latest`**：旅程注入是滚动快照，
  最新一条代表当前累积视图，旧帧被新快照取代后可压；不再让每一次历史注入都成为
  不可压屏障。账本持久化在磁盘，旧条目仍可由后续注入与面板追溯。
- 新增 `RESUME_SOURCE`（`form: "all"`）供静默中断续跑/僵死 followup 使用；与旅程注入
  分通道，避免续跑消息抢占 latest 族的唯一守卫位。
- `test/assemble.test.js` 的 pre-step 注入断言改为 `source.form === "latest"`。

## v0.6.1 — 注入帧对齐 dsh-proactive-compaction `source.form` 规范

- 新增 `INJECTION_SOURCE = { ...PLUGIN_SOURCE, form: "protected" }`，旅程注入与静默中断
  续跑消息改用它；`PLUGIN_SOURCE` 保持只承载身份，内部 LLM 请求的 source 不被打上
  注入语义。缺省虽同样按 `protected` 兜底，但显式声明才符合 `docs/form-spec.md`。
- `test/assemble.test.js` 的 pre-step 注入用例新增 `source.form === "protected"` 断言。

## v0.6.0 — 修复后台中枢会话的静默中断空转环

### 背景（实证事故）

`dsh-auto-memory` 的记忆中枢工作台会话（`session-2b11b469`）在 2 小时 23 分内跑出 **16 个 turn**
（8 blocked / 6 completed / 2 error），其中 6 次 LLM 调用合计 **111,604 input + 105,472 cacheRead token**，
全部用于复读同一句「本会话唯一任务是记忆中枢初始化确认，该确认已完成……剩余工作为零」。

空转环：

```
子代理结算通知 (subagent-settled) → 中枢开 turn
  → auto-memory 判「hub 噪音」在 agent/pre-step 返回 reject（这是它按设计的正确行为）
  → 内核落 turn/end reason.kind = blocked
  → 本插件把 blocked 无条件判 interrupt → 冷却后投递 silent-resume
  → 模型复读一句 → completed → 下一个子代理结算通知再来一轮
```

真正烧 token 的不是 blocked 本身（reject 时内核不开 step、不调模型），而是把每一次
「正确的截止」翻译成了一次完整的 LLM 调用。

### 修复

**D9 — `blocked` 且本 turn 从未开步 = pre-step 主动否决，不再续跑**

`classifyTurnEnd` 新增判据：内核 `agent/pre-step` 返回 `kind:'reject'` 时落 `blocked` 且
**这一步根本不会开**（宿主文档：*A rejected decision or empty first batch opens no step*）。
这类 blocked 是「另一个插件按设计主动截止」，不是「运行时静默中断」，判 `exclude`。

- 判据取本 turn 是否真的开过 step（新增 `turnStepBySession`，**任何 phase 都累计**，
  与 G5 只在 `resumed` 阶段累计的 `entry.progress` 分开）。
- `classifyTurnEnd` 新增 `stepOpened` 入参，显式给出时优先于步数推断。
- 开过 step 的 blocked 仍判 `interrupt` 照常续跑，不误伤真中断。

**D10 — 真人判定改白名单，宿主注入消息不再被误判为「真人接管」**

旧判据只有 `if (source?.plugin) return`，而宿主注入的 `agent-instructions` / `runtime-context` /
`time-context` / `skill-catalog` **都没有 `plugin` 字段**，于是被当成真人发话 →
`clearSession` 把 escalated 终态与 `resumedRounds` 预算一并清掉。

实测该会话 4 次 `human-took-over` 全部由 `time-context` 触发。

新增导出 `isHumanUserMessage(data)`，只认两种形态为真人：
1. `source.kind === 'user'`（内核真人输入的规范形态）；
2. `source` 完全缺失（历史会话形态，保守按真人处理）。

其余一律不算：任何 `source.plugin`、命中 `HOST_INJECTED_SOURCE_KINDS` 清单的 kind、
以及未知的非 `user` kind。

**D11 — TTL 回收不再解除 escalated 终态、不再清零已用预算**

`pruneStaleSessions` 此前直接调 `forgetSession → clearSession`，把整个状态机条目
（含 `phase='escalated'` 终态与 `resumedRounds`）一起删掉。于是「空闲超过 TTL」
就等于「预算归零、终态解除」——后台会话每隔十几分钟再来一次 blocked 就重新开始续跑。

实测证据：两次 escalate 到下一次 detected 的间隔分别是 1185s 和 2597s，均超过 600s TTL；
7 次 `resume-sent` 的 `round` 字段**全部是 1**（预算正常累计应出现 2、3…）。

现在 `forgetSession` 走 `pruneSessionKeepingTerminal`：
- `escalated` 终态：整条保留（含预算），TTL 不得解除；
- 已用预算但未升级：只清瞬态字段（phase/turn/detectedAt/notified/resumeTurn/progress），保留 `resumedRounds`；
- 无预算的普通会话：照常整条回收，不泄漏状态机。

真正归零只有两条路：真人发消息（`onUserMessage`）、或正常收敛（`resolveEntry('concluded')`）。

**D12 — 工作台/中枢会话整体不参与检测与续跑**

新增设置项 `silentAbortExcludeCwdKeywords`（默认 `["aik_auto_memory_use"]`）与导出
`isExcludedWorkbenchSession(cwd, keywords)`：会话 `header.cwd` 命中任一关键词
（大小写不敏感、`\` 与 `/` 归一）时，整条会话不检测、不续跑、不告警。

理由：这类会话由宿主投递驱动，其 turn 大多以另一个插件的 reject 结束——那是按设计的主动截止。
`onTurnEnd` 新增第 5 个参数 `cwd`；`onSweep` 新增第 3 个参数 `cwdOf`（反查函数），
`index.js` 用 `readSessionCwd(session)`（读 `session.header.cwd`）接线，`zombieSweep` 同步跳过。

**C6 补强 — 限流错误默认不再续跑**

`errorNoRetryCodes` 默认值由 `["401","403","signed-out"]` 扩为
`["401","403","signed-out","429","QUOTA","rate_limit","quota_exceeded"]`。
限流时立刻重试是最没有意义的动作（该会话 turn1/turn2 正是 `failure.code=QUOTA` 仍被判 interrupt）。

### 变更

- `DEFAULT_SETTINGS` 新增 `silentAbortExcludeCwdKeywords`；键数 45 → 46。
- `SETTINGS_SCHEMA` 新增对应控件（「静默中断」组，advanced）。
- `coerceSetting` 新增该键的收敛：空数组是合法值（= 不排除任何会话），与 C6 的「防误清空」语义相反。
- 导出新增：`isHumanUserMessage`、`isExcludedWorkbenchSession`、`HOST_INJECTED_SOURCE_KINDS`。
- `classifyTurnEnd` 的 `summary` 新增可选字段 `stepOpened`。

### 测试

- 新增 `test/silent-abort-v06.test.js`（12 个用例），覆盖 D9/D10/D11/D12/C6 五项。
- 更新既有断言：`blocked+0-step` 由 `interrupt` 改为 `exclude`（这是本版的核心行为变更）。
- 全量：**257 / 257 通过**。

### 升级注意

- `blocked+0-step` 的判定变了：如果你的使用场景里确实存在「0 步 blocked 但需要续跑」的情况
  （例如某个插件用 reject 做节流而非终止），请在设置里把该会话目录加入排除清单，或改用 `notify` 模式。
- 已有 `settings.json` 不会自动获得新的默认 `errorNoRetryCodes`（逐项降级保留用户值）；
  需要限流保护请手动在设置页补上 `429,QUOTA`。

---

## v0.5.1 — 修复过滤后四区全空时的纯表头注入

## v0.5.0 — subtodo_mark 打点为唯一语义源，切除助手原文/推理草稿 LLM 通道

## v0.4.3 — 移除未实现的僵死重建开关，配置加载改为逐项降级

## v0.4.2 — README 全文打磨

## v0.4.1 — 修僵死扫描/异步补扫/小结路由，开启静默中断自动续跑
