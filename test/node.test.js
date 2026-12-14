// Runs the built node's execute() against a fake n8n context and a fake MaxAEO API.
const test = require('node:test');
const assert = require('node:assert/strict');
const { NodeOperationError } = require('n8n-workflow');

const { MaxAeo } = require('../dist/nodes/MaxAeo/MaxAeo.node.js');
const { MaxAeoApi } = require('../dist/credentials/MaxAeoApi.credentials.js');

const BASE = 'https://maxaeo.ai/geoapi/geodata/developer';
const ok = (ent) => ({ ret: 1, data: { ent } });

const answered = (id, platform, query, answer) => ({
	task_id: id,
	platform,
	query,
	status: 'succeeded',
	credits: 3,
	answer,
	raw_result: {
		references: [
			{ rank: 1, title: 'Acme review', url: 'https://reviews.example/acme', cited: true },
			{ rank: 2, title: 'Unrelated', url: 'https://other.example', cited: false },
		],
		agentSteps: [{ type: 'search', queries: ['best crm 2026'] }],
	},
});

/**
 * Fake IExecuteFunctions. `params` is one object for all items or an array per item.
 * `handler(path, body)` returns the API response for each request.
 */
function context({ params, items = 1, handler, continueOnFail = false }) {
	const requests = [];
	const ctx = {
		requests,
		getInputData: () => Array.from({ length: items }, () => ({ json: {} })),
		getNodeParameter: (name, i, fallback) => {
			const p = Array.isArray(params) ? params[i] : params;
			return name in p ? p[name] : fallback;
		},
		getCredentials: async () => ({ apiKey: 'k_test', baseUrl: BASE + '/' }),
		getNode: () => ({
			id: '1',
			name: 'MaxAEO',
			type: 'n8n-nodes-maxaeo.maxAeo',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		continueOnFail: () => continueOnFail,
		helpers: {
			async httpRequestWithAuthentication(credentialType, opts) {
				assert.equal(credentialType, 'maxAeoApi');
				assert.equal(opts.method, 'POST');
				assert.ok(opts.url.startsWith(BASE + '/'), opts.url);
				const path = opts.url.slice(BASE.length);
				requests.push({ path, body: opts.body });
				return handler(path, opts.body);
			},
		},
	};
	return ctx;
}

const run = (ctx) => new MaxAeo().execute.call(ctx);

test('Ask waits for the answer and returns answer, citations, searches and credits', async () => {
	let polls = 0;
	const ctx = context({
		params: {
			operation: 'ask',
			platform: 'chatgpt',
			question: 'best crm',
			wait: true,
			options: { pollSeconds: 0.001 },
		},
		handler: (path, body) => {
			if (path === '/task/submit') return ok({ task_id: 't1', status: 'queued' });
			if (path === '/task/get') {
				polls++;
				return ok(
					polls < 2
						? { task_id: 't1', status: 'running' }
						: answered('t1', 'chatgpt', 'best crm', 'Acme is great.'),
				);
			}
			throw new Error('unexpected ' + path + JSON.stringify(body));
		},
	});
	const [out] = await run(ctx);
	assert.equal(out.length, 1);
	const j = out[0].json;
	assert.equal(j.task_id, 't1');
	assert.equal(j.answer, 'Acme is great.');
	assert.equal(j.credits, 3);
	assert.deepEqual(j.search_queries, ['best crm 2026']);
	assert.deepEqual(
		j.citations.map((c) => c.url),
		['https://reviews.example/acme'],
	);
	assert.equal(j.raw, undefined);
	assert.deepEqual(ctx.requests[0].body, {
		platform: 'chatgpt',
		query: 'best crm',
		wait_seconds: 60,
	});
	assert.deepEqual(out[0].pairedItem, { item: 0 });
});

test('Ask without waiting returns the queued task and does not poll', async () => {
	const ctx = context({
		params: {
			operation: 'ask',
			platform: 'perplexity',
			question: 'q',
			wait: false,
			options: { highPriority: true },
		},
		handler: () => ok({ task_id: 't2', status: 'queued', platform: 'perplexity', query: 'q' }),
	});
	const [out] = await run(ctx);
	assert.equal(out[0].json.status, 'queued');
	assert.equal(ctx.requests.length, 1);
	assert.deepEqual(ctx.requests[0].body, { platform: 'perplexity', query: 'q', priority: 1 });
});

test('a batch is submitted first, then polled together', async () => {
	const ctx = context({
		items: 2,
		params: [
			{
				operation: 'ask',
				platform: 'chatgpt',
				question: 'q1',
				wait: true,
				options: { pollSeconds: 0.001 },
			},
			{ operation: 'ask', platform: 'gemini', question: 'q2', wait: true, options: {} },
		],
		handler: (path, body) => {
			if (path === '/task/submit') return ok({ task_id: body.query, status: 'queued' });
			return ok(answered(body.task_id, 'x', body.task_id, 'answer ' + body.task_id));
		},
	});
	const [out] = await run(ctx);
	assert.deepEqual(
		ctx.requests.map((r) => r.path),
		['/task/submit', '/task/submit', '/task/get', '/task/get'],
	);
	assert.equal(ctx.requests[0].body.wait_seconds, undefined);
	assert.deepEqual(
		out.map((o) => o.json.answer),
		['answer q1', 'answer q2'],
	);
	assert.deepEqual(
		out.map((o) => o.pairedItem.item),
		[0, 1],
	);
});

test('Check Brand Mentions returns one item per brand by default', async () => {
	const ctx = context({
		params: {
			operation: 'checkBrandMentions',
			platform: 'chatgpt',
			question: 'best crm',
			brands: 'Acme, Globex, Initech',
			options: {},
		},
		handler: () => ok(answered('t3', 'chatgpt', 'best crm', 'Globex leads, then Acme.')),
	});
	const [out] = await run(ctx);
	assert.deepEqual(
		out.map((o) => [o.json.brand, o.json.mentioned, o.json.rank]),
		[
			['Acme', true, 2],
			['Globex', true, 1],
			['Initech', false, null],
		],
	);
	assert.deepEqual(out[0].json.mentioned_in_sources, ['https://reviews.example/acme']);
	assert.equal(out[0].json.task_id, 't3');
	assert.equal(ctx.requests.length, 1); // answered at submit, no polling
});

test('Check Brand Mentions can return one item per question', async () => {
	const ctx = context({
		params: {
			operation: 'checkBrandMentions',
			platform: 'gemini',
			question: 'best crm',
			brands: 'Acme, Initech',
			outputFormat: 'perQuestion',
			options: { includeRaw: true },
		},
		handler: () => ok(answered('t4', 'gemini', 'best crm', 'Acme.')),
	});
	const [out] = await run(ctx);
	assert.equal(out.length, 1);
	assert.deepEqual(out[0].json.brands_mentioned, ['Acme']);
	assert.equal(out[0].json.mentions.length, 2);
	assert.equal(out[0].json.answer, 'Acme.');
	assert.equal(out[0].json.raw.task_id, 't4');
});

test('a failed task stops the node with a clear next step', async () => {
	const ctx = context({
		params: { operation: 'ask', platform: 'grok', question: 'q', wait: true, options: {} },
		handler: () =>
			ok({
				task_id: 't5',
				platform: 'grok',
				status: 'failed',
				error_code: 'crawl_failed',
				error_message: JSON.stringify({ zh: 'zh-text', en: 'The page did not load' }),
			}),
	});
	await assert.rejects(run(ctx), (e) => {
		assert.ok(e instanceof NodeOperationError);
		assert.match(e.message, /grok did not answer \(failed: crawl_failed The page did not load\)/);
		assert.match(e.description, /No credits were charged/);
		return true;
	});
});

test('with Continue On Fail, problems become error items', async () => {
	const ctx = context({
		continueOnFail: true,
		items: 2,
		params: [
			{
				operation: 'ask',
				platform: 'chatgpt',
				question: 'q',
				wait: true,
				options: { maxWaitMinutes: 0 },
			},
			{ operation: 'ask', platform: 'chatgpt', question: '', wait: true, options: {} },
		],
		handler: () => ok({ task_id: 't6', status: 'running' }),
	});
	const [out] = await run(ctx);
	assert.equal(out.length, 2);
	assert.match(out[0].json.error, /Task t6 is still running/);
	assert.equal(out[0].json.task_id, 't6');
	assert.match(out[1].json.error, /'Question' is empty/);
});

test('API errors surface the English message and a hint', async () => {
	const ctx = context({
		params: { operation: 'getTask', taskId: 'nope', getOptions: {} },
		handler: () => ({ ret: 1030, msg: JSON.stringify({ zh: 'zh-text', en: 'Invalid API key' }) }),
	});
	await assert.rejects(run(ctx), (e) => {
		assert.match(e.message, /ret=1030: Invalid API key/);
		assert.match(e.description, /maxaeo\.ai\/developers\/\?utm_source=n8n&utm_medium=integration/);
		return true;
	});
});

test('Get Task returns the task, with all sources when Cited Sources Only is off', async () => {
	const ctx = context({
		params: { operation: 'getTask', taskId: ' t7 ', getOptions: { citedOnly: false } },
		handler: (path, body) => {
			assert.deepEqual(body, { task_id: 't7' });
			return ok(answered('t7', 'claude', 'q', 'hi'));
		},
	});
	const [out] = await run(ctx);
	assert.equal(out[0].json.citations.length, 2);
});

test('node and credential descriptions follow the package conventions', () => {
	const d = new MaxAeo().description;
	assert.equal(d.name, 'maxAeo');
	assert.equal(d.usableAsTool, true);
	const platform = d.properties.find((p) => p.name === 'platform');
	assert.deepEqual(
		platform.options.map((o) => o.value),
		[
			'chatgpt',
			'claude',
			'copilot',
			'gemini',
			'google-ai-mode',
			'google-ai-overview',
			'grok',
			'perplexity',
		],
	);
	const cred = new MaxAeoApi();
	assert.equal(cred.properties.find((p) => p.name === 'apiKey').typeOptions.password, true);
	assert.equal(
		cred.authenticate.properties.headers.Authorization,
		'=Bearer {{$credentials.apiKey}}',
	);
	assert.match(cred.documentationUrl, /utm_source=n8n&utm_medium=integration/);
});
