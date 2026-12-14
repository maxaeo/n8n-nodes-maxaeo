import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

import {
	ApiError,
	ConnectionError,
	DEFAULT_BASE_URL,
	getTask,
	isDone,
	mentions,
	splitNames,
	submitTask,
	taskOutput,
	waitAll,
	type Api,
	type Json,
} from './core';

const PLATFORMS = [
	{ name: 'ChatGPT', value: 'chatgpt' },
	{ name: 'Claude', value: 'claude' },
	{ name: 'Copilot', value: 'copilot' },
	{ name: 'Gemini', value: 'gemini' },
	{ name: 'Google AI Mode', value: 'google-ai-mode' },
	{ name: 'Google AI Overview', value: 'google-ai-overview' },
	{ name: 'Grok', value: 'grok' },
	{ name: 'Perplexity', value: 'perplexity' },
];

const ASKING = { operation: ['ask', 'checkBrandMentions'] };

const citedOnlyOption: INodeProperties = {
	displayName: 'Cited Sources Only',
	name: 'citedOnly',
	type: 'boolean',
	default: true,
	description:
		'Whether to keep only the pages the answer cites. Platforms that do not mark citations keep every page they showed.',
};

const rawOption: INodeProperties = {
	displayName: 'Include Raw Task',
	name: 'includeRaw',
	type: 'boolean',
	default: false,
	description: 'Whether to add the full task object from the API under a "raw" field',
};

const properties: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		options: [
			{
				name: 'Ask',
				value: 'ask',
				description:
					'Ask an AI platform a question in its real web app and get the answer, cited pages and searches',
				action: 'Ask an AI platform a question',
			},
			{
				name: 'Check Brand Mentions',
				value: 'checkBrandMentions',
				description:
					'Ask a question and check which of your brand names the answer mentions, in what order, and which cited pages mention them',
				action: 'Check brand mentions in an AI answer',
			},
			{
				name: 'Get Task',
				value: 'getTask',
				description: 'Get the status and result of a task by its ID. Free.',
				action: 'Get a task',
			},
		],
		default: 'ask',
	},
	{
		displayName: 'Platform',
		name: 'platform',
		type: 'options',
		options: PLATFORMS,
		default: 'chatgpt',
		description:
			'The AI app to ask. Each successful answer costs credits (3 on most platforms); failed tasks are free. To pass another platform ID, use an expression.',
		displayOptions: { show: ASKING },
	},
	{
		displayName: 'Question',
		name: 'question',
		type: 'string',
		typeOptions: { rows: 2 },
		required: true,
		default: '',
		placeholder: 'e.g. best CRM for a 10-person startup',
		description: 'Ask it the way a real user would, up to 4096 characters',
		displayOptions: { show: ASKING },
	},
	{
		displayName: 'Brand Names',
		name: 'brands',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. HubSpot, Salesforce, Pipedrive',
		description:
			'Comma-separated names to look for in the answer (case-insensitive). Put your brand and your competitors here.',
		displayOptions: { show: { operation: ['checkBrandMentions'] } },
	},
	{
		displayName: 'Task ID',
		name: 'taskId',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. task_0123456789abcdef',
		displayOptions: { show: { operation: ['getTask'] } },
	},
	{
		displayName: 'Wait for Answer',
		name: 'wait',
		type: 'boolean',
		default: true,
		description:
			"Whether to wait until the answer is ready. If off, the node returns the task ID right away; read the answer later with 'Get Task'.",
		displayOptions: { show: { operation: ['ask'] } },
	},
	{
		displayName: 'Output Format',
		name: 'outputFormat',
		type: 'options',
		options: [
			{
				name: 'One Item per Brand',
				value: 'perBrand',
				description: 'One row per brand name, handy for spreadsheets',
			},
			{
				name: 'One Item per Question',
				value: 'perQuestion',
				description: 'One item with the answer and a list of brand results',
			},
		],
		default: 'perBrand',
		displayOptions: { show: { operation: ['checkBrandMentions'] } },
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: ASKING },
		options: [
			citedOnlyOption,
			{
				displayName: 'High Priority',
				name: 'highPriority',
				type: 'boolean',
				default: false,
				description: 'Whether to use the faster P1 queue. It costs twice the credits.',
			},
			rawOption,
			{
				displayName: 'Max Wait (Minutes)',
				name: 'maxWaitMinutes',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 60 },
				default: 15,
				description:
					"How long to wait for answers. Most arrive within 3 minutes. A task still running after this keeps running on MaxAEO; read it later with 'Get Task'.",
			},
			{
				displayName: 'Poll Interval (Seconds)',
				name: 'pollSeconds',
				type: 'number',
				typeOptions: { minValue: 5, maxValue: 120 },
				default: 15,
				description: 'How often to check whether the answers are ready',
			},
		],
	},
	{
		displayName: 'Options',
		name: 'getOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { operation: ['getTask'] } },
		options: [citedOnlyOption, rawOption],
	},
];

interface Pending {
	index: number;
	task: Json;
}

/** A task that ended without an answer, with a next step for the user. */
class TaskNotAnswered extends Error {
	hint: string;

	constructor(message: string, hint: string) {
		super(message);
		this.hint = hint;
	}
}

function describe(e: unknown): { message: string; description?: string } {
	if (e instanceof ApiError || e instanceof TaskNotAnswered) {
		return { message: e.message, description: e.hint || undefined };
	}
	if (e instanceof ConnectionError) {
		return {
			message: `Could not reach MaxAEO: ${e.message}`,
			description: 'Check the Base URL in the credential and your network, then run again.',
		};
	}
	return { message: e instanceof Error ? e.message : String(e) };
}

export class MaxAeo implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'MaxAEO',
		name: 'maxAeo',
		icon: { light: 'file:../../icons/maxaeo.svg', dark: 'file:../../icons/maxaeo.dark.svg' },
		group: ['transform'],
		version: [1],
		subtitle:
			'={{$parameter["operation"] + ($parameter["platform"] ? ": " + $parameter["platform"] : "")}}',
		description:
			'Ask ChatGPT, Perplexity, Gemini and other AI apps through their real web apps and check brand mentions',
		defaults: {
			name: 'MaxAEO',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'maxAeoApi',
				required: true,
			},
		],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const operation = this.getNodeParameter('operation', 0) as string;
		const credentials = await this.getCredentials('maxAeoApi');
		const baseUrl = String(credentials.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');

		const api: Api = {
			post: async (path, body, timeoutMs) =>
				await this.helpers.httpRequestWithAuthentication.call(this, 'maxAeoApi', {
					method: 'POST',
					url: baseUrl + path,
					body,
					json: true,
					timeout: timeoutMs,
				}),
			sleep: async (ms) => await sleep(ms),
		};

		const results: INodeExecutionData[][] = items.map(() => []);
		const fail = (index: number, e: unknown, extra: IDataObject = {}) => {
			const { message, description } = describe(e);
			if (this.continueOnFail()) {
				results[index] = [{ json: { error: message, ...extra }, pairedItem: { item: index } }];
				return;
			}
			throw new NodeOperationError(this.getNode(), message, { itemIndex: index, description });
		};

		if (operation === 'getTask') {
			for (let i = 0; i < items.length; i++) {
				try {
					const taskId = String(this.getNodeParameter('taskId', i)).trim();
					if (!taskId) throw new NodeOperationError(this.getNode(), "'Task ID' is empty");
					const opts = this.getNodeParameter('getOptions', i, {}) as IDataObject;
					const task = await getTask(api, taskId);
					const json = taskOutput(task, opts.citedOnly !== false);
					if (opts.includeRaw) json.raw = task;
					results[i] = [{ json: json as IDataObject, pairedItem: { item: i } }];
				} catch (e) {
					fail(i, e);
				}
			}
			return [results.flat()];
		}

		// Ask / Check Brand Mentions: submit every item first, then poll them together,
		// so a batch of questions takes about as long as the slowest one.
		const submitted: Pending[] = [];
		const firstOpts = this.getNodeParameter('options', 0, {}) as IDataObject;
		const waitSeconds = items.length === 1 ? 60 : undefined;
		for (let i = 0; i < items.length; i++) {
			try {
				const platform = String(this.getNodeParameter('platform', i)).trim();
				const question = String(this.getNodeParameter('question', i)).trim();
				if (!platform) throw new NodeOperationError(this.getNode(), "'Platform' is empty");
				if (!question) throw new NodeOperationError(this.getNode(), "'Question' is empty");
				if (operation === 'checkBrandMentions') {
					if (!splitNames(this.getNodeParameter('brands', i)).length) {
						throw new NodeOperationError(
							this.getNode(),
							"'Brand Names' is empty: enter at least one name",
						);
					}
				}
				const opts = this.getNodeParameter('options', i, {}) as IDataObject;
				const wait =
					operation === 'ask' ? (this.getNodeParameter('wait', i, true) as boolean) : true;
				const task = await submitTask(api, platform, question, {
					priority: opts.highPriority ? 1 : undefined,
					waitSeconds: wait ? waitSeconds : undefined,
				});
				submitted.push({ index: i, task });
			} catch (e) {
				fail(i, e);
			}
		}

		const needsWait =
			operation === 'checkBrandMentions' || (this.getNodeParameter('wait', 0, true) as boolean);
		let finished = submitted.map((s) => s.task);
		if (needsWait) {
			try {
				finished = await waitAll(api, finished, {
					intervalMs: Number(firstOpts.pollSeconds ?? 15) * 1000,
					timeoutMs: Number(firstOpts.maxWaitMinutes ?? 15) * 60000,
				});
			} catch (e) {
				for (const s of submitted) fail(s.index, e, { task_id: String(s.task.task_id ?? '') });
				return [results.flat()];
			}
		}

		submitted.forEach(({ index: i }, k) => {
			const task = finished[k];
			const opts = this.getNodeParameter('options', i, {}) as IDataObject;
			const out = taskOutput(task, opts.citedOnly !== false);
			const extra: IDataObject = { task_id: out.task_id as string, status: out.status as string };
			if (needsWait && !isDone(task)) {
				return fail(
					i,
					new TaskNotAnswered(
						`Task ${String(out.task_id)} is still ${String(out.status)} after ${String(firstOpts.maxWaitMinutes ?? 15)} minutes`,
						"It keeps running on MaxAEO and is charged only if it succeeds. Read it later with the 'Get Task' operation, or raise 'Max Wait (Minutes)'.",
					),
					extra,
				);
			}
			if (needsWait && out.status !== 'succeeded') {
				return fail(
					i,
					new TaskNotAnswered(
						`${String(out.platform)} did not answer (${String(out.status)}: ${String(out.error_code || 'no code')} ${String(out.error_message || '')})`.trim(),
						'No credits were charged. Run again later or try another platform.',
					),
					extra,
				);
			}
			if (opts.includeRaw) out.raw = task;
			if (operation === 'ask') {
				results[i] = [{ json: out as IDataObject, pairedItem: { item: i } }];
				return;
			}
			const brands = splitNames(this.getNodeParameter('brands', i));
			const found = mentions(task, brands);
			const format = this.getNodeParameter('outputFormat', i, 'perBrand') as string;
			if (format === 'perQuestion') {
				results[i] = [
					{
						json: {
							...out,
							brands_mentioned: found.filter((m) => m.mentioned).map((m) => m.brand),
							mentions: found,
						} as unknown as IDataObject,
						pairedItem: { item: i },
					},
				];
				return;
			}
			results[i] = found.map((m) => ({
				json: {
					brand: m.brand,
					mentioned: m.mentioned,
					rank: m.rank,
					mentioned_in_sources: m.sources,
					platform: out.platform,
					question: out.question,
					task_id: out.task_id,
					credits: out.credits,
					share_link: out.share_link,
				} as IDataObject,
				pairedItem: { item: i },
			}));
		});

		return [results.flat()];
	}
}
