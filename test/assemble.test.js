/**
 * P0 装配单测（v0.5.0 mark 驱动）：apply() 注册监听与路由、设置 GET 返回 schema、POST 校验保存、
 * session/event 全链路（subtodo_mark tool/call → 预草稿 → summarizer → 账本）、assistant/message 仅观察旁路、
 * 自注入防回环、同 callId 去重、mark 重启补扫、enableSubtodoSemantic 开关、心跳、pre-step 注入投递、
 * 端到端语义停滞（mark 语义重复 → stall-1）。
 *
 * 设置文件使用真实 ~/.dsh/storages/semantic-watcher/settings.json（设计的首发位置），
 * 测试前快照、测试后还原；账本根经 settings.storagePath 指到临时目录，不污染真实账本。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";
import { EVT } from "../lib/events.js";
import { DEFAULT_SETTINGS, SETTINGS_FILE } from "../lib/settings.js";
import { createJourneyStore } from "../lib/journey-store.js";

const SETTINGS_DIR = join(homedir(), ".dsh", "storages", "semantic-watcher");
const SETTINGS_PATH = join(SETTINGS_DIR, SETTINGS_FILE ?? "settings.json");
const hadSettings = existsSync(SETTINGS_PATH);
const originalSettings = hadSettings ? readFileSync(SETTINGS_PATH, "utf8") : null;

const tempRoot = mkdtempSync(join(tmpdir(), "dsw-assemble-"));
const testSettings = {
	...DEFAULT_SETTINGS,
	enableInjection: true,
	enableJourney: true,
	storagePath: tempRoot
};
mkdirSync(SETTINGS_DIR, { recursive: true });
writeFileSync(SETTINGS_PATH, JSON.stringify(testSettings, null, 2));

// v0.5.0：草稿 LLM 通道已切除，fakeLlm 只服务 mark 级新颖性自检（恒判 new）。
const fakeLlm = {
	stream: async function* () {
		yield { type: "text-delta", index: 0, text: JSON.stringify({ novelty: "new", duplicate_of: null }) };
	}
};

function makeCtx(extraServices, llm = fakeLlm) {
	const handlers = new Map();
	const routes = [];
	const services = new Map([["llm", llm]]);
	if (extraServices) { for (const [k, v] of Object.entries(extraServices)) services.set(k, v); }
	return {
		handlers, routes,
		get: (name) => services.get(name),
		on: (event, fn) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		webServer: { register: (route) => routes.push(route) }
	};
}

const ctx = makeCtx();
const dispose = apply(ctx, undefined); // apply 返回卸载函数 + 测试钩子（P1-12）

function makeSession(id, appended = []) {
	return {
		id,
		append: (name, payload) => { appended.push({ name, payload }); return true; }
	};
}

function fakeRes() {
	const res = {};
	res.status = null; res.body = null;
	res.writeHead = (code) => { res.status = code; return res; };
	res.end = (text) => { if (text) res.body = JSON.parse(text); return res; };
	return res;
}

function postReq(obj) {
	const req = new EventEmitter();
	req.method = "POST";
	queueMicrotask(() => {
		req.emit("data", Buffer.from(JSON.stringify(obj)));
		req.emit("end");
	});
	return req;
}

const settle = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const jsonlOf = (sid) => join(tempRoot, "journey", `${sid}.jsonl`);
const lineCount = (sid) => (existsSync(jsonlOf(sid)) ? readFileSync(jsonlOf(sid), "utf8").trim().split("\n").filter(Boolean).length : 0);
const readLines = (sid) => readFileSync(jsonlOf(sid), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const obsOf = (sid) => createJourneyStore({ root: tempRoot, emit: () => {}, log: () => {} }).readObservations(sid);
async function waitFor(fn, tries = 300) {
	for (let i = 0; i < tries; i++) {
		if (fn()) return true;
		await settle(1);
	}
	return fn();
}

after(() => {
	try {
		if (hadSettings) writeFileSync(SETTINGS_PATH, originalSettings);
		else rmSync(SETTINGS_PATH, { force: true });
	} catch { /* 还原失败不影响测试结论 */ }
	try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* 同上 */ }
});

test("apply：注册 session/event 与 agent/pre-step 监听 + 三条路由（settings + timeline×2，均 exact）", () => {
	assert.ok(ctx.handlers.get("session/event")?.length === 1);
	assert.ok(ctx.handlers.get("agent/pre-step")?.length === 1);
	assert.equal(ctx.routes.length, 3);
	const paths = ctx.routes.map((r) => r.path).sort();
	assert.deepEqual(paths, [
		"/plugins/derive-watcher/settings",
		"/plugins/derive-watcher/timeline",
		"/plugins/derive-watcher/timeline/sessions"
	].sort());
	assert.ok(ctx.routes.every((r) => r.kind === "exact"));
});

test("设置 GET 返回 schema + settings + defaults + capabilities", async () => {
	const res = fakeRes();
	await ctx.routes[0].handler({ method: "GET" }, res);
	assert.equal(res.status, 200);
	assert.equal(res.body.ok, true);
	assert.ok(Array.isArray(res.body.schema) && res.body.schema.length >= 18, "schema 覆盖全部设置键");
	assert.equal(Object.keys(res.body.settings).length, Object.keys(DEFAULT_SETTINGS).length);
	assert.equal(res.body.defaults.enableInjection, true, "defaults 与运行时默认一致");
	assert.equal(res.body.defaults.enableStall3Reject, false);
	assert.equal(res.body.defaults.enableSubtodoSemantic, true, "mark 唯一语义源默认开");
	assert.equal(res.body.capabilities.llm, true, "mock llm 已注册");
	assert.equal(res.body.capabilities.stepGovernor, false, "L2 未就绪");
	assert.ok(String(res.body.capabilities.ledgerRoot).length > 0);
});

test("设置 POST：联动违规 400 不保存", async () => {
	const res = fakeRes();
	await ctx.routes[0].handler(postReq({ settings: { enableInjection: true, enableJourney: false } }), res);
	assert.equal(res.status, 400);
	assert.equal(res.body.ok, false);
	assert.ok(res.body.errors.length > 0);
	const res2 = fakeRes();
	await ctx.routes[0].handler({ method: "GET" }, res2);
	assert.equal(res2.body.settings.enableJourney, true, "违规补丁未生效");
});

test("设置 POST：合法更新生效并持久化", async () => {
	const res = fakeRes();
	await ctx.routes[0].handler(postReq({ settings: { recentN: 6 } }), res);
	assert.equal(res.status, 200);
	assert.equal(res.body.ok, true);
	assert.equal(res.body.settings.recentN, 6);
	const persisted = JSON.parse(readFileSync(SETTINGS_PATH, "utf8"));
	assert.equal(persisted.recentN, 6);
	// 还原，避免影响后续用例
	const res2 = fakeRes();
	await ctx.routes[0].handler(postReq({ settings: { recentN: DEFAULT_SETTINGS.recentN } }), res2);
	assert.equal(res2.status, 200);
});

test("session/event：subtodo_mark tool/call → 预草稿落账（label→decision.summary，next→detail）", async () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-assemble-s1");
	assert.equal(lineCount("test-assemble-s1"), 0);
	onEvent(session, {
		type: "tool/call",
		data: { turn: 1, step: 1, callId: "mark-1", name: "subtodo_mark", arguments: { label: "装配测试独特结论：折叠机制阈值复核", next: "验证归档" } }
	});
	const grew = await waitFor(() => lineCount("test-assemble-s1") > 0);
	assert.equal(grew, true, "mark 预草稿应落账");
	const entry = readLines("test-assemble-s1").find((l) => l.type === "entry");
	assert.ok(entry, "存在 entry 行");
	assert.equal(entry.sourceMessageId, "mark-1");
	assert.equal(entry.kind, "decision");
	assert.equal(entry.novelty, "new");
	assert.equal(entry.summary, "装配测试独特结论：折叠机制阈值复核");
	assert.ok(entry.detail.includes("下一步承诺"), "next 应进 detail");
	// arguments 为 JSON 字符串（内核真实形状）也落账
	onEvent(session, {
		type: "tool/call",
		data: { turn: 1, step: 2, callId: "mark-str", name: "subtodo_mark", arguments: JSON.stringify({ label: "字符串实参的另一结论：注入预算核验", next: "核验裁剪" }) }
	});
	const grew2 = await waitFor(() => lineCount("test-assemble-s1") > 1);
	assert.equal(grew2, true);
	assert.ok(readLines("test-assemble-s1").some((l) => l.type === "entry" && l.sourceMessageId === "mark-str"));
});

test("session/event：同 callId 重复 mark 不双写（knownFor 去重）", async () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-assemble-s1");
	const before = lineCount("test-assemble-s1");
	onEvent(session, {
		type: "tool/call",
		data: { turn: 1, step: 1, callId: "mark-1", name: "subtodo_mark", arguments: { label: "装配测试独特结论：折叠机制阈值复核", next: "验证归档" } }
	});
	await settle(10);
	assert.equal(lineCount("test-assemble-s1"), before, "同 callId 不重复落账");
});

test("session/event：assistant/message 只做观察旁路，不入结论账本", async () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-assemble-obs");
	onEvent(session, {
		type: "assistant/message",
		data: {
			turn: 1, step: 1,
			message: { id: "am-obs-1", source: { kind: "model" }, content: [{ type: "reasoning", text: "思考过程" }, { type: "text", text: "对外可见的结论正文" }] }
		}
	});
	await settle(10);
	assert.equal(lineCount("test-assemble-obs"), 0, "assistant 原文不再入结论账本（草稿通道已切除）");
	const row = obsOf("test-assemble-obs").find((o) => o.step === 1);
	assert.ok(row, "观察账本仍记录该 step");
	assert.ok(row.reasoningLen > 0, "观察保留 reasoning 长度");
});

test("session/event：自注入（source.plugin=dsh-derive-watcher）不入账防回环", async () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-assemble-self");
	onEvent(session, {
		type: "assistant/message",
		data: { turn: 1, step: 1, message: { id: "am-self-1", source: { kind: "plugin:dsh-derive-watcher", plugin: "dsh-derive-watcher" }, content: [{ type: "text", text: "自己注入的消息不应被总结" }] } }
	});
	await settle(10);
	assert.equal(lineCount("test-assemble-self"), 0, "行数不变");
});

test("心跳：5 个事件触发一次 heartbeat（载荷含队列长度与水位 stepSeq）", async () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const appended = [];
	const session = makeSession("test-assemble-s2", appended);
	for (let i = 1; i <= 5; i++) {
		onEvent(session, {
			type: "assistant/message",
			data: { turn: 1, step: i, message: { id: `am-beat-${i}`, source: { kind: "model" }, content: [{ type: "text", text: "" }] } }
		});
	}
	const beats = appended.filter((a) => a.name === EVT.HEARTBEAT);
	assert.equal(beats.length, 1, `5 事件应发一次心跳，实际 ${beats.length}`);
	assert.equal(typeof beats[0].payload.queueLength, "number");
	assert.ok("watermarkStepSeq" in beats[0].payload);
});

test("session/event：真人 user/message 不抛错（停滞状态归零路径）", () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-assemble-s1");
	onEvent(session, { type: "user/message", data: { turn: 3, step: 0, message: { source: { kind: "user" }, content: "真人输入" } } });
	onEvent(session, { type: "user/message", data: { turn: 3, step: 0, message: { source: { kind: "plugin:other", plugin: "other" }, content: "插件消息不算真人" } } });
});

test("P1-12：turn/end 后 TTL 过期删除会话与心跳（模拟时钟，禁 sleep）", () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const appended = [];
	const session = makeSession("test-ttl-s1", appended);
	for (let i = 1; i <= 5; i++) {
		onEvent(session, { type: "assistant/message", data: { turn: 1, step: i, message: { id: `am-ttl-${i}`, source: { kind: "model" }, content: [{ type: "text", text: "活跃文本" }] } } });
	}
	onEvent(session, { type: "turn/end", data: { turn: 1, reason: "turn-complete" } });
	assert.ok(dispose.getDebugState().sessionCount >= 1, "session 已登记");
	assert.ok(dispose.getDebugState().activityCount >= 1, "活跃度已登记");
	const beatsBefore = dispose.getDebugState().beatCount;
	assert.ok(beatsBefore >= 1, "存在心跳计数");
	dispose.pruneStaleSessions(Date.now() + 10 * 60_000 + 5000);
	assert.equal(dispose.getDebugState().sessionCount, 0, "TTL 过期后 sessionById 已删");
	assert.equal(dispose.getDebugState().activityCount, 0, "TTL 过期后活跃度已删");
	assert.equal(dispose.getDebugState().beatCount, 0, "TTL 过期后心跳已删（不再 append）");
	onEvent(session, { type: "assistant/message", data: { turn: 2, step: 1, message: { id: "am-ttl-live", source: { kind: "model" }, content: [{ type: "text", text: "复活文本" }] } } });
	assert.ok(dispose.getDebugState().sessionCount >= 1, "新事件重新登记 session");
});

test("agent/pre-step：enableInjection=true 时注入组装文本（来源 plugin:dsh-derive-watcher）", async () => {
	const sid = "test-assemble-s3";
	const store = createJourneyStore({ root: tempRoot, emit: () => {}, log: () => {} });
	for (let i = 1; i <= 3; i++) {
		const r = store.appendEntry(sid, {
			turn: 1, step: i, sourceMessageId: `seed-${i}`, kind: "finding",
			summary: `装配注入测试第${i}步的独特结论摘要`, detail: "", artifacts: [], supersedes: [], novelty: "new"
		});
		assert.equal(r.ok, true);
	}
	const [onPreStep] = ctx.handlers.get("agent/pre-step");
	const payload = { agent: { session: { id: sid } }, turn: 1, step: 9, messages: [] };
	const next = async () => ({ kind: "enter", messages: [] });
	const decision = await onPreStep(payload, next);
	assert.equal(decision.kind, "enter");
	assert.equal(decision.messages.length, 1, "注入恰好一条 user/message");
	const injected = decision.messages[0];
	assert.equal(injected.source?.kind, "plugin:dsh-derive-watcher");
	assert.equal(injected.source?.plugin, "dsh-derive-watcher");
	assert.equal(injected.source?.form, "latest", "旅程注入须声明 form=latest（dsh-proactive-compaction 规范）");
	const text = injected.content?.[0]?.text ?? "";
	assert.ok(text.includes("j_0001"), "含早前结论");
	assert.ok(!text.includes("seed-3") || !text.includes("第3步"), "排除最近步的结论不注入");
});

test("agent/pre-step：空账本会话 → 透传不注入（无内容可注入）", async () => {
	const [onPreStep] = ctx.handlers.get("agent/pre-step");
	const payload = { agent: { session: { id: "test-assemble-empty" } }, turn: 1, step: 1, messages: [] };
	const next = async () => ({ kind: "enter", messages: [{ role: "user", content: "existing" }] });
	const decision = await onPreStep(payload, next);
	assert.equal(decision.messages.length, 1, "无账本内容时保持原样");
});

test("agent/pre-step：账本非空但过滤后四区全空 → 不注入纯表头（回归：首次 mark 空注入）", async () => {
	const sid = "test-assemble-header-only";
	const store = createJourneyStore({ root: tempRoot, emit: () => {}, log: () => {} });
	// 模拟首次 subtodo_mark 落账：kind=decision、step=1，非 plan/hypothesis → 不进目标区。
	const r = store.appendEntry(sid, {
		turn: 1, step: 1, sourceMessageId: "first-mark", kind: "decision",
		summary: "完成首次打点：定位注入触发链", detail: "下一步承诺：验证空表头", artifacts: [], supersedes: [], novelty: "new"
	});
	assert.equal(r.ok, true);
	const [onPreStep] = ctx.handlers.get("agent/pre-step");
	const next = async () => ({ kind: "enter", messages: [{ role: "user", content: "existing" }] });
	// currentStep=1，excludeRecentSteps=2 → step=1 落在排除窗口内，四区全空。
	const decision = await onPreStep(
		{ agent: { session: { id: sid } }, turn: 1, step: 1, messages: [] }, next
	);
	assert.equal(decision.messages.length, 1, "纯表头不得注入");
	assert.equal(decision.messages[0].content, "existing", "原样透传，无插件文本");
});

test("agent/pre-step：同一账本在 step 移出排除窗口后恢复注入（注入水位未被空注入推进）", async () => {
	const sid = "test-assemble-header-only";
	const [onPreStep] = ctx.handlers.get("agent/pre-step");
	const textOf = async (step) => {
		const decision = await onPreStep(
			{ agent: { session: { id: sid } }, turn: 1, step, messages: [] },
			async () => ({ kind: "enter", messages: [] })
		);
		return decision.messages.map((m) => m.content?.[0]?.text ?? "").join("\n");
	};
	// 上一次 step=1 的空注入不应推进水位；step=4 时 step=1 已移出排除窗口。
	const injected = await textOf(4);
	assert.ok(injected.includes("first-mark") || injected.includes("完成首次打点"), "移出窗口后应注入该 mark 结论");
	assert.ok(injected.includes("【语义旅程"), "注入内容含正式表头");
});

test("P2-21②：enableInjection=false 封住投递通道（含警示，不注入任何插件文本）", async () => {
	let res = fakeRes();
	await ctx.routes[0].handler(postReq({
		settings: { enableInjection: false, enableStall2Deny: false, enableStall2SoftCut: false }
	}), res);
	assert.equal(res.status, 200);
	const [onPreStep] = ctx.handlers.get("agent/pre-step");
	const payload = { agent: { session: { id: "test-assemble-s3" } }, turn: 3, step: 1, messages: [] };
	const next = async () => ({ kind: "enter", messages: [{ role: "user", content: "existing" }] });
	const decision = await onPreStep(payload, next);
	assert.equal(decision.messages.length, 1, "enableInjection=false 时不追加任何插件文本（含警示）");
	assert.equal(decision.messages[0].content, "existing", "原样透传");
	res = fakeRes();
	await ctx.routes[0].handler(postReq({ settings: { enableInjection: true } }), res);
	assert.equal(res.status, 200);
});

test("agent/pre-step：decision.kind=reject 时不追加注入", async () => {
	const [onPreStep] = ctx.handlers.get("agent/pre-step");
	const payload = { agent: { session: { id: "test-assemble-s3" } }, turn: 2, step: 2, messages: [] };
	const next = async () => ({ kind: "reject", reason: "governor 阻断" });
	const decision = await onPreStep(payload, next);
	assert.equal(decision.kind, "reject");
	assert.equal(decision.messages, undefined);
});

test("P1-13：会话首事件触发一次性重启补扫（按观察水位，幂等）", async () => {
	const sid = "test-backfill-s1";
	const store = createJourneyStore({ root: tempRoot, emit: () => {}, log: () => {} });
	store.saveObservationWatermark(sid, { lastStepSeq: 1 });
	const events = [
		{ type: "assistant/message", data: { turn: 1, step: 1, message: { id: "bf-1", source: { kind: "model" }, content: [{ type: "reasoning", text: "思考1" }, { type: "text", text: "结论1" }] } } },
		{ type: "assistant/message", data: { turn: 1, step: 2, message: { id: "bf-2", source: { kind: "model" }, content: [{ type: "reasoning", text: "思考2" }] } } },
		{ type: "assistant/message", data: { turn: 1, step: 3, message: { id: "bf-3", source: { kind: "model" }, content: [{ type: "reasoning", text: "思考3" }, { type: "text", text: "结论3" }] } } },
		{ type: "assistant/message", data: { turn: 1, step: 4, message: { id: "bf-4", source: { kind: "model" }, content: [{ type: "text", text: "" }] } } }
	];
	const ctx2 = makeCtx({ sessionQuery: { listEvents: () => events } });
	const dispose2 = apply(ctx2, undefined);
	const [onEvent2] = ctx2.handlers.get("session/event");
	onEvent2({ id: sid, append: () => true }, { type: "turn/end", data: { turn: 1, reason: "done" } });
	await waitFor(() => store.readObservations(sid).length > 0);
	const obs = store.readObservations(sid);
	const obsSteps = obs.map((o) => o.step).sort((a, b) => a - b);
	assert.deepEqual(obsSteps, [2, 3], "按观察水位补扫只补 step>1 的观察，空文本不入");
	const before2 = obs.length;
	onEvent2({ id: sid, append: () => true }, { type: "turn/end", data: { turn: 2, reason: "done" } });
	await settle();
	assert.equal(store.readObservations(sid).length, before2, "补扫幂等：二次触发不重复");
	dispose2();
});

test("P1-13：重启补扫 subtodo_mark（按 text 水位跳过已处理 step，幂等）", async () => {
	const sid = "test-backfill-mark";
	const store = createJourneyStore({ root: tempRoot, emit: () => {}, log: () => {} });
	store.saveWatermark(sid, { lastMessageId: "x", lastStepSeq: 1 }, "text");
	const markEvents = [
		{ type: "tool/call", data: { turn: 1, step: 1, callId: "bf-mark-1", name: "subtodo_mark", arguments: { label: "水位内应跳过的结论" } } },
		{ type: "tool/call", data: { turn: 1, step: 2, callId: "bf-mark-2", name: "subtodo_mark", arguments: JSON.stringify({ label: "补扫结论二：复核归档" }) } },
		{ type: "tool/call", data: { turn: 1, step: 3, callId: "bf-mark-3", name: "subtodo_mark", arguments: JSON.stringify({ label: "补扫结论三：核验注入" }) } }
	];
	const ctx2 = makeCtx({ sessionQuery: { listEvents: () => markEvents } });
	const dispose2 = apply(ctx2, undefined);
	const [onEvent2] = ctx2.handlers.get("session/event");
	onEvent2({ id: sid, append: () => true }, { type: "turn/end", data: { turn: 1, reason: "done" } });
	const ok = await waitFor(() => store.readEntries(sid).length >= 2);
	assert.equal(ok, true, "补扫应落 step2/3 两条 mark");
	const ids = store.readEntries(sid).map((e) => e.sourceMessageId).sort();
	assert.deepEqual(ids, ["bf-mark-2", "bf-mark-3"], "step1 被 text 水位跳过，只补 step2/3");
	const before = store.readEntries(sid).length;
	onEvent2({ id: sid, append: () => true }, { type: "turn/end", data: { turn: 2, reason: "done" } });
	await settle();
	assert.equal(store.readEntries(sid).length, before, "补扫幂等：二次触发不重复");
	dispose2();
});

test("enableSubtodoSemantic=false：mark 不入结论队列（观察照旧）", async () => {
	let res = fakeRes();
	await ctx.routes[0].handler(postReq({ settings: { enableSubtodoSemantic: false } }), res);
	assert.equal(res.status, 200);
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-assemble-semoff");
	onEvent(session, { type: "tool/call", data: { turn: 1, step: 1, callId: "semoff-1", name: "subtodo_mark", arguments: { label: "开关关闭后不应落账的结论" } } });
	await settle(10);
	assert.equal(lineCount("test-assemble-semoff"), 0, "关闭后 mark 不入结论账本");
	res = fakeRes();
	await ctx.routes[0].handler(postReq({ settings: { enableSubtodoSemantic: true } }), res);
	assert.equal(res.status, 200);
});

test("reasoning-only step：v0.5.0 两路都不入队（休眠），观察照旧", async () => {
	const [onEvent] = ctx.handlers.get("session/event");
	const session = makeSession("test-rs-dormant");
	const before = dispose.getDebugState().summaryEnqueued;
	onEvent(session, {
		type: "assistant/message",
		data: { turn: 1, step: 1, message: { id: "am-rs-d", source: { kind: "model" }, content: [{ type: "reasoning", text: "我在权衡两个方案，先假设 A 可行" }] } }
	});
	await settle(6);
	const after = dispose.getDebugState().summaryEnqueued;
	assert.equal(after.text, before.text, "reasoning-only 不入 text 队列");
	assert.equal(after.reasoning, before.reasoning, "v0.5.0 reasoning 通道休眠，不入 reasoning 队列");
	const row = obsOf("test-rs-dormant").find((o) => o.step === 1);
	assert.ok(row, "纯 reasoning step 仍写一条观察");
	assert.equal(row.hasText, false);
	assert.ok(row.reasoningLen > 0, "观察只存 reasoning 长度");
	assert.ok(!JSON.stringify(row).includes("权衡两个方案"), "观察账本不得含 reasoning 原文");
});

test("e2e：3 条语义重复 mark → stall level 1（默认 t1=2）", async () => {
	// 自检恒判与首条语义重复 → 第 2/3 条 mark 计 semantic stall，达 t1=2 升 level 1。
	const duplicateLlm = {
		stream: async function* () {
			yield { type: "text-delta", index: 0, text: JSON.stringify({ novelty: "duplicate", duplicate_of: "j_0001" }) };
		}
	};
	const ctxE = makeCtx({}, duplicateLlm);
	const disposeE = apply(ctxE, undefined);
	const [onEventE] = ctxE.handlers.get("session/event");
	const appended = [];
	const session = makeSession("test-assemble-e2e", appended);
	const labels = [
		"端到端停滞结论甲：复核归档阈值",
		"端到端停滞结论乙：重写注入预算",
		"端到端停滞结论丙：调整折叠窗口"
	];
	for (let i = 0; i < 3; i++) {
		onEventE(session, { type: "tool/call", data: { turn: 1, step: i + 1, callId: `e2e-${i + 1}`, name: "subtodo_mark", arguments: { label: labels[i] } } });
		await settle(6);
	}
	const ok = await waitFor(() => appended.some((a) => a.name === EVT.STALL && a.payload.level === 1));
	assert.equal(ok, true, "3 条 mark（1 new + 2 语义重复）后必须出现 stall level 1");
	const stall = appended.find((a) => a.name === EVT.STALL && a.payload.level === 1);
	assert.equal(stall.payload.stallCount, 2, "默认 t1=2，第二条语义重复即升级");
	disposeE();
});