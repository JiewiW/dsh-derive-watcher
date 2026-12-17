/**
 * dsh-derive-watcher — 事件契约（计划书 §5.8）。
 *
 * 全部事件名以 semantic-watcher/ 为前缀；抑制/降级类事件必须携带 suppressReason。
 * 事件经 session.append(name, payload) 落入会话事件 JSONL（形式 {"type":name,"data":payload}），
 * 可被任何 ctx.on("session/event") 监听者与离线回放消费；
 * 同时始终输出一条结构化 console.warn 行作为进程级旁证（append 不可用时是唯一旁证）。
 */
export const PLUGIN_ID = "dsh-derive-watcher";

/**
 * v4 producerKind 标准形态（内核迁移器：kind:"plugin:<id>" + plugin:<id>）。
 * 静默中断续跑消息（I2）与 index.js 注入消息共用；user/message 分支凭 source.plugin
 * 识别插件来源不算真人（G3：PLUGIN_SOURCE 消息不触发预算复位）。
 *
 * 本常量只承载身份。它也作为内部 LLM 请求消息的 source 使用，不参与会话压缩，
 * 因此不在这里声明 `form`；注入帧请用 INJECTION_SOURCE。
 */
export const PLUGIN_SOURCE = Object.freeze({ kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID });

/**
 * 会话注入帧 source：身份 + 显式压缩声明（dsh-proactive-compaction docs/form-spec.md）。
 *
 * 旅程注入是滚动快照（目标/里程碑/最近结论/死胡同），最新一条代表当前累积视图，
 * 旧帧被新快照取代后可压；账本持久化在磁盘，旧条目仍可由后续注入与面板追溯。
 * 因此声明 latest：只保最新一条旅程快照，不再让每一条历史注入都成为不可压屏障。
 */
export const INJECTION_SOURCE = Object.freeze({ ...PLUGIN_SOURCE, form: "latest" });

/**
 * 静默中断续跑消息 source：一次性催办，旧帧可压（最新一帧也可压）→ all。
 * 与旅程注入分通道，避免续跑消息抢走 latest 族的唯一守卫位。
 */
export const RESUME_SOURCE = Object.freeze({ ...PLUGIN_SOURCE, form: "all" });

export const EVT = Object.freeze({
	STALL: "semantic-watcher/stall",
	/**
	 * reasoning-only 模型长时只产出思考块的停滞信号（独立于 STALL）。
	 * 仅走提示/日志/观察账本，level 恒为 0，绝不触发 stall-2/3 的 deny/reject。
	 */
	REASONING_STALL: "semantic-watcher/reasoning-stall",
	STORE_CORRUPTION: "semantic-watcher/store-corruption",
	INJECTION_SKIPPED: "semantic-watcher/injection-skipped",
	EXECUTION_UNAVAILABLE: "semantic-watcher/execution-unavailable",
	LEXICAL_REPEAT: "semantic-watcher/lexical-repeat",
	/**
	 * 词法复读停滞（独立警告通道）：连续 lexicalStallSteps 条词法重复（复读机）
	 * 触发，仅提示不升级、不触发 deny/reject/soft-cut；与新设置的词法升级开关独立。
	 */
	LEXICAL_STALL: "semantic-watcher/lexical-stall",
	SUMMARIZER_DEGRADED: "semantic-watcher/summarizer-degraded",
	HANDOFF_WRITTEN: "semantic-watcher/handoff-written",
	HEARTBEAT: "semantic-watcher/heartbeat",
	FOLD_MILESTONE: "semantic-watcher/fold-milestone",
	RETENTION_CLEANED: "semantic-watcher/retention-cleaned",
	/**
	 * 干预受理事件（v0.2.0）：stall-2 deny-read / stall-3 reject-step 被 step-governor
	 * 成功受理后发一条持久化记录（此前只有 console.log，无法在 UI 回看）。
	 * 必带 action（deny-read | reject-step）与 accepted；其余字段只取 L2 真实返回值，缺失即省略。
	 */
	INTERVENTION: "semantic-watcher/intervention",
	/**
	 * 静默中断六事件（计划书 I6，P1）+ B 类僵死事件常量（P2 先注册）。
	 * 全部经 createEventSink 走 session.append({ignorable:true})+console.warn（G8：禁止静默续跑）。
	 */
	SILENT_ABORT_DETECTED: "semantic-watcher/silent-abort/detected",
	SILENT_ABORT_CANCELLED: "semantic-watcher/silent-abort/cancelled",
	SILENT_ABORT_RESUME_SENT: "semantic-watcher/silent-abort/resume-sent",
	SILENT_ABORT_RESOLVED: "semantic-watcher/silent-abort/resolved",
	SILENT_ABORT_ESCALATED: "semantic-watcher/silent-abort/escalated",
	/** B 类僵死检测事件：P1 只注册常量，检测与动作逻辑属 P2（D5/U2），不发射。 */
	ZOMBIE_DETECTED: "semantic-watcher/silent-abort/zombie-detected"
});

/** 抑制/降级类事件：缺 suppressReason 时补 "unspecified"。 */
export const SUPPRESSED_EVENTS = new Set([
	EVT.INJECTION_SKIPPED,
	EVT.EXECUTION_UNAVAILABLE,
	EVT.SUMMARIZER_DEGRADED
]);

/**
 * 构造事件基础载荷。每事件必带 sessionId/turn/step/evidenceSeq（§5.8）。
 */
export function basePayload(sessionId, turn = null, step = null, evidenceSeq = null, seqNamespace = "session") {
	return {
		sessionId: sessionId ?? "*",
		turn: Number.isFinite(turn) ? turn : null,
		step: Number.isFinite(step) ? step : null,
		evidenceSeq: Number.isFinite(evidenceSeq) ? evidenceSeq : null,
		seqNamespace
	};
}

/**
 * 事件出口。emit(session, name, payload)：
 *  1) 补齐基础字段与 ts；抑制类补 suppressReason；
 *  2) 尽力 session.append（失败不抛）；
 *  3) 结构化 log 行（进程级旁证）。
 * 返回 { appended, payload }。
 */
export function createEventSink({ log = (line) => console.warn(line) } = {}) {
	let fallbackSeq = 0;
	function emit(session, name, payload) {
		const p = { ...(payload ?? {}) };
		p.sessionId = p.sessionId ?? session?.id ?? "*";
		if (!Number.isFinite(p.turn)) p.turn = null;
		if (!Number.isFinite(p.step)) p.step = null;
		if (!Number.isFinite(p.evidenceSeq)) {
			p.evidenceSeq = ++fallbackSeq;
			p.seqNamespace = "counter"; // 进程级 fallback counter（TRC-R7）
		}
		if (typeof p.seqNamespace !== "string") p.seqNamespace = "session";
		p.ts = p.ts ?? new Date().toISOString();
		if (SUPPRESSED_EVENTS.has(name) && typeof p.suppressReason !== "string") {
			p.suppressReason = "unspecified";
		}
		let appended = false;
		try {
			if (session && typeof session.append === "function") {
				session.append(name, p, { ignorable: true });
				appended = true;
			}
		} catch (e) {
			// dsh-session 的 reenter guard: 不允许在另一个 append 的 publish 期间再 append
			// silent-abort 的 onTurnEnd 是在 turn/end 的 publish 回调里被同步调用的, 此时 entry.appending=true
			// 用 queueMicrotask 延迟到 publish 完成(entry.appending=false)后再 append
			const msg = e?.message ?? String(e);
			if (msg.includes("cannot reenter") && session && typeof session.append === "function") {
				queueMicrotask(() => {
					try {
						session.append(name, p, { ignorable: true });
					} catch { /* 重试也失败 → fail-open */ }
				});
			}
		}
		try {
			log(`[${PLUGIN_ID}] event=${name} ${JSON.stringify(p)}`);
		} catch { /* ignore */ }
		return { appended, payload: p };
	}
	return { emit };
}
