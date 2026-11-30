/**
 * P1 summarizer 单测（mock LLM，v0.5.0 mark 驱动）：
 * 唯一语义源是 subtodo_mark 预草稿（drafts 数组）——草稿 LLM 通道已切除，
 * 保留的 LLM 通路只有 mark 级新颖性自检（schema-selfcheck）。
 * 覆盖：预草稿落账/合法空/非法条目过滤/入队拒绝与去重/词法与语义判重/
 * 自检畸形重试与 fail-open/队列上限/降级节流/熔断/并发闸/水位/双通道隔离（§5.1/§7.3）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createSummarizer, QUEUE_CAP, DEFAULT_TIMEOUT_MS,
	parseJsonObject, normalizeDrafts, makeLlmCall
} from "../lib/summarizer.js";
import { createJourneyStore } from "../lib/journey-store.js";
import { EVT } from "../lib/events.js";
import { DEFAULT_SETTINGS } from "../lib/settings.js";

/** mark 预草稿条目（index.js 从 label/next 构造的同形）。 */
const markDraft = (summary, kind = "decision") =>
	({ kind, summary, detail: "", artifacts: [], supersedes: [], confidence: null });
/** text 通道 mark 任务。 */
const markJob = (messageId, step, summary, extra = {}) =>
	({ sourceKind: "text", messageId, turn: 1, step, drafts: [markDraft(summary)], ...extra });

function harness(callLlm, settingsOverrides = {}, now = Date.now) {
	const root = mkdtempSync(join(tmpdir(), "dsw-sum-"));
	const events = [];
	const store = createJourneyStore({ root, emit: (n, p) => events.push({ n, p }), log: () => {} });
	let settings = { ...DEFAULT_SETTINGS, ...settingsOverrides };
	const gaps = [];
	const summarized = [];
	const summarizer = createSummarizer({
		store, emit: (n, p) => events.push({ n, p }), log: () => {},
		getSettings: () => settings, callLlm, now,
		onSummarized: (sid, info) => summarized.push({ sid, ...info }),
		onGap: (sid, meta) => gaps.push({ sid, ...meta })
	});
	return {
		root, store, events, summarizer, gaps, summarized,
		setSettings: (s) => { settings = { ...settings, ...s }; },
		cleanup: () => rmSync(root, { recursive: true, force: true })
	};
}

const settle = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const awaitDrain = async (h, processed, tries = 200) => {
	for (let i = 0; i < tries && h.summarizer.stats().processed < processed; i++) await settle(1);
};
/** 造一条本通道种子 entry（让 candidates 非空，从而触发 selfcheck）。 */
const seed = (h, sid, summary, channel = "text", kind = "finding") =>
	h.store.appendEntry(sid, { turn: 0, step: 0, kind, summary, novelty: "new" }, channel);

test("常量：QUEUE_CAP=8、DEFAULT_TIMEOUT_MS=30000", () => {
	assert.equal(QUEUE_CAP, 8);
	assert.equal(DEFAULT_TIMEOUT_MS, 30000);
});

test("parseJsonObject：围栏、噪声、括号一次修复", () => {
	assert.deepEqual(parseJsonObject('```json\n{"entries":[]}\n```'), { entries: [] });
	assert.equal(parseJsonObject("垃圾文本"), null);
	// 缺右大括号 → 括号配对修复一次成功
	assert.deepEqual(
		parseJsonObject('{"entries":[{"kind":"finding","summary":"括号修复"}]'),
		{ entries: [{ kind: "finding", summary: "括号修复" }] }
	);
});

test("normalizeDrafts：非法条目丢弃 + detail/artifacts/supersedes/confidence 归一", () => {
	const out = normalizeDrafts([
		{ kind: "decision", summary: " 有效结论 ", detail: 42, artifacts: ["a", 1], supersedes: ["j_0001", 2], confidence: 1.5 },
		{ kind: "finding", summary: "另一条", confidence: 0.5 },
		{ kind: "bogus", summary: "x" },          // 非法 kind
		{ kind: "finding", summary: "   " },      // 空 summary
		null,                                      // 非对象
		"字符串"                                   // 非对象
	], "text");
	assert.equal(out.length, 2);
	assert.deepEqual(out[0], {
		kind: "decision", summary: "有效结论", detail: "",
		artifacts: ["a"], supersedes: ["j_0001"], confidence: null // 1.5 越界 → null
	});
	assert.equal(out[1].confidence, 0.5, "合法 confidence 保留");
	assert.equal(out[1].detail, "");
	// reasoning 通道只认 REASONING_KINDS
	const r = normalizeDrafts([
		{ kind: "r-decision", summary: "推理决定" },
		{ kind: "decision", summary: "正式决定" } // text kind 在 reasoning 通道被丢弃
	], "reasoning");
	assert.equal(r.length, 1);
	assert.equal(r[0].kind, "r-decision");
	// 非数组 → 空
	assert.deepEqual(normalizeDrafts("x"), []);
	assert.deepEqual(normalizeDrafts(null), []);
});

test("预草稿直接落账：无候选不调 LLM，new + 水位 + onSummarized", async () => {
	let callCount = 0;
	const h = harness(async () => { callCount += 1; return '{"novelty":"new","duplicate_of":null}'; });
	try {
		const q = h.summarizer.enqueue("s1", markJob("m1", 1, "mark 预草稿直接落账的独特结论"));
		assert.equal(q.queued, true);
		await h.summarizer.flush();
		assert.equal(callCount, 0, "无候选窗口时不应调用任何 LLM（草稿通道已切除）");
		const entries = h.store.readEntries("s1");
		assert.equal(entries.length, 1);
		assert.equal(entries[0].kind, "decision");
		assert.equal(entries[0].novelty, "new");
		assert.equal(entries[0].sourceMessageId, "m1");
		assert.equal(h.store.loadWatermark("s1").lastMessageId, "m1");
		assert.equal(h.store.loadWatermark("s1").lastStepSeq, 1);
		assert.equal(h.summarizer.stats().processed, 1);
		assert.equal(h.summarized.length, 1);
		assert.equal(h.summarized[0].messageId, "m1");
	} finally { h.cleanup(); }
});

test("合法空 drafts：推进水位、不记 gap、不降级、无回调、不调 LLM", async () => {
	let callCount = 0;
	const h = harness(async () => { callCount += 1; return '{"novelty":"new"}'; });
	try {
		h.summarizer.enqueue("s1", { sourceKind: "text", messageId: "m1", turn: 1, step: 1, drafts: [] });
		await h.summarizer.flush();
		assert.equal(callCount, 0);
		assert.equal(h.summarizer.stats().degraded, 0);
		assert.equal(h.gaps.length, 0);
		assert.ok(!h.events.some((e) => e.n === EVT.SUMMARIZER_DEGRADED));
		assert.equal(h.store.readEntries("s1").length, 0);
		const wm = h.store.loadWatermark("s1");
		assert.equal(wm.lastMessageId, "m1");
		assert.equal(wm.lastStepSeq, 1);
		assert.equal(h.summarized.length, 0, "合法空不触发 onSummarized");
	} finally { h.cleanup(); }
});

test("非法 drafts 全被过滤 → 等价合法空：推水位、无 entry、无 gap", async () => {
	const h = harness(async () => '{"novelty":"new"}');
	try {
		h.summarizer.enqueue("s1", {
			sourceKind: "text", messageId: "m1", turn: 1, step: 1,
			drafts: [{ kind: "bogus", summary: "x" }, { kind: "decision", summary: "  " }, null, { kind: "decision" }]
		});
		await h.summarizer.flush();
		assert.equal(h.store.readEntries("s1").length, 0);
		assert.equal(h.store.loadWatermark("s1").lastStepSeq, 1);
		assert.equal(h.summarizer.stats().degraded, 0);
		assert.equal(h.summarized.length, 0);
	} finally { h.cleanup(); }
});

test("入队拒绝：sourceKind 缺失/非法、drafts 缺失/非数组；messageId 去重", () => {
	const h = harness(async () => '{"novelty":"new"}');
	try {
		const missing = h.summarizer.enqueue("s1", { messageId: "m1", turn: 1, step: 1, drafts: [markDraft("x")] });
		assert.equal(missing.queued, false);
		assert.ok(missing.reason.includes("sourceKind"));
		assert.equal(h.summarizer.enqueue("s1", { sourceKind: "bogus", messageId: "m2", drafts: [markDraft("x")] }).queued, false);
		// 草稿通道已切除：只带 text 字段、无 drafts → 拒入
		const noDrafts = h.summarizer.enqueue("s1", { sourceKind: "text", messageId: "m3", turn: 1, step: 1, text: "助手原文" });
		assert.equal(noDrafts.queued, false);
		assert.ok(noDrafts.reason.includes("drafts"));
		assert.equal(h.summarizer.enqueue("s1", { sourceKind: "text", messageId: "m4", drafts: "不是数组" }).queued, false);
		assert.equal(h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: "rm1", drafts: "不是数组" }).queued, false);
		// messageId 去重
		assert.equal(h.summarizer.enqueue("s1", markJob("m5", 1, "去重结论")).queued, true);
		const dup = h.summarizer.enqueue("s1", markJob("m5", 2, "去重结论"));
		assert.equal(dup.queued, false);
		assert.ok(dup.reason.includes("去重"));
		assert.equal(h.summarizer.stats().enqueued, 1);
	} finally { h.cleanup(); }
});

test("P2-21①：messageId 缺失的入队其 evict 键与 add 键同构（无 null 残留 seen）", async () => {
	let release;
	const gate = new Promise((r) => { release = r; });
	const h = harness(async () => { await gate; return '{"novelty":"new","duplicate_of":null}'; });
	try {
		seed(h, "s1", "同构场景种子结论供自检候选");
		// step=1 立即进 in-flight（pump 同步启动），队列可容 8：第 10 条挤掉队首（step=2）。
		// 全部无 messageId → 键退化为 turn/step；evict 键与 add 键同构，被挤掉者可重新入队。
		for (let i = 1; i <= 10; i++) h.summarizer.enqueue("s1", { sourceKind: "text", turn: 1, step: i, drafts: [markDraft(`同构场景第${i}号结论`)] });
		assert.equal(h.summarizer.stats().dropped, 1, "第 10 条入队挤掉队首的 turn/step=1/2");
		const again = h.summarizer.enqueue("s1", { sourceKind: "text", turn: 1, step: 2, drafts: [markDraft("重新投递被挤掉的消息")] });
		assert.equal(again.queued, true, "被挤掉的 turn/step 键可重新入队（seen 已随 evict 清干净）");
	} finally { release?.(); await h.summarizer.flush(); h.cleanup(); }
});

test("词法重复：同文判 duplicate（semantic_duplicate=false, duplicate_of 指向首条），不调 LLM", async () => {
	let call = 0;
	const h = harness(async () => { call += 1; return '{"novelty":"new"}'; });
	try {
		h.summarizer.enqueue("s1", markJob("m1", 1, "数据库连接池耗尽导致请求堆积"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "数据库连接池耗尽导致请求堆积"));
		await awaitDrain(h, 2);
		const entries = h.store.readEntries("s1");
		assert.equal(entries[1].novelty, "duplicate");
		assert.equal(entries[1].semantic_duplicate, false);
		assert.equal(entries[1].duplicate_of, entries[0].id);
		assert.equal(call, 0, "首条无候选、次条词法命中短路，均不调 LLM");
	} finally { h.cleanup(); }
});

test("语义重复（schema-selfcheck）：词法未命中 + selfcheck 命中 → duplicate(semantic_duplicate=true)", async () => {
	const h = harness(async ({ purpose }) => {
		assert.ok(String(purpose).includes("selfcheck"), "只应走自检通路");
		return '{"novelty":"duplicate","duplicate_of":"j_0001"}';
	});
	try {
		// 两条 draft 零 3-gram 重叠，否则词法层先命中、selfcheck 永不触发
		h.summarizer.enqueue("s1", markJob("m1", 1, "前端路由守卫死循环导致页面白屏"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "改写后的同义结论：首屏渲染管线异常"));
		await awaitDrain(h, 2);
		const entries = h.store.readEntries("s1");
		assert.equal(entries[1].novelty, "duplicate");
		assert.equal(entries[1].semantic_duplicate, true);
		assert.equal(entries[1].duplicate_of, "j_0001");
	} finally { h.cleanup(); }
});

test("semantic-only 模式跳过词法层——同文也走 selfcheck 且可判语义重复", async () => {
	let selfcheckCalls = 0;
	const h = harness(async ({ purpose }) => {
		if (String(purpose).includes("selfcheck")) { selfcheckCalls += 1; return '{"novelty":"duplicate","duplicate_of":"j_0001"}'; }
		return '{"novelty":"new"}';
	}, { noveltyMode: "semantic-only" });
	try {
		h.summarizer.enqueue("s1", markJob("m1", 1, "数据库连接池耗尽导致请求堆积"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "数据库连接池耗尽导致请求堆积"));
		await awaitDrain(h, 2);
		const entries = h.store.readEntries("s1");
		assert.equal(entries[1].novelty, "duplicate");
		assert.equal(entries[1].semantic_duplicate, true, "词法层被跳过，语义判定生效");
		assert.equal(entries[1].duplicate_of, "j_0001");
		assert.equal(selfcheckCalls, 1, "semantic-only 下词法命中文本也会调 selfcheck");
	} finally { h.cleanup(); }
});

test("semantic-only 模式 selfcheck 判 new → 词法相同文本也落 new", async () => {
	const h = harness(async ({ purpose }) => {
		if (String(purpose).includes("selfcheck")) return '{"novelty":"new","duplicate_of":null}';
		return '{"novelty":"new"}';
	}, { noveltyMode: "semantic-only" });
	try {
		h.summarizer.enqueue("s1", markJob("m1", 1, "数据库连接池耗尽导致请求堆积"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "数据库连接池耗尽导致请求堆积"));
		await awaitDrain(h, 2);
		const entries = h.store.readEntries("s1");
		assert.equal(entries[1].novelty, "new", "词法层被跳过，以语义判定为准");
		assert.equal(entries[1].semantic_duplicate, false);
	} finally { h.cleanup(); }
});

test("lexicalThreshold 设置生效——低阈值参数传入不抛错、同文判重", async () => {
	const h = harness(async () => '{"novelty":"new"}', { lexicalThreshold: 0.2 });
	try {
		h.summarizer.enqueue("s1", markJob("m1", 1, "读取配置文件失败因为路径不存在"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "读取配置文件失败因为路径不存在"));
		await awaitDrain(h, 2);
		const entries = h.store.readEntries("s1");
		assert.equal(entries[1].novelty, "duplicate");
		assert.equal(entries[1].semantic_duplicate, false);
	} finally { h.cleanup(); }
});

test("自检畸形重试 1 次后成功：stats.retried=1", async () => {
	let call = 0;
	const h = harness(async () => (++call === 1 ? "完全不是 JSON" : '{"novelty":"new","duplicate_of":null}'));
	try {
		seed(h, "s1", "重试场景种子结论");
		h.summarizer.enqueue("s1", markJob("m1", 1, "重试后成功的新结论"));
		await awaitDrain(h, 1);
		assert.equal(h.summarizer.stats().retried, 1);
		assert.equal(h.summarizer.stats().processed, 1);
		const entries = h.store.readEntries("s1");
		assert.equal(entries.length, 2);
		assert.equal(entries[1].novelty, "new");
	} finally { h.cleanup(); }
});

test("自检两次畸形 → fail-open 按 new 落账：selfcheckSkipped=1、推水位、不记 gap", async () => {
	const h = harness(async () => "仍然不是 JSON");
	try {
		seed(h, "s1", "fail-open 场景种子结论");
		h.summarizer.enqueue("s1", markJob("m1", 1, "自检不可用仍落账的新结论"));
		await h.summarizer.flush();
		assert.equal(h.summarizer.stats().selfcheckSkipped, 1);
		assert.equal(h.summarizer.stats().retried, 1);
		assert.equal(h.summarizer.stats().degraded, 0, "fail-open 不降级");
		assert.equal(h.summarizer.stats().processed, 1);
		const entries = h.store.readEntries("s1");
		assert.equal(entries.length, 2);
		assert.equal(entries[1].novelty, "new", "自检不可用按 new 处理");
		assert.equal(h.store.loadWatermark("s1").lastMessageId, "m1");
		assert.equal(h.store.loadWatermark("s1").lastStepSeq, 1);
		assert.equal(h.gaps.length, 0);
		assert.ok(!h.store.readAllLines("s1").some((l) => l.type === "gap"), "fail-open 不记 gap");
		assert.ok(!h.events.some((e) => e.n === EVT.SUMMARIZER_DEGRADED));
	} finally { h.cleanup(); }
});

test("队列上限 8：溢出丢最旧 + gap(overflow) + 事件；其余照常处理", async () => {
	let release;
	const gate = new Promise((r) => { release = r; });
	const h = harness(async () => { await gate; return '{"novelty":"new","duplicate_of":null}'; });
	try {
		seed(h, "s1", "溢出场景种子结论");
		for (let i = 1; i <= 10; i++) h.summarizer.enqueue("s1", markJob(`m${i}`, i, `溢出场景第${i}号独立结论`));
		assert.equal(h.summarizer.stats().dropped, 1, "第 10 条入队时应挤掉最旧的 m2");
		assert.equal(h.summarizer.stats().queued, 8);
		assert.ok(h.events.some((e) => e.n === EVT.SUMMARIZER_DEGRADED && String(e.p.suppressReason).includes("队列溢出")));
		const lines = h.store.readAllLines("s1");
		assert.equal(lines[lines.length - 1].type, "gap");
		assert.equal(lines[lines.length - 1].grade, "overflow", "溢出 gap 必须带 grade，timeline 才能按同类合并");
		release();
		await awaitDrain(h, 9);
		assert.equal(h.summarizer.stats().processed, 9);
		assert.equal(h.store.readEntries("s1").length, 10, "种子 1 + 处理 9");
		assert.equal(h.store.loadWatermark("s1").lastMessageId, "m10");
		assert.equal(h.store.loadWatermark("s1").lastStepSeq, 10);
	} finally { release?.(); await h.summarizer.flush(); h.cleanup(); }
});

test("降级事件节流：同会话同通道同 grade 60s 内只发首条，下一条事件携带被抑制数", async () => {
	let clock = 1_000_000;
	let release;
	const gate = new Promise((r) => { release = r; });
	const h = harness(async () => { await gate; return '{"novelty":"new"}'; }, {}, () => clock);
	try {
		seed(h, "s1", "节流场景种子结论");
		// 12 条入队：m1 in-flight，队列容 8，m10/m11/m12 各挤掉一条 → 3 次溢出降级
		for (let i = 1; i <= 12; i++) h.summarizer.enqueue("s1", markJob(`m${i}`, i, `节流场景第${i}号独立结论`));
		assert.equal(h.summarizer.stats().dropped, 3);
		assert.equal(h.store.readAllLines("s1").filter((l) => l.type === "gap").length, 3, "gap 逐条落盘，计数不失真");
		const first = h.events.filter((e) => e.n === EVT.SUMMARIZER_DEGRADED);
		assert.equal(first.length, 1, "60s 窗口内只发首条事件");
		assert.equal(first[0].p.suppressedCount, undefined, "首条不带抑制数");
		clock += 60_001;
		h.summarizer.enqueue("s1", markJob("m13", 13, "节流场景第13号独立结论"));
		const after = h.events.filter((e) => e.n === EVT.SUMMARIZER_DEGRADED);
		assert.equal(after.length, 2, "窗口过后放行一条");
		assert.equal(after[1].p.suppressedCount, 2, "被抑制的 2 条随下一条事件带出");
	} finally { release?.(); await h.summarizer.flush(); h.cleanup(); }
});

test("P2-22 熔断：连续 3 次降级后冷却期内短路（不再打 LLM），冷却后放行试探", async () => {
	let callLlmCount = 0;
	let clock = 0;
	const h = harness(async () => { callLlmCount += 1; throw new Error("llm down"); }, {}, () => clock);
	try {
		seed(h, "s1", "熔断场景初始种子记录");
		const labels = ["甲", "乙", "丙"];
		for (let i = 0; i < 3; i++) {
			h.summarizer.enqueue("s1", markJob(`m${i + 1}`, i + 1, `熔断场景独立结论${labels[i]}`));
			await settle(4);
		}
		assert.equal(callLlmCount, 3, "前三次仍打 LLM（熔断前）");
		assert.equal(h.summarizer.stats().degraded, 3);
		// 冷却期内短路：不再打 LLM，直接 degrade
		h.summarizer.enqueue("s1", markJob("m4", 4, "熔断场景独立结论丁"));
		await settle(4);
		assert.equal(callLlmCount, 3, "熔断冷却期内不应再打 LLM");
		// 推进时钟越过冷却期 → 放行一次试探
		clock += 60_001;
		h.summarizer.enqueue("s1", markJob("m5", 5, "熔断场景独立结论戊"));
		await settle(4);
		assert.equal(callLlmCount, 4, "冷却期后应放行一次试探（重新打 LLM）");
	} finally { h.cleanup(); }
});

test("并发闸默认 1：两个任务串行", async () => {
	let inFlight = 0, maxInFlight = 0;
	const h = harness(async () => {
		inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
		await settle(2);
		inFlight--;
		return '{"novelty":"new","duplicate_of":null}';
	});
	try {
		seed(h, "s1", "并发串行种子结论");
		h.summarizer.enqueue("s1", markJob("m1", 1, "并发串行结论甲"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "并发串行结论乙"));
		await awaitDrain(h, 2);
		assert.equal(maxInFlight, 1);
		assert.equal(h.store.readEntries("s1").length, 3);
	} finally { h.cleanup(); }
});

test("并发闸 maxConcurrency=2：两个任务并行", async () => {
	let inFlight = 0, maxInFlight = 0;
	const h = harness(async () => {
		inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
		await settle(2);
		inFlight--;
		return '{"novelty":"new","duplicate_of":null}';
	});
	h.setSettings({ maxConcurrency: 2 });
	try {
		seed(h, "s1", "并发并行种子结论");
		h.summarizer.enqueue("s1", markJob("m1", 1, "并发并行结论甲"));
		h.summarizer.enqueue("s1", markJob("m2", 2, "并发并行结论乙"));
		await awaitDrain(h, 2);
		assert.equal(maxInFlight, 2);
	} finally { h.cleanup(); }
});

// ───────────────────────── makeLlmCall（保留的 LLM 通路，逐字回归）─────────────────────────

test("makeLlmCall：llm 缺失/异常 → null（fail-open）", async () => {
	const c1 = makeLlmCall({ llm: null, provider: "", model: "", source: { kind: "plugin:dsh-derive-watcher", plugin: "dsh-derive-watcher" } });
	assert.equal(await c1({ prompt: "x" }), null);
	const c2 = makeLlmCall({ llm: { stream: () => { throw new Error("boom"); } }, provider: "", model: "", source: null });
	assert.equal(await c2({ prompt: "x" }), null);
});

test("makeLlmCall：超时中止返回 null", async () => {
	const never = { stream: () => ({ [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) }; } }) };
	const c = makeLlmCall({ llm: never, provider: "", model: "", source: null });
	const t0 = Date.now();
	assert.equal(await c({ prompt: "x", timeoutMs: 20 }), null);
	assert.ok(Date.now() - t0 < 2000, "应在超时后立即返回而非等待 30s");
});

test("makeLlmCall：flash 钉定（provider/model 留空传 undefined）+ text 块组装", async () => {
	let captured = null;
	const fakeLlm = {
		stream: (opts) => {
			captured = opts;
			return (async function* () {
				yield { type: "text-delta", index: 0, text: "你好" };
				yield { type: "text-delta", index: 0, text: "世界" };
			})();
		}
	};
	const c = makeLlmCall({ llm: fakeLlm, provider: "", model: "", source: { kind: "plugin:dsh-derive-watcher", plugin: "dsh-derive-watcher" } });
	const out = await c({ system: "sys", prompt: "p", sessionId: "s1", purpose: "semantic-watcher/draft" });
	assert.equal(out, "你好世界"); // BlockAssembler 合并相邻 text-delta 为单块
	assert.equal(captured.provider, undefined);
	assert.equal(captured.model, undefined);
	assert.equal(captured.sessionId, "s1");
	assert.equal(captured.purpose, "semantic-watcher/draft");
	assert.equal(captured.signal instanceof AbortSignal, true);
});

test("makeLlmCall：per-call provider/model 覆盖闭包设置；finish/error 终块 failure 透 onMeta", async () => {
	// 事故回归：settings 留空 + 消息不带 source 时内核 registration(undefined) 抛 NO_ADAPTER，
	// 以 finish/error 终块返回而不抛异常；修复后路由取自 msg.source 且失败真因必须留证。
	let captured = null;
	let metas = null;
	const fakeLlm = {
		stream: (opts) => {
			captured = opts;
			return (async function* () {
				yield { type: "finish", reason: { kind: "error", failure: { code: "NO_ADAPTER", message: 'no adapter registered for provider "undefined"' } } };
			})();
		}
	};
	const c = makeLlmCall({ llm: fakeLlm, provider: "", model: "", source: null, onMeta: (m) => { metas = m; } });
	const out = await c({ prompt: "p", provider: "trae", model: "Doubao-Seed-Evolving" });
	assert.equal(out, null, "错误终块无文本 → null（由包装层按 meta 翻译真因，而非误诊 JSON 畸形）");
	assert.equal(captured.provider, "trae", "per-call provider 必须覆盖闭包空设置");
	assert.equal(captured.model, "Doubao-Seed-Evolving");
	assert.equal(metas.failureCode, "NO_ADAPTER");
	assert.ok(String(metas.failureMessage).includes("no adapter registered"), `failure.message=${metas.failureMessage}`);
	assert.equal(metas.finishKind, "error");
});

test("P2-22 makeLlmCall：finish/usage 埋点 + onMeta 透出截断证据", async () => {
	let metas = null;
	let captured = null;
	const fakeLlm = {
		stream: (opts) => {
			captured = opts;
			return (async function* () {
				yield { type: "text-delta", index: 0, text: "部分输出" };
				yield { type: "usage", outputTokens: 512 };
				yield { type: "finish", reason: { kind: "max-tokens" } };
			})();
		}
	};
	const c = makeLlmCall({ llm: fakeLlm, provider: "", model: "", source: null, onMeta: (m) => { metas = m; } });
	const out = await c({ prompt: "p", sessionId: "s1" });
	assert.equal(out, "部分输出");
	assert.ok(metas, "onMeta 应在 finally 透出");
	assert.equal(metas.finishKind, "max-tokens");
	assert.equal(metas.outputTokens, 512);
	assert.equal(metas.truncationSuspect, true);
	assert.ok(Number.isFinite(metas.elapsedMs));
	assert.equal(captured.responseFormat, undefined, "未声明 supportsJsonMode 时 jsonMode 不应硬加");
});

test("P2-22 makeLlmCall：jsonMode 在 supportsJsonMode=true 时透传 responseFormat", async () => {
	let captured = null;
	const fakeLlm = {
		supportsJsonMode: () => true,
		stream: (opts) => {
			captured = opts;
			return (async function* () { yield { type: "finish", reason: { kind: "stop" } }; })();
		}
	};
	const c = makeLlmCall({ llm: fakeLlm, provider: "", model: "", source: null, jsonMode: true });
	await c({ prompt: "p" });
	assert.deepEqual(captured.responseFormat, { type: "json_object" });
});

// ───────────────────────── text/reasoning 双路隔离 ─────────────────────────

test("双路：reasoning job 落 reasoning 通道（kind∈REASONING_KINDS），text 账本零污染", async () => {
	let callCount = 0;
	const h = harness(async () => { callCount += 1; return '{"novelty":"new"}'; });
	try {
		h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: "rm1", turn: 1, step: 1, drafts: [markDraft("推理中决定改用连接池", "r-decision")] });
		await h.summarizer.flush();
		assert.equal(callCount, 0, "reasoning 无候选窗口，不调 LLM");
		const rEntries = h.store.readReasoningEntries("s1");
		assert.equal(rEntries.length, 1);
		assert.equal(rEntries[0].kind, "r-decision");
		assert.equal(rEntries[0].channel, "reasoning");
		assert.equal(rEntries[0].sourceMessageId, "rm1");
		assert.equal(h.store.readEntries("s1").length, 0, "reasoning 提炼不得进入 text 正式结论账本");
		assert.equal(existsSync(h.store.paths.reasoningJsonl("s1")), true);
		assert.equal(existsSync(h.store.paths.jsonl("s1")), false, "text 账本文件不应被创建");
		assert.equal(h.summarized.length, 1);
		assert.equal(h.summarized[0].channel, "reasoning");
		const wm = h.store.loadWatermark("s1", "reasoning");
		assert.equal(wm.lastMessageId, "rm1");
		assert.equal(wm.lastStepSeq, 1);
		assert.equal(h.store.loadWatermark("s1", "text"), null, "text 水位不得被 reasoning 推进");
		assert.equal(h.summarizer.stats().byChannel.reasoning.processed, 1);
		assert.equal(h.summarizer.stats().byChannel.text.processed, 0);
	} finally { h.cleanup(); }
});

test("双路：candidates 只读本通道——reasoning 与 text 同文不判跨通道重复", async () => {
	const h = harness(async () => '{"novelty":"new"}');
	try {
		seed(h, "s1", "完全相同的一句话内容XYZ", "text");
		h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: "rm1", turn: 1, step: 1, drafts: [markDraft("完全相同的一句话内容XYZ", "r-decision")] });
		await h.summarizer.flush();
		const r = h.store.readReasoningEntries("s1");
		assert.equal(r.length, 1);
		assert.equal(r[0].novelty, "new", "reasoning candidates 窗口为空（不含 text entry），应判 new 而非 duplicate");
		assert.equal(h.store.readEntries("s1").length, 1);
	} finally { h.cleanup(); }
});

test("双路：reasoning 携带 text 通道 kind（finding）→ 过滤为空，推 reasoning 水位但无 entry/无回调", async () => {
	const h = harness(async () => '{"novelty":"new"}');
	try {
		h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: "rm1", turn: 1, step: 1, drafts: [markDraft("被禁止的事实结论", "finding")] });
		await h.summarizer.flush();
		assert.equal(h.store.readReasoningEntries("s1").length, 0);
		assert.equal(h.store.readEntries("s1").length, 0);
		assert.equal(h.summarized.length, 0);
		const wm = h.store.loadWatermark("s1", "reasoning");
		assert.equal(wm.lastStepSeq, 1, "合法空结果仍推 reasoning 水位");
	} finally { h.cleanup(); }
});

test("双路调度：reasoning 积压不饿死 text（并发=1 轮转，text 被持续服务）", async () => {
	const h = harness(async () => '{"novelty":"new","duplicate_of":null}');
	try {
		for (let i = 1; i <= 4; i += 1) h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: `r${i}`, turn: 1, step: i, drafts: [markDraft(`推理调度点${i}`, "r-decision")] });
		h.summarizer.enqueue("s1", markJob("t1", 10, "text 调度结论A"));
		h.summarizer.enqueue("s1", markJob("t2", 11, "text 调度结论B"));
		await h.summarizer.flush();
		assert.equal(h.store.readEntries("s1").length, 2, "两条 text 都必须被处理（未被 reasoning 积压饿死）");
		assert.equal(h.store.readReasoningEntries("s1").length, 4);
	} finally { h.cleanup(); }
});

test("双路熔断隔离：reasoning 连续降级熔断后，text 路 stats 正常且仍打 LLM", async () => {
	let textCalls = 0;
	const h = harness(async ({ purpose }) => {
		if (String(purpose).includes("reasoning")) throw new Error("reasoning llm down");
		textCalls += 1;
		return '{"novelty":"new","duplicate_of":null}';
	});
	try {
		seed(h, "s1", "text 熔断隔离种子", "text");
		seed(h, "s1", "reasoning 熔断隔离种子", "reasoning", "r-decision");
		for (let i = 1; i <= 3; i += 1) {
			h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: `r${i}`, turn: 1, step: i, drafts: [markDraft(`推理熔断路第${i}条`, "r-decision")] });
			await settle(4);
		}
		const rStats = h.summarizer.stats().byChannel.reasoning;
		assert.ok(rStats.degraded >= 3, `reasoning degraded=${rStats.degraded} 应≥3`);
		// r4 冷却期内短路
		h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: "r4", turn: 1, step: 4, drafts: [markDraft("推理熔断路第4条", "r-decision")] });
		await settle(4);
		// text 路不受 reasoning 熔断影响
		h.summarizer.enqueue("s1", markJob("t1", 1, "text 熔断隔离正常结论"));
		await settle(4);
		const tStats = h.summarizer.stats().byChannel.text;
		assert.equal(tStats.degraded, 0, "text 路降级数应为 0");
		assert.equal(tStats.processed, 1, "text 路正常处理 1 条");
		assert.ok(textCalls >= 1, "text 路仍应实际调用 LLM");
		assert.equal(h.store.readEntries("s1").length, 2, "text 账本：种子 1 + 正常 1");
		assert.equal(h.store.readReasoningEntries("s1").length, 1, "reasoning 账本仅种子（其余全降级）");
	} finally { h.cleanup(); }
});

test("双路：reasoning 降级 gap 只进 reasoning 账本，不污染 text 集合", async () => {
	const h = harness(async () => { throw new Error("reasoning llm down"); });
	try {
		seed(h, "s1", "reasoning gap 隔离种子", "reasoning", "r-decision");
		h.summarizer.enqueue("s1", { sourceKind: "reasoning", messageId: "rm1", turn: 1, step: 1, drafts: [markDraft("推理降级隔离结论", "r-decision")] });
		await h.summarizer.flush();
		assert.equal(h.summarizer.stats().byChannel.reasoning.degraded, 1);
		assert.equal(existsSync(h.store.paths.jsonl("s1")), false, "text 主账本文件不应被创建（gap 也不进）");
		const raw = readFileSync(h.store.paths.reasoningJsonl("s1"), "utf8").trim().split("\n").map(JSON.parse);
		assert.equal(raw[raw.length - 1].type, "gap");
		assert.equal(raw[raw.length - 1].channel, "reasoning");
	} finally { h.cleanup(); }
});