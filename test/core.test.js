// Offline tests for the API logic. Run with `npm test` (builds first). No network, no credits.
const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../dist/nodes/MaxAeo/core.js');

const DONE = {
	task_id: 'task_1',
	platform: 'chatgpt',
	query: 'best crm',
	status: 'succeeded',
	credits: 3,
	share_link: 'https://chatgpt.com/share/abc',
	answer: 'Try Salesforce or HubSpot. HubSpot is free to start.',
	raw_result: {
		references: [
			{ rank: 1, title: 'HubSpot CRM review', url: 'https://www.a.com/hubspot', cited: true },
			{ rank: 2, title: 'Other', url: 'https://b.com', cited: false },
			{ rank: 3, title: 'No flag', url: 'https://c.com', domain: 'c.com' },
		],
		agentSteps: [
			{ type: 'search', queries: ['best crm', 'crm startup'] },
			{ type: 'thinking', content: 'x' },
			{ type: 'search', queries: ['best crm'] },
		],
	},
};

const ok = (ent) => ({ ret: 1, data: { ent } });
const err = (ret, en = 'err') => ({ ret, msg: JSON.stringify({ zh: 'zh-text', en }) });
const DROP = Symbol('drop');

/** A fake transport that answers from a script of [path, response] pairs. */
function fakeApi(script, extra = {}) {
	const calls = [];
	const sleeps = [];
	const api = {
		calls,
		sleeps,
		post: async (path, body, timeoutMs) => {
			calls.push({ path, body, timeoutMs });
			const [want, resp] = script.shift();
			assert.equal(path, want);
			if (resp === DROP) throw new Error('socket hang up');
			return resp;
		},
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		maxRetries: 2,
		...extra,
	};
	return api;
}

test('submit sends platform, query and options', async () => {
	const api = fakeApi([['/task/submit', ok({ task_id: 't', status: 'queued' })]]);
	const task = await core.submitTask(api, 'perplexity', 'q', { priority: 1, waitSeconds: 60 });
	assert.equal(task.task_id, 't');
	assert.deepEqual(api.calls[0].body, {
		platform: 'perplexity',
		query: 'q',
		priority: 1,
		wait_seconds: 60,
	});
	assert.equal(api.calls[0].timeoutMs, 30000 + 75000);
});

test('submit with ret=-1 finds the task instead of submitting twice', async () => {
	const now = 1_800_000_000_000;
	const api = fakeApi(
		[
			['/task/submit', err(-1)],
			['/task/key/list', ok({ items: [{ task_id: 'task_1' }] })],
			['/task/get', ok(DONE)],
		],
		{ now: () => now },
	);
	const task = await core.submitTask(api, 'chatgpt', '  best crm ');
	assert.equal(task.status, 'succeeded');
	assert.equal(api.calls.filter((c) => c.path === '/task/submit').length, 1);
	assert.deepEqual(api.calls[1].body, {
		keyword: 'best crm',
		platform: 'chatgpt',
		start_time: now / 1000 - 60,
		page_size: 5,
	});
});

test('submit after a dropped connection resubmits only if no task exists', async () => {
	const api = fakeApi([
		['/task/submit', DROP],
		['/task/key/list', ok({ items: [] })],
		['/task/submit', ok({ task_id: 't2', status: 'queued' })],
	]);
	const task = await core.submitTask(api, 'chatgpt', 'q');
	assert.equal(task.task_id, 't2');
	assert.deepEqual(api.sleeps, [1000]);
});

test('submit gives up after max retries when the connection keeps dropping', async () => {
	const api = fakeApi([
		['/task/submit', DROP],
		['/task/key/list', ok({ items: [] })],
		['/task/submit', DROP],
		['/task/key/list', ok({ items: [] })],
		['/task/submit', DROP],
	]);
	await assert.rejects(core.submitTask(api, 'chatgpt', 'q'), core.ConnectionError);
});

test('submit backs off on rate limits and retries', async () => {
	const api = fakeApi([
		['/task/submit', err(1024)],
		['/task/submit', err(1025)],
		['/task/submit', ok({ task_id: 't3', status: 'queued' })],
	]);
	const task = await core.submitTask(api, 'chatgpt', 'q');
	assert.equal(task.task_id, 't3');
	assert.deepEqual(api.sleeps, [15000, 30000]);
});

test('other API errors are final, typed and carry a hint', async () => {
	const api = fakeApi([['/task/submit', err(1023, 'Insufficient credits')]]);
	await assert.rejects(core.submitTask(api, 'chatgpt', 'q'), (e) => {
		assert.ok(e instanceof core.ApiError);
		assert.equal(e.ret, 1023);
		assert.match(e.message, /Insufficient credits/);
		assert.doesNotMatch(e.message, /zh-text/);
		assert.match(e.hint, /utm_source=n8n&utm_medium=integration/);
		return true;
	});
	assert.equal(api.calls.length, 1);
});

test('text/plain bodies are parsed and reads retry on connection drops', async () => {
	const api = fakeApi([
		['/task/get', DROP],
		['/task/get', JSON.stringify(ok(DONE))],
	]);
	const task = await core.getTask(api, 'task_1');
	assert.equal(task.answer, DONE.answer);
	assert.deepEqual(api.sleeps, [1000]);
});

test('non-JSON body is a connection problem', async () => {
	const api = fakeApi([
		['/task/get', '<html>bad gateway</html>'],
		['/task/get', '<html>bad gateway</html>'],
		['/task/get', '<html>bad gateway</html>'],
	]);
	await assert.rejects(core.getTask(api, 'x'), /Non-JSON response/);
});

test('waitAll polls only unfinished tasks until done', async () => {
	const api = fakeApi([
		['/task/get', ok({ task_id: 'a', status: 'running' })],
		['/task/get', ok({ ...DONE, task_id: 'a' })],
	]);
	const out = await core.waitAll(
		api,
		[
			{ task_id: 'a', status: 'queued' },
			{ ...DONE, task_id: 'b' },
		],
		{ intervalMs: 10 },
	);
	assert.deepEqual(
		out.map((t) => t.status),
		['succeeded', 'succeeded'],
	);
	assert.ok(api.calls.every((c) => c.body.task_id === 'a'));
	assert.deepEqual(api.sleeps, [10, 10]);
});

test('waitAll returns unfinished tasks at the deadline', async () => {
	let t = 0;
	const api = fakeApi([['/task/get', ok({ task_id: 'a', status: 'running' })]], {
		now: () => t,
		sleep: async () => {
			t += 1000;
		},
	});
	const out = await core.waitAll(api, [{ task_id: 'a', status: 'queued' }], {
		intervalMs: 1000,
		timeoutMs: 1000,
	});
	assert.equal(out[0].status, 'running');
	assert.equal(core.isDone(out[0]), false);
});

test('sources, citedOnly and search queries', () => {
	assert.equal(core.sources(DONE).length, 3);
	const cited = core.sources(DONE, true);
	assert.deepEqual(
		cited.map((c) => c.url),
		['https://www.a.com/hubspot', 'https://c.com'],
	);
	assert.equal(cited[0].domain, 'a.com');
	assert.equal(cited[1].cited, null);
	assert.deepEqual(core.searchQueries(DONE), ['best crm', 'crm startup']);
	assert.deepEqual(core.searchQueries({}), []);
});

test('mentions: rank is order of first appearance among the given names', () => {
	const m = core.mentions(DONE, ['HubSpot', 'Salesforce', 'Pipedrive']);
	assert.deepEqual(m, [
		{ brand: 'HubSpot', mentioned: true, rank: 2, sources: ['https://www.a.com/hubspot'] },
		{ brand: 'Salesforce', mentioned: true, rank: 1, sources: [] },
		{ brand: 'Pipedrive', mentioned: false, rank: null, sources: [] },
	]);
});

test('splitNames handles commas, newlines, arrays and duplicates', () => {
	assert.deepEqual(core.splitNames(' HubSpot, Salesforce\nHubSpot ,, '), ['HubSpot', 'Salesforce']);
	assert.deepEqual(core.splitNames(['A', ' B ', 'A']), ['A', 'B']);
	assert.deepEqual(core.splitNames(undefined), []);
});

test('taskOutput flattens a task and keeps the English error text', () => {
	const out = core.taskOutput(DONE);
	assert.equal(out.answer, DONE.answer);
	assert.equal(out.question, 'best crm');
	assert.equal(out.citations.length, 2);
	assert.equal(out.credits, 3);
	assert.equal(out.share_link, 'https://chatgpt.com/share/abc');
	const failed = core.taskOutput({
		task_id: 'f',
		status: 'failed',
		error_code: 'crawl_failed',
		error_message: JSON.stringify({ zh: 'zh-text', en: 'Crawl failed' }),
	});
	assert.equal(failed.error_message, 'Crawl failed');
	assert.match(core.failureMessage('crawl_failed', '平台抓取失败'), /^The platform didn't return/);
	assert.equal(core.failureMessage('something_new', '失败'), 'The task failed. Try again later.');
	assert.equal(failed.answer, '');
	assert.equal(failed.credits, 0);
});
