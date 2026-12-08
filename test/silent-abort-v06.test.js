/**
 * dsh-derive-watcher — v0.6.0 回归：后台中枢会话空转环的四项修复（D9/D10/D11/D12）。
 *
 * 事故实证：会话 session-2b11b469（dsh-auto-memory 记忆中枢工作台）
 *  - 16 个 turn，8 blocked / 6 completed / 2 error，跨 2 小时 23 分
 *  - 6 次 LLM 调用合计 111604 input + 105472 cacheRead，全部用于复读同一句"任务已完成"
 *  - 7 次 resume-sent 的 round 全是 1（预算被反复清零，maxAutoResumePerSession=10 形同虚设）
 *
 * 空转环：子代理结算通知 → 中枢开 turn → auto-memory 判 hub 噪音 reject（这是正确行为）
 *        → 内核落 turn/end blocked → 旧分类器判 interrupt → 续跑 → 模型复读 → completed → 下一轮
 *
 * 四项修复：
 *  D9  classifyTurnEnd：blocked 且本 turn 从未开步 = pre-step 主动否决 → exclude
 *  D10 真人判定白名单：只有 source.kind==='user'（或无 source）才算真人
 *  D11 TTL 回收不再解除 escalated 终态、不再清零已用预算
 *  D12 工作台/中枢会话（cwd 命中关键词）整体不检测不续跑
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	classifyTurnEnd,
	createSilentAbortController,
	isExcludedWorkbenchSession,
	isHumanUserMessage
} from "../lib/silent-abort.js";
import { EVT } from "../lib/events.js";
import { DEFAULT_SETTINGS } from "../lib/settings.js";

/** 收集事件的假出口。 */
function makeEventLog() {
	const events = [];
	return { events, emit: (name, payload) => { events.push({ name, payload }); } };
}

/** 默认测试设置。 */
function makeSettings(overrides = {}) {
	return { ...DEFAULT_SETTINGS, ...overrides };
}

/** 造一个控制器（默认 followup + cooldown 0，即"真的会续跑"的最坏配置）。 */
function makeController(settings = {}, deps = {}) {
	const { events, emit } = makeEventLog();
	const controller = createSilentAbortController({
		emit,
		log: () => {},
		getSettings: () => makeSettings({ silentAbortAction: "followup", ...settings }),
		getAgents: deps.getAgents ?? (() => null),
		getGoals: deps.getGoals ?? (() => null),
		getNotify: deps.getNotify ?? (() => null)
	});
	return { controller, events };
}

// ── D9：pre-step 主动否决型 blocked 不再触发续跑 ────────────────────────────

test("D9：pre-step 主动否决型 blocked（0 步）→ 不续跑，直接断环", () => {
	const agents = { get: () => ({ status: "idle", followup: () => { throw new Error("不该投递"); } }) };
	const { controller, events } = makeController({ cooldownMs: 0 }, { getAgents: () => agents });
	const sid = "s-hub-reject";
	// 复刻实证形态：turn/start → 立刻 blocked（内核一个 step 都没开）
	controller.onTurnStart(sid, 1);
	controller.onTurnEnd(sid, 1, { kind: "blocked" });
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 0, "不得续跑");
	controller.onSweep(99999);
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 0, "冷却到点也不得投递");
	// detected 仍应落下（可观测性：只记账不介入）
	assert.ok(events.some((e) => e.name === EVT.SILENT_ABORT_DETECTED), "仍要落 detected 供回放定位");
});

test("D9：开过 step 的 blocked 仍是真中断 → 照常续跑（不误伤）", () => {
	const agents = { get: () => ({ status: "idle", followup: () => {} }) };
	const { controller, events } = makeController({ cooldownMs: 0 }, { getAgents: () => agents });
	const sid = "s-real-interrupt";
	controller.onTurnStart(sid, 1);
	controller.onStepStart(sid, 1, 1);
	controller.onStepStart(sid, 1, 2);
	controller.onAssistantMessage(sid, { turn: 1, step: 2, textLen: 50, stopReason: "toolUse", lastBlockType: "text" });
	controller.onTurnEnd(sid, 1, { kind: "blocked" }, 1000);
	controller.onSweep(2000);
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 1, "真中断必须照常续跑");
});

test("D9：classifyTurnEnd 纯函数分支（stepOpened 显式优先于步数推断）", () => {
	assert.equal(classifyTurnEnd({ reasonKind: "blocked", stopReason: "unknown", turnEndStepCount: null }).outcome, "exclude");
	assert.equal(classifyTurnEnd({ reasonKind: "blocked", stopReason: "unknown", stepOpened: false, turnEndStepCount: 7 }).outcome, "exclude");
	assert.equal(classifyTurnEnd({ reasonKind: "blocked", stopReason: "toolUse", stepOpened: true, turnEndStepCount: 2 }).outcome, "interrupt");
	// max-tokens 不受 D9 影响
	assert.equal(classifyTurnEnd({ reasonKind: "max-tokens", stopReason: "unknown", turnEndStepCount: 0 }).outcome, "interrupt");
});

// ── D10：真人判定白名单 ────────────────────────────────────────────────────

test("D10：time-context 等宿主注入不被当真人（不再清预算与终态）", () => {
	// 宿主的每一轮注入（实测目标会话 4 次 human-took-over 全由 time-context 触发）
	for (const kind of [
		"time-context", "runtime-context", "agent-instructions",
		"skill-catalog", "subagent-settled", "agent-message",
		"system-reminder", "compaction-summary", "silent-resume"
	]) {
		assert.equal(isHumanUserMessage({ source: { kind } }), false, `${kind} 不得算真人`);
	}
	// 真正的真人形态仍然复位
	assert.equal(isHumanUserMessage({ source: { kind: "user" } }), true);
	assert.equal(isHumanUserMessage({ source: { kind: "user", rpcId: "x" } }), true);
	// 插件来源（本插件续跑注入）
	assert.equal(isHumanUserMessage({ source: { kind: "plugin:dsh-derive-watcher", plugin: "dsh-derive-watcher" } }), false);
	// 未知非 user kind：按非真人处理（白名单口径）
	assert.equal(isHumanUserMessage({ source: { kind: "some-future-host-notice" } }), false);
	// 无 source（历史形态）：保守按真人
	assert.equal(isHumanUserMessage({}), true);
	assert.equal(isHumanUserMessage(null), true);
	// data.message.source 包裹形态
	assert.equal(isHumanUserMessage({ message: { source: { kind: "time-context" } } }), false);
	assert.equal(isHumanUserMessage({ message: { source: { kind: "user" } } }), true);
});

test("D10：注入消息到达时不产生 human-took-over（预算不被清零）", () => {
	const { controller, events } = makeController({ cooldownMs: 0 });
	const sid = "s-inject";
	controller.onTurnStart(sid, 1);
	controller.onStepStart(sid, 1, 1);
	controller.onTurnEnd(sid, 1, { kind: "blocked" });
	assert.ok(events.some((e) => e.name === EVT.SILENT_ABORT_DETECTED));
	// 注入到达：接线层会用 isHumanUserMessage 拦掉，这里直接断言判定结果即可
	assert.equal(isHumanUserMessage({ source: { kind: "time-context", form: "snapshot" } }), false);
	// 真人接管仍然正常复位
	controller.onUserMessage(sid);
	const resolved = events.find((e) => e.name === EVT.SILENT_ABORT_RESOLVED);
	assert.ok(resolved, "真人接管必须复位");
	assert.equal(resolved.payload.outcome, "human-took-over");
});

// ── D11：TTL 回收保留终态与预算 ────────────────────────────────────────────

test("D11：TTL 回收不解除 escalated 终态，也不清零已用预算", () => {
	const agents = { get: () => ({ status: "idle", followup: () => {} }) };
	const { controller, events } = makeController(
		{ cooldownMs: 0, maxAutoResumePerSession: 1 },
		{ getAgents: () => agents }
	);
	const sid = "s-ttl";
	// 第 1 轮：blocked → 续跑 → 有进展 completed → 预算用掉 1
	controller.onTurnStart(sid, 1);
	controller.onStepStart(sid, 1, 1);
	controller.onTurnEnd(sid, 1, { kind: "blocked" }, 1000);
	controller.onSweep(2000);
	controller.onTurnStart(sid, 2);
	controller.onStepStart(sid, 2, 3);
	controller.onAssistantMessage(sid, { turn: 2, step: 3, textLen: 300, stopReason: "stop", lastBlockType: "text" });
	controller.onTurnEnd(sid, 2, { kind: "completed" }, 3000);
	// 第 2 次 blocked：预算 1 已用 → escalated(budget)
	controller.onTurnStart(sid, 3);
	controller.onStepStart(sid, 3, 1);
	controller.onTurnEnd(sid, 3, { kind: "blocked" }, 4000);
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_ESCALATED).length, 1, "预算用尽必须升级");
	// 模拟 TTL 回收（旧实现会 clearSession → 终态与预算全丢）
	controller.forgetSession(sid);
	// TTL 之后再来一次真中断：终态仍在，不得重新检测/续跑
	const before = events.length;
	controller.onTurnStart(sid, 4);
	controller.onStepStart(sid, 4, 1);
	controller.onTurnEnd(sid, 4, { kind: "blocked" }, 5000);
	controller.onSweep(6000);
	assert.equal(events.length, before, "escalated 终态必须跨 TTL 保留，不再产生任何事件");
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 1, "不得获得新的续跑预算");
});

test("D11：TTL 对无预算的普通会话仍正常回收（不泄漏状态机）", () => {
	const agents = { get: () => ({ status: "idle", followup: () => {} }) };
	const { controller, events } = makeController({ cooldownMs: 0 }, { getAgents: () => agents });
	const sid = "s-ttl-idle";
	controller.onTurnStart(sid, 1);
	controller.onStepStart(sid, 1, 1);
	controller.onAssistantMessage(sid, { turn: 1, step: 1, textLen: 10, stopReason: "stop", lastBlockType: "text" });
	controller.onTurnEnd(sid, 1, { kind: "completed" }, 1000); // 自然结束，预算 0
	controller.forgetSession(sid);
	events.length = 0;
	controller.onTurnStart(sid, 2);
	controller.onStepStart(sid, 2, 1);
	controller.onTurnEnd(sid, 2, { kind: "blocked" }, 2000);
	controller.onSweep(3000);
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 1, "普通会话回收后照常工作");
});

test("D11：有预算但未升级的会话，TTL 只清瞬态字段、保留 resumedRounds", () => {
	const agents = { get: () => ({ status: "idle", followup: () => {} }) };
	const { controller, events } = makeController(
		{ cooldownMs: 0, maxAutoResumePerSession: 3 },
		{ getAgents: () => agents }
	);
	const sid = "s-ttl-partial";
	// 用掉 1 次预算后自然收尾（resumedRounds=1，phase 回 idle）
	controller.onTurnStart(sid, 1);
	controller.onStepStart(sid, 1, 1);
	controller.onTurnEnd(sid, 1, { kind: "blocked" }, 1000);
	controller.onSweep(2000);
	controller.onTurnStart(sid, 2);
	controller.onStepStart(sid, 2, 3);
	controller.onAssistantMessage(sid, { turn: 2, step: 3, textLen: 300, stopReason: "stop", lastBlockType: "text" });
	controller.onTurnEnd(sid, 2, { kind: "completed" }, 3000);
	controller.forgetSession(sid); // TTL
	// 再来两次 blocked → 预算应还剩 2 次（若被清零就会变成 3 次）。
	// 每轮用独立的 turn 号：blocked turn = 3,5；续跑 turn = 4,6。
	events.length = 0;
	let clock = 4000;
	for (const blockedTurn of [3, 5]) {
		const resumedTurn = blockedTurn + 1;
		controller.onTurnStart(sid, blockedTurn);
		controller.onStepStart(sid, blockedTurn, 1);
		controller.onTurnEnd(sid, blockedTurn, { kind: "blocked" }, clock);
		controller.onSweep(clock + 1);
		clock += 1000;
		controller.onTurnStart(sid, resumedTurn);
		controller.onStepStart(sid, resumedTurn, 3);
		controller.onAssistantMessage(sid, { turn: resumedTurn, step: 3, textLen: 300, stopReason: "stop", lastBlockType: "text" });
		controller.onTurnEnd(sid, resumedTurn, { kind: "completed" }, clock);
		clock += 1000;
	}
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 2, "预算 1 已用，TTL 后仍只剩 2 次");
});

// ── D12：工作台/中枢会话整体排除 ──────────────────────────────────────────

test("D12：工作台会话（cwd 命中关键词）整体不检测不续跑", () => {
	const agents = { get: () => ({ status: "idle", followup: () => { throw new Error("不该投递"); } }) };
	const { controller, events } = makeController({ cooldownMs: 0 }, { getAgents: () => agents });
	const sid = "s-workbench";
	const hubCwd = "C:\\Users\\Administrator\\.dsh\\aik_auto_memory_use";
	controller.onTurnStart(sid, 1);
	controller.onStepStart(sid, 1, 1); // 即使开过 step 也不介入
	controller.onTurnEnd(sid, 1, { kind: "blocked" }, 1000, hubCwd);
	assert.equal(events.length, 0, "工作台会话连 detected 都不落");
	controller.onSweep(99999, null, () => hubCwd);
	assert.equal(events.length, 0, "扫描阶段也必须跳过");
});

test("D12：普通会话不受排除影响", () => {
	const agents = { get: () => ({ status: "idle", followup: () => {} }) };
	const { controller, events } = makeController({ cooldownMs: 0 }, { getAgents: () => agents });
	controller.onTurnStart("s-normal", 1);
	controller.onStepStart("s-normal", 1, 1);
	controller.onTurnEnd("s-normal", 1, { kind: "blocked" }, 1000, "D:\\dsh");
	controller.onSweep(99999, null, () => "D:\\dsh");
	assert.equal(events.filter((e) => e.name === EVT.SILENT_ABORT_RESUME_SENT).length, 1, "普通会话照常续跑");
});

test("D12：isExcludedWorkbenchSession 判据（大小写/分隔符/空清单）", () => {
	assert.equal(isExcludedWorkbenchSession("C:\\x\\aik_auto_memory_use", []), false, "空清单不排除任何会话");
	assert.equal(isExcludedWorkbenchSession("C:\\x\\aik_auto_memory_use", null), false);
	assert.equal(isExcludedWorkbenchSession("C:\\x\\aik_auto_memory_use", ["aik_auto_memory_use"]), true);
	assert.equal(isExcludedWorkbenchSession("C:/x/aik_auto_memory_use", ["aik_auto_memory_use"]), true, "正斜杠也认");
	assert.equal(isExcludedWorkbenchSession("C:\\x\\AUTO_MEMORY", ["auto_memory"]), true, "大小写不敏感");
	assert.equal(isExcludedWorkbenchSession(null, ["aik_auto_memory_use"]), false, "无 cwd 不排除");
	assert.equal(isExcludedWorkbenchSession("", ["aik_auto_memory_use"]), false);
	assert.equal(isExcludedWorkbenchSession("D:\\dsh", ["aik_auto_memory_use"]), false);
});

// ── C6：限流错误不再续跑 ──────────────────────────────────────────────────

test("C6：429 限流默认不再续跑（errorNoRetryCodes 补限流类）", () => {
	const codes = DEFAULT_SETTINGS.errorNoRetryCodes;
	for (const c of ["429", "QUOTA", "rate_limit", "quota_exceeded"]) {
		assert.ok(codes.includes(c), `默认清单必须含 ${c}`);
	}
	assert.equal(
		classifyTurnEnd({ reasonKind: "error", failureCode: "QUOTA", stopReason: "unknown", errorNoRetryCodes: codes }).outcome,
		"exclude",
		"限流错误必须 exclude，不得续跑"
	);
	// 鉴权类仍然拦
	assert.equal(
		classifyTurnEnd({ reasonKind: "error", failureCode: "HTTP 401 Unauthorized", stopReason: "unknown", errorNoRetryCodes: codes }).outcome,
		"exclude"
	);
	// 未知错误码仍按 interrupt（不误伤可重试错误）
	assert.equal(
		classifyTurnEnd({ reasonKind: "error", failureCode: "ECONNRESET", stopReason: "unknown", errorNoRetryCodes: codes }).outcome,
		"interrupt"
	);
});
