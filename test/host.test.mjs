// host 侧行为测试
//
// 原则：只断言「外部能看到的结果」——路由返回什么、llm 有没有被调用、落盘文件里有什么。
// 不断言提示词原文、不断言内部 Map 结构，避免把实现细节写死进测试。
//
// 隔离：数据目录用 SUGGEST_BAR_DATA_DIR 指到临时目录，绝不读写插件目录里真实的
// config.json / suggestions.json。注意必须在 import 之前设置（模块加载时读这个变量）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'suggest-bar-test-'));
process.env.SUGGEST_BAR_DATA_DIR = DATA_DIR;

// 插件自己会往 stdout 打探针日志，测试里静音，只保留其他输出
const realLog = console.log;
console.log = (...args) => {
	if (typeof args[0] === 'string' && args[0].startsWith('[suggest-bar]')) return;
	realLog(...args);
};

const { apply } = await import('../index.js');

const ROUTE = '/api/suggest-bar';
const CONFIG_ROUTE = '/api/suggest-bar/config';
const OPTIONS_ROUTE = '/api/suggest-bar/options';

// ---------- 假 ctx ----------

/**
 * 造一个够用的 ctx。
 * reply 可以是字符串、chunk 数组、或 (opts) => chunks|Error 的函数。
 * streamCalls 记录每次 llm.stream 的入参，用来断言「该不该调用」。
 */
function makeCtx({ reply = '默认建议', providers = [], models = {}, modelInfo } = {}) {
	const routes = new Map();
	const disposers = [];
	const handlers = new Map();
	const streamCalls = [];

	const ctx = {
		llm: {
			resolveModelInfo: async (provider, model) => {
				if (modelInfo) return modelInfo(provider, model);
				return { reasoning: { efforts: [{ id: 'off' }] } };
			},
			stream: async function* (opts) {
				streamCalls.push(opts);
				const out = typeof reply === 'function' ? reply(opts) : reply;
				if (out instanceof Error) throw out;
				const chunks = typeof out === 'string'
					? [
						{ type: 'text-delta', index: 0, text: out },
						{ type: 'finish', reason: { kind: 'stop' } },
					]
					: out;
				if (chunks && typeof chunks[Symbol.asyncIterator] === 'function') {
					for await (const chunk of chunks) yield chunk; // 流式用例：可在中途卡住
					return;
				}
				for (const chunk of chunks) yield chunk;
			},
			listProviders: () => providers,
			listModels: async (providerId) => models[providerId] ?? [],
		},
		on: (event, handler) => { handlers.set(event, handler); },
		effect: (fn) => {
			const result = fn();
			if (typeof result === 'function') disposers.push(result);
		},
		connection: {
			fetch: {
				register: (route) => {
					routes.set(route.path, route);
					return () => routes.delete(route.path);
				},
			},
		},
	};

	const post = async (path, body) => {
		const route = routes.get(path);
		assert.ok(route, `路由未注册: ${path}`);
		const res = await route.fetch(new Request(`http://localhost${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body ?? {}),
		}));
		return res.json();
	};

	return {
		ctx,
		streamCalls,
		emit: (session, event) => {
			const handler = handlers.get('session/event');
			assert.ok(handler, '未注册 session/event 处理器');
			handler(session, event);
		},
		unmount: () => { for (const d of disposers) d(); },
		readSuggestion: async (sessionId) => (await post(ROUTE, { sessionId })).suggestion,
		readConfig: async () => post(CONFIG_ROUTE, {}),
		writeConfig: async (patch) => post(CONFIG_ROUTE, patch),
		readOptions: async () => post(OPTIONS_ROUTE, {}),
		post: async (path, body) => post(path, body),
	};
}

// ---------- 事件构造 ----------

const sessionWith = (id, route) => ({
	id,
	requestHeader: () => (route ? { config: route } : {}),
});

const userMsg = (text) => ({
	type: 'user/message',
	data: { content: [{ type: 'text', text }], source: { kind: 'user' } },
});

const assistantMsg = (text) => ({
	type: 'assistant/message',
	data: { message: { content: [{ type: 'text', text }] } },
});

const turnEnd = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } });
const turnStart = () => ({ type: 'turn/start', data: {} });

/** 走完一轮用户→助手→回合结束，触发一次生成。 */
function playTurn(harness, session, { turn = 1, user = '把这个改一下', assistant = '改好了。' } = {}) {
	harness.emit(session, turnStart());
	harness.emit(session, userMsg(user));
	harness.emit(session, assistantMsg(assistant));
	harness.emit(session, turnEnd(turn));
}

/** 生成是 fire-and-forget，这里轮询外部可见结果，等它出现。
 *  注意：流式生成时首次出现的是半成品（done=false），要终态请用 waitForFinal。 */
async function waitForSuggestion(harness, sessionId, timeoutMs = 2000) {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const suggestion = await harness.readSuggestion(sessionId);
		if (suggestion !== null) return suggestion;
		await new Promise((r) => setTimeout(r, 10));
	}
	return null;
}

/** 等到流式生成结束（done !== false）；断言最终条数/顺序的用例用它。 */
async function waitForFinal(harness, sessionId, timeoutMs = 2000) {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const suggestion = await harness.readSuggestion(sessionId);
		if (suggestion !== null && suggestion.done !== false) return suggestion;
		await new Promise((r) => setTimeout(r, 10));
	}
	return null;
}

/** 给「不该发生」的断言留出反应时间。 */
const settle = () => new Promise((r) => setTimeout(r, 30));

let seq = 0;
const nextSession = (route) => sessionWith(`s-${++seq}`, route);

const ROUTE_A = { provider: 'p', model: 'm' };

/** 每个用例都从一份干净配置开始（配置落在临时目录里）。 */
async function freshHarness(opts = {}) {
	const harness = makeCtx({ reply: '先跑测试\n再提交', ...opts });
	apply(harness.ctx, { enabled: true, provider: 'p', model: 'm' });
	await harness.writeConfig({ enabled: true, provider: 'p', model: 'm', skipProviders: [], debug: false });
	return harness;
}

// ---------- A. 正常路径 ----------

test('回合正常结束：生成建议并可从路由读到', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForFinal(h, session.id);
	assert.ok(suggestion, '应当能读到建议');
	assert.equal(suggestion.turn, 1);
	assert.deepEqual(suggestion.texts, ['先跑测试', '再提交']);
	assert.equal(h.streamCalls.length, 1);
	assert.equal(h.streamCalls[0].provider, 'p');
	assert.equal(h.streamCalls[0].model, 'm');
});

test('模型给很多行时，默认最多保留 3 条', async () => {
	const h = await freshHarness({ reply: '一\n二\n三\n四\n五' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.deepEqual(suggestion.texts, ['一', '二', '三']);
});

test('模型没把握（NONE）时不出卡', async () => {
	const h = await freshHarness({ reply: 'NONE' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	await settle();
	assert.equal(await h.readSuggestion(session.id), null);
});

test('混入空建议标记的整行丢弃，正常候选保留', async () => {
	const valid = '把配置值改成 `NONE` 后再跑一次测试';
	const h = await freshHarness({ reply: `已更新，推送吗？ NONE NONE\nNONE NONE\n${valid}\n` });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForFinal(h, session.id);
	assert.deepEqual(suggestion.texts, [valid]);
});

// ---------- B. 解析契约 ----------

test('去掉序号、项目符号和包裹引号', async () => {
	const h = await freshHarness({ reply: '- 第一句\n1. 第二句\n「第三句」' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForFinal(h, session.id);
	assert.deepEqual(suggestion.texts, ['第一句', '第二句', '第三句']);
});

test('丢掉确认词、表格、标题和助手腔的行', async () => {
	const h = await freshHarness({ reply: '好的\n| a | b |\n## 标题\n作为助手，我建议先跑测试\n真正的一句' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.deepEqual(suggestion.texts, ['真正的一句']);
});

test('超过参考字数的建议保留整句', async () => {
	const reply = '把客户端和服务端的回归测试都跑一遍再提交';
	const h = await freshHarness({ reply });
	await h.writeConfig({ maxSuggestionChars: 10 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.deepEqual(suggestion.texts, [reply]);
});

// ---------- C. 不该生成的场景 ----------

test('回合非正常结束时不生成', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, userMsg('随便说点什么'));
	h.emit(session, turnEnd(1, 'aborted'));

	await settle();
	assert.equal(h.streamCalls.length, 0);
	assert.equal(await h.readSuggestion(session.id), null);
});

test('插件被关掉时不生成', async () => {
	const h = await freshHarness();
	await h.writeConfig({ enabled: false });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	await settle();
	assert.equal(h.streamCalls.length, 0);
});

test('会话主模型在 skipProviders 里时不生成', async () => {
	const h = await freshHarness();
	await h.writeConfig({ skipProviders: ['claude-code'] });
	const session = nextSession({ provider: 'claude-code', model: 'x' });
	playTurn(h, session);

	await settle();
	assert.equal(h.streamCalls.length, 0);
});

test('没有任何可用路由时不生成、也不报错', async () => {
	const h = await freshHarness();
	await h.writeConfig({ provider: '', model: '' });
	const session = sessionWith(`s-${++seq}`, null);
	playTurn(h, session);

	await settle();
	assert.equal(h.streamCalls.length, 0);
	assert.equal(await h.readSuggestion(session.id), null);
});

test('没有用户消息时（如只有助手回复）不生成', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, assistantMsg('我先说一句。'));
	h.emit(session, turnEnd(1));

	await settle();
	assert.equal(h.streamCalls.length, 0);
});

// ---------- D. 作废与读取门控 ----------

test('用户发话后旧建议被作废，不会在回合中止后复现', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	assert.ok(await waitForSuggestion(h, session.id), '先要有建议');

	// 用户发话 → 旧建议作废；这一轮以 aborted 结束，running 归 false。
	// 若没作废，下面会读到上一轮的旧建议。
	h.emit(session, turnStart());
	h.emit(session, turnEnd(2, 'aborted'));

	assert.equal(await h.readSuggestion(session.id), null, '旧建议不该复现');
});

test('未知会话读到 null', async () => {
	const h = await freshHarness();
	assert.equal(await h.readSuggestion('从来没出现过的会话'), null);
});

// ---------- E. 配置路由 ----------

test('配置路由：读得到当前配置', async () => {
	const h = await freshHarness();
	const { config } = await h.readConfig();
	assert.equal(config.enabled, true);
	assert.equal(config.provider, 'p');
	assert.equal(config.labelText, '建议');
});

test('配置路由：写入后能读回，非法值被规整', async () => {
	const h = await freshHarness();
	const { config } = await h.writeConfig({ labelText: '下一句', timeoutMs: 1, generateMode: '瞎写的' });
	assert.equal(config.labelText, '下一句');
	assert.equal(config.timeoutMs, 60000, '过小的超时应回到默认值');
	assert.equal(config.generateMode, 'always', '非法生成时机应回到 always');
});

test('配置路由：改动下一回合生效（标签文案透传到建议里）', async () => {
	const h = await freshHarness();
	await h.writeConfig({ labelText: '下一句' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.equal(suggestion.label, '下一句');
});

// ---------- F. options 路由 ----------

test('options 路由枚举 provider 与模型', async () => {
	const h = await freshHarness({
		providers: [{ id: 'p1', name: 'Provider One' }, { id: 'p2' }],
		models: { p1: [{ id: 'm1', name: 'Model One' }], p2: [] },
	});
	const { providers } = await h.readOptions();
	assert.deepEqual(providers, [
		{ id: 'p1', models: [{ id: 'm1', name: 'Model One' }] },
		{ id: 'p2', models: [] },
	]);
});

// ---------- G. 路由候选回退 ----------

test('配置的路由失败时，回退到会话自己的路由', async () => {
	const h = await freshHarness({
		reply: (opts) => (opts.provider === 'broken'
			? new Error('model not found')
			: '回退成功的一句'),
	});
	await h.writeConfig({ provider: 'broken', model: 'nope' });
	const session = nextSession({ provider: 'good', model: 'ok' });
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.ok(suggestion, '应当回退到会话路由并成功');
	assert.deepEqual(suggestion.texts, ['回退成功的一句']);
	assert.deepEqual(h.streamCalls.map((c) => c.provider), ['broken', 'good']);
});

// ---------- H. 落盘与重启 ----------

test('建议会被防抖写进数据目录的 suggestions.json', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { turn: 7 });
	assert.ok(await waitForSuggestion(h, session.id));

	// 落盘是 500ms 防抖，等它自然写完，不靠卸载兜底
	await new Promise((r) => setTimeout(r, 700));

	const saved = JSON.parse(readFileSync(join(DATA_DIR, 'suggestions.json'), 'utf8'));
	assert.deepEqual(saved[session.id], { turn: 7, texts: ['先跑测试', '再提交'] });
});

test('卸载时把还没到防抖时间的建议也落盘', async () => {
	const h = await freshHarness();

	// 先让上一条建议走完防抖，把定时器清干净，这样下面只剩「卸载」这一条路径能写盘
	const warmup = nextSession(ROUTE_A);
	playTurn(h, warmup, { turn: 1 });
	assert.ok(await waitForSuggestion(h, warmup.id));
	await new Promise((r) => setTimeout(r, 700));

	// 新一条建议刚写进内存就卸载：500ms 防抖还没到
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { turn: 2 });
	assert.ok(await waitForSuggestion(h, session.id));
	h.unmount();

	const saved = JSON.parse(readFileSync(join(DATA_DIR, 'suggestions.json'), 'utf8'));
	assert.deepEqual(saved[session.id], { turn: 2, texts: ['先跑测试', '再提交'] });
});

test('重启后能从 suggestions.json 恢复建议（含旧版单条格式）', async () => {
	writeFileSync(
		join(DATA_DIR, 'suggestions.json'),
		JSON.stringify({
			'legacy-session': { turn: 3, text: '旧格式的一条建议' },
			'new-session': { turn: 4, texts: ['新格式一', '新格式二'] },
		}),
		'utf8',
	);

	const h = makeCtx();
	apply(h.ctx, { enabled: true, provider: 'p', model: 'm' });

	assert.deepEqual((await h.readSuggestion('legacy-session')).texts, ['旧格式的一条建议']);
	assert.deepEqual((await h.readSuggestion('new-session')).texts, ['新格式一', '新格式二']);
	h.unmount();
});

// ---------- I. 工具结果进输入（②） ----------

/** 一轮完整流程：turn/start → 用户 → 助手 → 工具 → turn/end。 */
function playTurnWithTool(h, session, { turn = 1, failed = true } = {}) {
	h.emit(session, turnStart());
	h.emit(session, userMsg('把这个改一下'));
	h.emit(session, assistantMsg('改完了，跑一下测试。'));
	h.emit(session, { type: 'tool/call', data: { name: 'Bash', callId: 'c1', step: 1, turn } });
	h.emit(session, { type: 'tool/result', data: { message: { isError: failed, toolCallId: 'c1' }, step: 1, turn } });
	h.emit(session, turnEnd(turn));
}

const requestText = (call) => call.messages[0].content.map((b) => b.text).join('\n');

test('把本轮最后一步的工具结果喂给模型（失败）', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurnWithTool(h, session, { failed: true });
	await waitForSuggestion(h, session.id);

	assert.equal(h.streamCalls.length, 1);
	const sent = requestText(h.streamCalls[0]);
	assert.match(sent, /最后一步/, '输入里应当带上最后一步');
	assert.match(sent, /Bash/, '应当带上工具名');
	assert.match(sent, /失败/, '失败要如实标注');
});

test('工具成功时标注成功', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurnWithTool(h, session, { failed: false });
	await waitForSuggestion(h, session.id);

	assert.match(requestText(h.streamCalls[0]), /成功/);
});

test('新一轮开始后，上一轮的工具结论不会带进来', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurnWithTool(h, session, { turn: 1, failed: true });
	await waitForSuggestion(h, session.id);

	// 第二轮没有工具调用
	playTurn(h, session, { turn: 2 });
	await new Promise((r) => setTimeout(r, 30));
	const last = requestText(h.streamCalls[h.streamCalls.length - 1]);
	assert.doesNotMatch(last, /最后一步/, '上一轮的工具结论应当已作废');
});

// ---------- J. 同一回合只生成一次（④） ----------

test('同一回合重复 turn/end 不会再花一次 token', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { turn: 1 });
	await waitForSuggestion(h, session.id);
	assert.equal(h.streamCalls.length, 1);

	h.emit(session, turnEnd(1));
	await settle();
	assert.equal(h.streamCalls.length, 1, '同一回合不该重复调用');
});

test('下一回合照常生成（去重是按回合，不是按会话）', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { turn: 1 });
	await waitForSuggestion(h, session.id);

	h.emit(session, turnEnd(2));
	await settle();
	assert.equal(h.streamCalls.length, 2);
});

// ---------- K. 历史预算瘦身（④） ----------

test('历史只带最近 2 条用户消息', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	// 连续 4 轮，让历史积累起来
	for (const turn of [1, 2, 3, 4]) {
		h.emit(session, userMsg(`第${turn}句`));
		h.emit(session, assistantMsg('好。'));
		h.emit(session, turnEnd(turn));
		await settle();
	}
	const last = requestText(h.streamCalls[h.streamCalls.length - 1]);
	const historyLines = last.split('\n').filter((l) => l.startsWith('- 第'));
	assert.equal(historyLines.length, 2, '历史只保留最近 2 条');
});

// ---------- L. 输出上限（③） ----------

test('输出上限默认 512，够放 3 条长建议', async () => {
	const h = await freshHarness();
	const { config } = await h.readConfig();
	assert.equal(config.maxOutputTokens, 512);
});

test('思考档位为 off 时，请求的输出上限用配置值', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);
	assert.equal(h.streamCalls[0].maxTokens, 512);
});

// ---------- M. 命中率统计（①） ----------

const statsOf = async (h) => (await h.post('/api/suggest-bar/stats', {})).stats;

/** 统计文件是跨用例共享的，评估类用例开始前先清空。 */
const resetFeedback = () => writeFileSync(join(DATA_DIR, 'feedback.jsonl'), '', 'utf8');

test('用户发出的下一句与建议完全一致 → 记为 exact 命中', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试'));

	const stats = await statsOf(h);
	assert.equal(stats.total, 1);
	assert.equal(stats.exact, 1);
	assert.equal(stats.exactRate, 100);
	assert.equal(stats.byIndex[0], 1, '命中的是第 1 条');
});

test('采用后又改了字 → 记为 prefix（部分命中）', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试吧，跑完贴结果'));

	const stats = await statsOf(h);
	assert.equal(stats.prefix, 1);
	assert.equal(stats.exact, 0);
	assert.equal(stats.usefulRate, 100);
});

test('用户说了完全不相干的话 → 记为 miss', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	h.emit(session, turnStart());
	h.emit(session, userMsg('算了，先别弄这个了'));

	const stats = await statsOf(h);
	assert.equal(stats.miss, 1);
	assert.equal(stats.exactRate, 0);
});

test('没出建议的回合不参与统计（NONE 不算 miss）', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: 'NONE' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await settle();

	h.emit(session, turnStart());
	h.emit(session, userMsg('随便说点别的'));
	await settle();

	const stats = await statsOf(h);
	assert.equal(stats.total, 0, '没有建议就没有可评估的对象');
});

test('统计在多次回合上累计', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { turn: 1 });
	await waitForSuggestion(h, session.id);
	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试'));

	h.emit(session, assistantMsg('跑完了。'));
	h.emit(session, turnEnd(2));
	await waitForSuggestion(h, session.id);
	h.emit(session, turnStart());
	h.emit(session, userMsg('完全不同的要求'));

	const stats = await statsOf(h);
	assert.equal(stats.total, 2);
	assert.equal(stats.exact, 1);
	assert.equal(stats.miss, 1);
	assert.equal(stats.exactRate, 50);
});

// ---------- N. 并发会话隔离 ----------

test('另一个会话开始新一轮，不会清掉本会话在途的工具名', async () => {
	const h = await freshHarness();
	const a = nextSession(ROUTE_A);
	const b = nextSession(ROUTE_A);

	// A 一轮里并行调了两个工具，结果会乱序回来
	h.emit(a, turnStart());
	h.emit(a, userMsg('查一下再跑一下'));
	h.emit(a, assistantMsg('我并行做两件事。'));
	h.emit(a, { type: 'tool/call', data: { name: 'Read', callId: 'a1', step: 1, turn: 1 } });
	h.emit(a, { type: 'tool/call', data: { name: 'Bash', callId: 'a2', step: 1, turn: 1 } });

	// B 此时开始新一轮（以前这会把 A 的在途映射一起清掉）
	h.emit(b, turnStart());

	// A 的第一个调用（Read）先回来，且失败
	h.emit(a, { type: 'tool/result', data: { message: { isError: true, toolCallId: 'a1' }, step: 1, turn: 1 } });
	h.emit(a, turnEnd(1));

	const sent = requestText((await waitForSuggestion(h, a.id), h.streamCalls[h.streamCalls.length - 1]));
	assert.match(sent, /Read/, '应当是 Read 的结果，而不是被后一个工具名覆盖');
	assert.doesNotMatch(sent, /最后一步\] Bash/, '不该错误地标成 Bash');
	assert.match(sent, /失败/);
});

// ---------- O. 候选条数可配置 ----------

test('把最多几条建议调到 5，就收 5 条', async () => {
	const h = await freshHarness({ reply: '一\n二\n三\n四\n五\n六\n七' });
	await h.writeConfig({ maxSuggestions: 5 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.deepEqual(suggestion.texts, ['一', '二', '三', '四', '五']);
});

test('调到 2 条就只收 2 条', async () => {
	const h = await freshHarness({ reply: '一\n二\n三' });
	await h.writeConfig({ maxSuggestions: 2 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);

	const suggestion = await waitForSuggestion(h, session.id);
	assert.deepEqual(suggestion.texts, ['一', '二']);
});

test('条数会写进提示词，模型才知道要给几条', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 4 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	assert.match(h.streamCalls[0].system, /最多输出 4 行/, '提示词里应当带上配置的条数');
});

test('参考字数写进提示词，允许为表达完整适当加长', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 3, maxSuggestionChars: 24 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	const sys = h.streamCalls[0].system;
	assert.match(sys, /尽量在 24 个字以内/);
	assert.match(sys, /需要时可以写长一点/);
});

test('只留 1 条时，「至少一条写没好」不再抢掉唯一坑位', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 1, maxSuggestionChars: 24 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	const sys = h.streamCalls[0].system;
	assert.match(sys, /只输出 1 行/, '1 条要明说只给一条');
	assert.doesNotMatch(sys, /最多输出 1 行，每行一条，各覆盖一个不同方向/, '1 条时不该还要求覆盖多个方向');
	assert.doesNotMatch(sys, /至少一条写这种反馈/, '1 条时"至少一条"会把唯一一条占掉');
});

test('条数调大时，输出上限自动抬到放得下（防止最后一条被截断）', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 5, maxSuggestionChars: 120 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	// 5 × 120 × 1.2 = 720，高于配置里的 512
	assert.equal(h.streamCalls[0].maxTokens, 720);
});

test('条数超出范围会被钳到 1..6', async () => {
	const h = await freshHarness();
	const big = await h.writeConfig({ maxSuggestions: 99 });
	assert.equal(big.config.maxSuggestions, 6);
	const zero = await h.writeConfig({ maxSuggestions: 0 });
	assert.equal(zero.config.maxSuggestions, 1);
});

// ---------- P. 占位符去噪 ----------

test('代码块占位符不再进输入，但正文一字不丢', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('改一下'));
	// 真实形态：占位符后面紧跟正文（同一行），且正文里带收尾提问
	h.emit(session, assistantMsg(
		'第一段正文。\n```sh\necho a\n```第二段正文。\n```sh\necho b\n```第三段正文，要我提交吗？',
	));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.equal((sent.match(/\[代码块\]/g) || []).length, 0, '占位符不该占预算');
	assert.match(sent, /第一段正文/);
	assert.match(sent, /第二段正文/);
	assert.match(sent, /第三段正文，要我提交吗/, '和占位符同行的正文必须保留');
});

test('助手回复只有代码块时，仍保留一个占位符（不变成空）', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('看看这个'));
	h.emit(session, assistantMsg('```sh\nls\n```'));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.equal((sent.match(/\[代码块\]/g) || []).length, 1, '整段只有代码块时留一个标记');
});

test('几十个代码块不再把输入预算吃光', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('改一下'));
	const many = Array.from({ length: 30 }, (_, i) => `第${i}段正文。\n\`\`\`sh\necho ${i}\n\`\`\``).join('\n');
	h.emit(session, assistantMsg(`${many}\n收尾：下一步要我提交吗？`));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.equal((sent.match(/\[代码块\]/g) || []).length, 0);
	assert.match(sent, /收尾：下一步要我提交吗/, '结尾正文必须还在');
	// 30 个占位符若不去掉，光标记就要 30 × 5 = 150 字符
	assert.ok(sent.length < 1500, `输入应当被压下来，实际 ${sent.length} 字符`);
});

test('表格占位符同样不占预算', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('看表'));
	h.emit(session, assistantMsg('| a | b |\n| - | - |\n| 1 | 2 |\n表格下面的正文。'));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.equal((sent.match(/\[表格\]/g) || []).length, 0);
	assert.match(sent, /表格下面的正文/);
});

// ---------- Q. 工具调用说明清理 ----------

/** U+2060 零宽连接符：真实数据里工具说明标记的锚点。 */
const CAP = '\u2060';
const cap = (glyph, tool, tail) => `${glyph}${CAP} ${tool}${tail}`;

test('工具调用说明不再进输入（❯ Bash · Result）', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('改一下'));
	h.emit(session, assistantMsg('先看看代码。\n``` ' + cap('❯', 'Bash', ' · Result') + '\n跑通了，要我提交吗？'));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.ok(!sent.includes(CAP), '零宽锚点不该出现');
	assert.match(sent, /先看看代码/, '说明前面的正文要保留');
	assert.match(sent, /跑通了，要我提交吗/, '说明后面的正文要保留');
});

test('同一行连续多个说明一并清掉，正文不受影响', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('看截图'));
	// 真实形态：一行里连着两个说明
	h.emit(session, assistantMsg(
		'两站都看得见烟： ' + cap('▤', 'Read', ' `/tmp/a.png`') + ' ' + cap('▤', 'Read', ' · Result'),
	));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.ok(!sent.includes(CAP), '两个说明都该被清掉');
	assert.match(sent, /两站都看得见烟/, '正文保留');
});

test('✎ 和 ▤ 两种标记同样清掉', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('写文件'));
	h.emit(session, assistantMsg(
		'写好了： ' + cap('✎', 'Write', ' `/tmp/x.ts`') + '\n读了配置： ' + cap('▤', 'Read', ' `/tmp/y.json`'),
	));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.ok(!sent.includes(CAP));
	assert.match(sent, /写好了/);
	assert.match(sent, /读了配置/);
});

test('只有工具说明、没有正文时，助手侧不会变成空', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('跑一下'));
	h.emit(session, assistantMsg('``` ' + cap('❯', 'Bash', ' · Result')));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	// 不该因为助手侧为空而跳过生成
	assert.equal(h.streamCalls.length, 1, '助手侧被清空后仍应发起生成');
});

test('正文里单独出现的标记字符不被当成工具说明', async () => {
	// 这里 ❯/✎/▤ 后面没有 U+2060，是普通正文（比如在讲符号含义），不能被当成说明删掉
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, turnStart());
	h.emit(session, userMsg('讲讲符号'));
	h.emit(session, assistantMsg('用 ❯ 表示命令提示符，用 ✎ 表示写入，后面这段是正文，必须保留。'));
	h.emit(session, turnEnd(1));
	await waitForSuggestion(h, session.id);

	const sent = requestText(h.streamCalls[0]);
	assert.match(sent, /后面这段是正文，必须保留/, '裸标记字符后面的正文不能丢');
});

// ---------- 2026-11-15：本地选项 / 意思接近 / 没修好分支 ----------

test('助手列 A/B 让用户挑：本地出选项，不调模型', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 3 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { assistant: '两个方向：\nA. 先读透那段代码\nB. 直接上补丁\n\n你选哪个？' });
	const s = await waitForSuggestion(h, session.id);
	assert.deepEqual(s.texts, ['A', 'B']);
	assert.equal(h.streamCalls.length, 0, '不该花 token');
});

test('助手写了推荐：推荐项排第一', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 3 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { assistant: '**A. 改提示词**\n说明\n**B. 换模型**\n说明\n**C. 减条数**\n说明\n\n我推荐 C，你选哪个？' });
	const s = await waitForSuggestion(h, session.id);
	assert.deepEqual(s.texts, ['C', 'A', 'B']);
	assert.equal(h.streamCalls.length, 0);
});

test('数字编号的方案让挑：不走本地（真实数据里用户从不只回「选 1」），照常调模型', async () => {
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { assistant: '1. 改提示词\n2. 换模型\n3. 减条数\n\n你选哪个？' });
	await waitForSuggestion(h, session.id);
	assert.equal(h.streamCalls.length, 1);
});

test('编号清单只是总结（没让挑）：照常调模型', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 3 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { assistant: '做完了：\n1. 修了 A\n2. 修了 B\n\n要推送吗？' });
	await waitForSuggestion(h, session.id);
	assert.equal(h.streamCalls.length, 1);
});

test('选项不在结尾（后面还有大段正文）：照常调模型', async () => {
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 3 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { assistant: 'A. 甲\nB. 乙\n' + '后面还有很多分析。'.repeat(40) + '\n你选哪个？' });
	await waitForSuggestion(h, session.id);
	assert.equal(h.streamCalls.length, 1);
});

test('字不一样但意思几乎一样 → 记为 similar，不算 miss', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '推送 GitHub 先，token 弄好了没' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);
	h.emit(session, turnStart());
	h.emit(session, userMsg('推送 GitHub 先，Token 不是已经更新过了吗？看 Github 技能。'));
	const stats = await statsOf(h);
	assert.equal(stats.similar, 1);
	assert.equal(stats.miss, 0);
	assert.equal(stats.closeRate, 100);
	assert.equal(stats.usefulRate, 0, '严格口径不受影响');
});

test('沾边但不同义 → 仍是 miss', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '刷新后还是卡，上 CDP 帧采样定位长帧' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);
	h.emit(session, turnStart());
	h.emit(session, userMsg('刷新后还是卡，主要还是OMC的对话框卡，你回忆一下'));
	const stats = await statsOf(h);
	assert.equal(stats.miss, 1);
});


// ---------- 2026-11-15：命中记录的归因与时序字段 ----------

const lastFeedback = () => {
	const lines = readFileSync(join(DATA_DIR, 'feedback.jsonl'), 'utf8').split('\n').filter((l) => l !== '');
	return JSON.parse(lines[lines.length - 1]);
};

test('模型出的建议：记录来源、模型、提示词版本和时序', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id); // 读到 = 前端显示过
	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试'));
	const r = lastFeedback();
	assert.equal(r.source, 'model');
	assert.equal(r.model, 'p/m');
	assert.match(String(r.prompt), /^v/);
	assert.equal(r.shown, true);
	for (const k of ['readyMs', 'doneMs', 'replyMs']) assert.equal(typeof r[k], 'number', k);
	assert.ok(r.readyMs <= r.doneMs && r.doneMs <= r.replyMs);
});

test('前端没读到就被用户抢先发话：shown=false，且不进「已显示」口径', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await settle(); // 生成完了，但不读
	h.emit(session, turnStart());
	h.emit(session, userMsg('说点别的'));
	assert.equal(lastFeedback().shown, false);
	const stats = await statsOf(h);
	assert.equal(stats.total, 1);
	assert.equal(stats.shownTotal, 0);
});

test('本地选项：记录来源为 local，没有模型', async () => {
	resetFeedback();
	const h = await freshHarness();
	await h.writeConfig({ maxSuggestions: 3 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { assistant: 'A. 甲\nB. 乙\n选哪个？' });
	await waitForSuggestion(h, session.id);
	h.emit(session, turnStart());
	h.emit(session, userMsg('A'));
	const r = lastFeedback();
	assert.equal(r.source, 'local');
	assert.equal(r.model, undefined);
	assert.equal(r.match, 'exact');
	const stats = await statsOf(h);
	assert.equal(stats.shownTotal, 1);
	assert.equal(stats.shownCloseRate, 100);
});

// ---------- 2026-11-18：采用率（真实效用口径） ----------

const EVENT_ROUTE = '/api/suggest-bar/event';
const reportEvent = (h, sessionId, turn, action, index) => h.post(EVENT_ROUTE, { sessionId, turn, action, index });

test('点采用：下标记进反馈记录，采用率算 100%', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '先跑测试\n再提交' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	const early = await waitForFinal(h, session.id);

	await reportEvent(h, session.id, early.turn, 'adopt', 1);
	h.emit(session, turnStart());
	h.emit(session, userMsg('再提交'));

	const r = lastFeedback();
	assert.deepEqual(r.adopted, [1], '采用的下标要落进记录');
	assert.deepEqual(r.sent, []);
	assert.equal(r.match, 'exact', '逐字口径照旧');

	const stats = await statsOf(h);
	assert.equal(stats.adoptSample, 1);
	assert.equal(stats.adoptTurns, 1);
	assert.equal(stats.adoptRate, 100);
	assert.equal(stats.sentTurns, 0);
	assert.equal(stats.candShown, 2);
	assert.equal(stats.candAdopted, 1);
	assert.equal(stats.candAdoptRate, 50);
});

test('点发送：算用上了，但单独记在 sent 里', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '先跑测试\n再提交' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	const s = await waitForFinal(h, session.id);

	await reportEvent(h, session.id, s.turn, 'send', 0);
	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试'));

	const r = lastFeedback();
	assert.deepEqual(r.sent, [0]);
	assert.deepEqual(r.adopted, [], '发送不算采用');
	const stats = await statsOf(h);
	assert.equal(stats.adoptSample, 1);
	assert.equal(stats.adoptTurns, 0, '采用率为 0：没点采用');
	assert.equal(stats.sentTurns, 1);
});

test('同一条连续点两次采用，只记一次', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '先跑测试\n再提交' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	const s = await waitForFinal(h, session.id);

	await reportEvent(h, session.id, s.turn, 'adopt', 0);
	await reportEvent(h, session.id, s.turn, 'adopt', 0);
	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试'));

	assert.deepEqual(lastFeedback().adopted, [0]);
});

test('回合对不上的采用事件被忽略，不污染统计', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '先跑测试\n再提交' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	const s = await waitForFinal(h, session.id);

	const res = await reportEvent(h, session.id, s.turn + 5, 'adopt', 0);
	assert.equal(res.ok, false, '过期回合的上报要被拒');

	h.emit(session, turnStart());
	h.emit(session, userMsg('再提交'));
	assert.deepEqual(lastFeedback().adopted, []);
});

test('没有建议的会话上报被忽略（重启后恢复的卡片也算）', async () => {
	const h = await freshHarness();
	const res = await reportEvent(h, 'never-generated', 1, 'adopt', 0);
	assert.equal(res.ok, false);
});

test('老记录（没有 adopted 字段）不进采用率分母', async () => {
	writeFileSync(join(DATA_DIR, 'feedback.jsonl'), [
		JSON.stringify({ at: '2026-11-12T00:00:00.000Z', turn: 1, match: 'exact', index: 0, texts: ['a'], shown: true }),
		JSON.stringify({ at: '2026-11-12T00:00:01.000Z', turn: 2, match: 'miss', index: -1, texts: ['b'], shown: true }),
		JSON.stringify({ at: '2026-11-18T00:00:00.000Z', turn: 3, match: 'miss', index: -1, texts: ['c'], shown: true, adopted: [0], sent: [] }),
	].join('\n') + '\n', 'utf8');

	const stats = await statsOf(await freshHarness());
	assert.equal(stats.total, 3, '逐字口径照旧算全部');
	assert.equal(stats.adoptSample, 1, '只有带 adopted 的那条进采用率');
	assert.equal(stats.adoptRate, 100);
});

// ---------- 2026-11-15：流式出卡 ----------

test('流式：第 1 行写完就能读到整句，不等整段生成结束', async () => {
	const first = '先跑完所有回归测试再看失败日志';
	let release;
	const gate = new Promise((r) => { release = r; });
	const h = await freshHarness({
		reply: () => (async function* () {
			yield { type: 'text-delta', index: 0, text: first.slice(0, 5) };
			yield { type: 'text-delta', index: 0, text: `${first.slice(5)}\n再` };
			await gate; // 卡在第 2 行中间
			yield { type: 'text-delta', index: 0, text: '提交\n' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		})(),
	});
	await h.writeConfig({ maxSuggestions: 3, maxSuggestionChars: 10 });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	const early = await waitForSuggestion(h, session.id);
	assert.deepEqual(early.texts, [first], '半行「再」不该出');
	release();
	const startedAt = Date.now();
	let final;
	while (Date.now() - startedAt < 2000) {
		final = await h.readSuggestion(session.id);
		if (final && final.texts.length === 2) break;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.deepEqual(final.texts, [first, '再提交']);
});

test('流式：代码围栏没闭合时不出半截内容', async () => {
	let release;
	const gate = new Promise((r) => { release = r; });
	const h = await freshHarness({
		reply: () => (async function* () {
			yield { type: 'text-delta', index: 0, text: '```\n围栏里的东西\n' };
			await gate;
			yield { type: 'text-delta', index: 0, text: '```\n真正的建议\n' };
			yield { type: 'finish', reason: { kind: 'stop' } };
		})(),
	});
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await settle();
	assert.equal(await h.readSuggestion(session.id), null);
	release();
	const s = await waitForSuggestion(h, session.id);
	assert.deepEqual(s.texts, ['真正的建议']);
});

test('流式中途失败：先出的建议被撤掉，不留残卡', async () => {
	let release;
	const gate = new Promise((r) => { release = r; });
	const h = await freshHarness({
		reply: () => (async function* () {
			yield { type: 'text-delta', index: 0, text: '第一条\n' };
			await gate;
			throw new Error('boom');
		})(),
	});
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	assert.ok(await waitForSuggestion(h, session.id));
	release();
	await settle();
	assert.equal(await h.readSuggestion(session.id), null);
});


// ---------- 2026-11-27：会话上下文注入 / 真实曝光 / 省字量 / 历史召回 ----------

/** 模型实际收到的输入（整条 messages 序列化后找子串，不依赖内部结构）。 */
const inputTextOf = (call) => JSON.stringify(call.messages ?? []);
const todoWrite = (todos) => ({ type: 'todo/write', data: { todos } });
const goalChange = (goal) => ({ type: 'goal/change', data: { goal } });

test('会话有任务清单时，清单内容进入模型输入', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	h.emit(session, todoWrite([
		{ content: '备份干净包到临时目录', status: 'completed' },
		{ content: '把版本门推到新版本', status: 'in_progress' },
		{ content: '跑一遍预演验证', status: 'pending' },
	]));
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	const input = inputTextOf(h.streamCalls[0]);
	assert.ok(input.includes('把版本门推到新版本'), '进行中的条目应当进输入');
	assert.ok(input.includes('跑一遍预演验证'), '待办条目应当进输入');
	assert.ok(!input.includes('备份干净包到临时目录'), '已完成条目不再进输入');
	assert.ok(input.includes('已完成 1 项'), '完成数作为背景提示');
});

test('会话目标在进行中时进入输入；完成后不再进入', async () => {
	resetFeedback();
	const h = await freshHarness();
	const active = nextSession(ROUTE_A);
	h.emit(active, goalChange({ objective: '把五件事全部验证通过', phase: 'active' }));
	playTurn(h, active);
	await waitForSuggestion(h, active.id);
	assert.ok(inputTextOf(h.streamCalls[0]).includes('把五件事全部验证通过'));

	const done = nextSession(ROUTE_A);
	h.emit(done, goalChange({ objective: '已经做完的那件事', phase: 'complete' }));
	playTurn(h, done);
	await waitForSuggestion(h, done.id);
	assert.ok(!inputTextOf(h.streamCalls[1]).includes('已经做完的那件事'), '已完成的目标不该再当"当前目标"');
});

test('没有清单也没有目标时，输入里不出现上下文段（零额外成本）', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);
	const input = inputTextOf(h.streamCalls[0]);
	assert.ok(!input.includes('本会话任务清单'));
	assert.ok(!input.includes('会话目标'));
});

test('关掉 includeSessionContext 后清单不再进入输入', async () => {
	resetFeedback();
	const h = await freshHarness();
	await h.writeConfig({ includeSessionContext: false });
	const session = nextSession(ROUTE_A);
	h.emit(session, todoWrite([{ content: '这条不该出现', status: 'pending' }]));
	playTurn(h, session);
	await waitForSuggestion(h, session.id);
	assert.ok(!inputTextOf(h.streamCalls[0]).includes('这条不该出现'));
});

test('impression 事件：记为真实曝光，并与轮询取到的 shown 区分开', async () => {
	resetFeedback();
	const h = await freshHarness();
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForSuggestion(h, session.id);

	// 只轮询、没上报曝光 → impressed 应为 false
	h.emit(session, turnStart());
	h.emit(session, userMsg('别的话'));
	assert.equal(lastFeedback().impressed, false, '只是轮询取到不算看见');

	resetFeedback();
	const s2 = nextSession(ROUTE_A);
	playTurn(h, s2);
	await waitForSuggestion(h, s2.id);
	const ack = await h.post('/api/suggest-bar/event', { sessionId: s2.id, turn: 1, action: 'impression' });
	assert.equal(ack.ok, true);
	h.emit(s2, turnStart());
	h.emit(s2, userMsg('别的话'));
	assert.equal(lastFeedback().impressed, true);

	const stats = await statsOf(h);
	assert.equal(stats.impressedTotal, 1);
	assert.equal(typeof stats.impressedCloseRate, 'number');
});

test('点采用时记录省下的字数，并进统计', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '先跑测试\n再提交' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session);
	await waitForFinal(h, session.id);
	await h.post('/api/suggest-bar/event', { sessionId: session.id, turn: 1, action: 'adopt', index: 0 });
	h.emit(session, turnStart());
	h.emit(session, userMsg('先跑测试'));
	assert.equal(lastFeedback().adoptedChars, '先跑测试'.length);
	const stats = await statsOf(h);
	assert.equal(stats.charsSaved, '先跑测试'.length);
});

test('历史召回默认关闭：不加额外候选', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '甲\n乙\n丙' });
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { user: '改一下这个界面' });
	const s = await waitForFinal(h, session.id);
	assert.equal(s.texts.length, 3);
	assert.deepEqual(s.texts, ['甲', '乙', '丙']);
});

test('历史召回开启：情形相像时用历史里那句替换最后一条', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '甲\n乙\n丙' });
	await h.writeConfig({ historyRecall: true, maxSuggestionChars: 10 });
	const actual = '先把清单里那条跑一遍再汇报结果';
	// 预置一条带指纹的历史记录：上一句用户消息与本回合相同
	writeFileSync(join(DATA_DIR, 'feedback.jsonl'), `${JSON.stringify({
		at: new Date().toISOString(), turn: 1, match: 'miss', index: -1,
		actualLen: actual.length, actualHead: actual, texts: ['旧的'],
		adopted: [], sent: [], fingerprint: { userHead: '改一下这个界面', step: null },
	})}\n`, 'utf8');
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { user: '改一下这个界面' });
	const s = await waitForFinal(h, session.id);
	assert.equal(s.texts.length, 3, '条数上限不变');
	assert.equal(s.texts[2], actual, '最后一条换成历史里那句');
});

test('历史召回：没有够像的历史就不加', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '甲\n乙\n丙' });
	await h.writeConfig({ historyRecall: true });
	writeFileSync(join(DATA_DIR, 'feedback.jsonl'), `${JSON.stringify({
		at: new Date().toISOString(), turn: 1, match: 'miss', index: -1,
		actualLen: 20, actualHead: '完全不相干的一句话在这', texts: ['旧的'],
		adopted: [], sent: [], fingerprint: { userHead: '部署到生产环境那边', step: null },
	})}\n`, 'utf8');
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { user: '改一下这个界面' });
	const s = await waitForFinal(h, session.id);
	assert.deepEqual(s.texts, ['甲', '乙', '丙']);
});

test('历史召回跳过只保存开头的消息', async () => {
	resetFeedback();
	const h = await freshHarness({ reply: '甲\n乙\n丙' });
	await h.writeConfig({ historyRecall: true });
	const actualHead = '这是只保存了开头的历史消息';
	writeFileSync(join(DATA_DIR, 'feedback.jsonl'), `${JSON.stringify({
		actualLen: actualHead.length + 5, actualHead,
		fingerprint: { userHead: '改一下这个界面', step: null },
	})}\n`, 'utf8');
	const session = nextSession(ROUTE_A);
	playTurn(h, session, { user: '改一下这个界面' });
	const suggestion = await waitForFinal(h, session.id);
	assert.deepEqual(suggestion.texts, ['甲', '乙', '丙']);
});
