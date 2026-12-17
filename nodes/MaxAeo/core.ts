// MaxAEO API logic with no n8n imports, so it can be tested with a fake transport.
// Mirrors the official SDKs (pip install maxaeo / npm install maxaeo): same retries,
// same double-charge protection on submit, same mention matching.

export const DEFAULT_BASE_URL = 'https://maxaeo.ai/geoapi/geodata/developer';
export const SIGNUP_URL = 'https://maxaeo.ai/developers/?utm_source=n8n&utm_medium=integration';
export const PRICING_URL =
	'https://maxaeo.ai/developers/pricing?utm_source=n8n&utm_medium=integration';

const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);

export type Json = Record<string, unknown>;

/** Sends one POST and returns the JSON body (object or text). Throws on network or HTTP failure. */
export type PostFn = (path: string, body: Json, timeoutMs: number) => Promise<unknown>;
export type SleepFn = (ms: number) => Promise<void>;

export interface Api {
	post: PostFn;
	sleep: SleepFn;
	now?: () => number;
	timeoutMs?: number;
	maxRetries?: number;
}

export class ConnectionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ConnectionError';
	}
}

const HINTS: Record<number, string> = {
	1030: `Check the API key in the MaxAEO credential. New accounts get 100 free credits: ${SIGNUP_URL}`,
	1023: `Top up credits at ${PRICING_URL}`,
	1024: 'Too many tasks are running for this key. Wait a few minutes or lower the batch size.',
	1025: 'Too many submissions in a short time. Wait a minute and run again.',
	1029: 'This platform is unsupported or under maintenance right now. Try another platform or run again later.',
	1031: 'Check the task ID. Tasks can only be read with the API key that created them.',
};

export class ApiError extends Error {
	ret: number;

	hint: string;

	constructor(ret: number, message: string) {
		super(`MaxAEO returned ret=${ret}: ${message}`);
		this.name = 'ApiError';
		this.ret = ret;
		this.hint = HINTS[ret] ?? '';
	}

	get isRateLimit(): boolean {
		return this.ret === 1024 || this.ret === 1025;
	}
}

/** The API sends msg as a JSON string {"zh": ..., "en": ...}; keep the English text. */
export function englishMessage(msg: unknown): string {
	if (msg && typeof msg === 'object') {
		const m = msg as Json;
		return String(m.en ?? m.zh ?? '');
	}
	const text = String(msg ?? '');
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === 'object') {
			const m = parsed as Json;
			return String(m.en || m.zh || text);
		}
	} catch {
		// plain text message
	}
	return text;
}

const FAILURE_TEXT: Record<string, string> = {
	crawl_failed: "The platform didn't return a usable answer. Run it again, or try another platform.",
	credential_invalid: 'The API key was disabled, deleted or expired before the task ran.',
	crawler_rejected: 'This platform is not supported any more.',
	crawler_invalid_request: 'The request was rejected. Check the question and the country.',
	crawl_canceled: 'The task was canceled.',
};

/** Why a task failed, in English: the API may word error_message in Chinese. */
export function failureMessage(code: unknown, msg: unknown): string {
	const text = englishMessage(msg);
	if (text && !/[\u4e00-\u9fff]/.test(text)) return text;
	return FAILURE_TEXT[String(code ?? '')] ?? 'The task failed. Try again later.';
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

async function call(api: Api, path: string, body: Json, timeoutMs?: number): Promise<Json> {
	let data: unknown;
	let networkProblem: unknown;
	try {
		data = await api.post(path, body, timeoutMs ?? api.timeoutMs ?? 30000);
	} catch (e) {
		networkProblem = e;
	}
	if (networkProblem !== undefined) {
		const reason =
			networkProblem instanceof Error ? networkProblem.message : String(networkProblem);
		throw new ConnectionError(`${reason} (${path})`);
	}
	if (typeof data === 'string') data = parseJson(data); // Content-Type may be text/plain
	if (!data || typeof data !== 'object')
		throw new ConnectionError(`Non-JSON response from ${path}`);
	const res = data as Json;
	if (res.ret !== 1) throw new ApiError(Number(res.ret), englishMessage(res.msg));
	const ent = ((res.data ?? {}) as Json).ent;
	return (ent ?? {}) as Json;
}

function isRetryable(e: unknown): boolean {
	return e instanceof ConnectionError || (e instanceof ApiError && e.ret === -1);
}

/** Read-only calls are safe to retry on network errors and ret=-1. */
async function read(api: Api, path: string, body: Json): Promise<Json> {
	const maxRetries = api.maxRetries ?? 3;
	for (let attempt = 0; ; attempt++) {
		let problem: unknown;
		try {
			return await call(api, path, body);
		} catch (e) {
			problem = e;
		}
		if (!isRetryable(problem) || attempt >= maxRetries) throw problem;
		await api.sleep(1000 * 2 ** attempt);
	}
}

export interface SubmitOptions {
	priority?: number;
	waitSeconds?: number;
}

/**
 * Submit one question to one platform. Submitting is not idempotent: if the outcome is
 * unknown (network error or ret=-1) the task is looked up by question text before
 * submitting again, so one call is never charged twice.
 */
export async function submitTask(
	api: Api,
	platform: string,
	query: string,
	opts: SubmitOptions = {},
): Promise<Json> {
	const body: Json = { platform, query };
	if (opts.priority !== undefined) body.priority = opts.priority;
	if (opts.waitSeconds !== undefined) body.wait_seconds = opts.waitSeconds;
	const maxRetries = api.maxRetries ?? 3;
	const timeoutMs = (api.timeoutMs ?? 30000) + ((opts.waitSeconds ?? 0) + 15) * 1000;
	const now = api.now ?? Date.now;
	const started = Math.floor(now() / 1000) - 60;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		let problem: unknown;
		try {
			return await call(api, '/task/submit', body, timeoutMs);
		} catch (e) {
			problem = e;
		}
		if (problem instanceof ApiError && problem.isRateLimit) {
			if (attempt >= maxRetries) throw problem;
			await api.sleep(15000 * 2 ** attempt);
			continue;
		}
		// Anything other than "outcome unknown" (network problem or ret=-1) is final.
		if (!isRetryable(problem)) throw problem;
		if (problem instanceof ConnectionError && attempt >= maxRetries) throw problem;
		const found = ((
			await read(api, '/task/key/list', {
				keyword: query.trim().slice(0, 256),
				platform,
				start_time: started,
				page_size: 5,
			})
		).items ?? []) as Json[];
		if (found.length) return getTask(api, String(found[0].task_id));
		await api.sleep(1000 * 2 ** attempt);
	}
	throw new ConnectionError('Submit failed after retries; no task was created');
}

/** Latest status and, once succeeded, the answer and sources. Free. */
export async function getTask(api: Api, taskId: string): Promise<Json> {
	return read(api, '/task/get', { task_id: taskId });
}

export function isDone(task: Json): boolean {
	return TERMINAL.has(String(task.status ?? ''));
}

/**
 * Poll every unfinished task until all are done or the deadline passes. Tasks still
 * running at the deadline are returned as they are (check isDone).
 */
export async function waitAll(
	api: Api,
	tasks: Json[],
	{ intervalMs = 15000, timeoutMs = 900000 } = {},
): Promise<Json[]> {
	const now = api.now ?? Date.now;
	const deadline = now() + timeoutMs;
	const out = [...tasks];
	for (;;) {
		const pending = out.map((t, i) => (isDone(t) ? -1 : i)).filter((i) => i >= 0);
		if (!pending.length || now() >= deadline) return out;
		await api.sleep(intervalMs);
		for (const i of pending) out[i] = await getTask(api, String(out[i].task_id));
	}
}

export interface Citation {
	position: number;
	title: string;
	url: string;
	domain: string;
	cited: boolean | null;
}

function cleanUrl(url: unknown): string {
	const u = String(url ?? '').trim();
	return /^https?:\/\//i.test(u) ? u : '';
}

function hostOf(url: string): string {
	const m = /^https?:\/\/([^/:?#]+)/i.exec(url);
	const host = m ? m[1].toLowerCase() : '';
	return host.startsWith('www.') ? host.slice(4) : host;
}

function references(task: Json): Json[] {
	const raw = (task.raw_result ?? {}) as Json;
	const refs = raw.references;
	return Array.isArray(refs) ? (refs.filter((r) => r && typeof r === 'object') as Json[]) : [];
}

/** The pages the platform showed. citedOnly keeps those cited in the answer
 * (platforms that don't make the distinction are kept). */
export function sources(task: Json, citedOnly = false): Citation[] {
	return references(task)
		.filter((r) => !citedOnly || r.cited !== false)
		.map((r, i) => {
			const url = cleanUrl(r.url);
			return {
				position: Number(r.rank) || i + 1,
				title: String(r.title ?? ''),
				url,
				domain: String(r.domain ?? '') || hostOf(url),
				cited: typeof r.cited === 'boolean' ? r.cited : null,
			};
		});
}

/** The web searches the AI ran before answering. */
export function searchQueries(task: Json): string[] {
	const raw = (task.raw_result ?? {}) as Json;
	const steps = Array.isArray(raw.agentSteps) ? (raw.agentSteps as Json[]) : [];
	const out: string[] = [];
	for (const s of steps) {
		if (s?.type !== 'search' || !Array.isArray(s.queries)) continue;
		for (const q of s.queries as unknown[]) {
			const text = String(q);
			if (!out.includes(text)) out.push(text);
		}
	}
	return out;
}

export interface Mention {
	brand: string;
	mentioned: boolean;
	rank: number | null;
	sources: string[];
}

/**
 * Where each name first appears in the answer and which sources mention it.
 * `rank` is the order of first appearance among the given names that appear,
 * not a position in the AI's full list.
 */
export function mentions(task: Json, names: string[]): Mention[] {
	const answer = String(task.answer ?? '').toLowerCase();
	const refs = references(task);
	const rows = names.map((brand) => {
		const n = brand.toLowerCase();
		const pos = answer.indexOf(n);
		const hits = refs
			.filter((r) =>
				['title', 'url', 'domain', 'source', 'snippet']
					.map((k) => String(r[k] ?? ''))
					.join(' ')
					.toLowerCase()
					.includes(n),
			)
			.map((r) => String(r.url || r.title || ''));
		return { brand, mentioned: pos >= 0, rank: null as number | null, sources: hits, pos };
	});
	rows
		.filter((r) => r.mentioned)
		.sort((a, b) => a.pos - b.pos)
		.forEach((r, i) => (r.rank = i + 1));
	return rows.map(({ brand, mentioned, rank, sources: s }) => ({
		brand,
		mentioned,
		rank,
		sources: s,
	}));
}

/** Comma or newline separated names, or an array from an expression, de-duplicated. */
export function splitNames(raw: unknown): string[] {
	const items = Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(/[,\n]/);
	const out: string[] = [];
	for (const item of items) {
		const name = item.trim();
		if (name && !out.includes(name)) out.push(name);
	}
	return out;
}

/** Flat, workflow-friendly view of a task. */
export function taskOutput(task: Json, citedOnly = true): Json {
	const status = String(task.status ?? '');
	const succeeded = status === 'succeeded';
	const out: Json = {
		task_id: String(task.task_id ?? ''),
		platform: String(task.platform ?? ''),
		question: String(task.query ?? ''),
		status,
		answer: succeeded ? String(task.answer ?? '') : '',
		citations: succeeded ? sources(task, citedOnly) : [],
		search_queries: succeeded ? searchQueries(task) : [],
		credits: Number(task.credits ?? 0),
		share_link: cleanUrl(task.share_link),
	};
	if (status === 'failed' || status === 'canceled') {
		out.error_code = String(task.error_code ?? '');
		out.error_message = failureMessage(task.error_code, task.error_message);
	}
	return out;
}
