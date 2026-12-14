# n8n-nodes-maxaeo

An [n8n](https://n8n.io/) community node for [MaxAEO](https://maxaeo.ai/ai-visibility-api/?utm_source=n8n&utm_medium=integration). It asks **ChatGPT, Perplexity, Gemini, Claude, Grok, Copilot, Google AI Mode and Google AI Overviews** a question **through their real web apps** and returns what a user sees there: the answer, the pages it cites and the web searches the AI ran.

Use it to:

- **Track AI visibility every week.** Ask the questions your buyers ask, check whether ChatGPT and Perplexity mention your brand and your competitors, and post the result to Slack or append it to a Google Sheet.
- **Find the pages AI cites** for your category, so you know which reviews, lists and forums to get into.
- **Give an n8n AI Agent real AI-search answers** as a tool (the node is `usableAsTool`).

Pay per answer, no subscription: new accounts get **100 free credits**, most platforms cost 3 credits per answer, and failed or canceled tasks are free. [Get an API key](https://maxaeo.ai/developers/?utm_source=n8n&utm_medium=integration).

[Installation](#installation) · [Credentials](#credentials) · [Operations](#operations) · [Example workflow](#example-workflow) · [Notes](#notes) · [Development](#development)

## Installation

Self-hosted n8n: open **Settings → Community Nodes → Install**, enter `n8n-nodes-maxaeo`, accept the risk notice and install. See the n8n guide to [installing community nodes](https://docs.n8n.io/integrations/community-nodes/installation/).

Queue mode or Docker without the UI installer: install the package in your n8n custom nodes folder (`~/.n8n/nodes`):

```bash
cd ~/.n8n/nodes && npm install n8n-nodes-maxaeo
```

Then restart n8n and search for **MaxAEO** in the nodes panel.

## Credentials

Create a **MaxAEO API** credential:

| Field    | Value                                                                                                                                                           |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API Key  | Your key from the [MaxAEO developer console](https://maxaeo.ai/developers/?utm_source=n8n&utm_medium=integration). It is sent as `Authorization: Bearer <key>`. |
| Base URL | Leave the default `https://maxaeo.ai/geoapi/geodata/developer`.                                                                                                 |

The credential test calls the free `/platforms/get` endpoint and fails if the key is invalid. Testing costs nothing.

## Operations

### Ask

Ask one platform one question and wait for the answer.

| Parameter       | Notes                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform        | ChatGPT, Claude, Copilot, Gemini, Google AI Mode, Google AI Overview, Grok, Perplexity. Use an expression to pass any other platform ID the API supports.                     |
| Question        | Ask it the way a real user would (up to 4096 characters).                                                                                                                     |
| Wait for Answer | On by default. Off returns the task ID right away; read it later with **Get Task**.                                                                                           |
| Options         | `Max Wait (Minutes)` (default 15), `Poll Interval (Seconds)` (default 15), `Cited Sources Only` (default on), `High Priority` (faster queue, 2× credits), `Include Raw Task`. |

Output, one item per input item:

```json
{
	"task_id": "task_…",
	"platform": "chatgpt",
	"question": "best CRM for a 10-person startup",
	"status": "succeeded",
	"answer": "For a 10-person startup, HubSpot … (Markdown)",
	"citations": [
		{
			"position": 1,
			"title": "Best CRM software 2026",
			"url": "https://…",
			"domain": "…",
			"cited": true
		}
	],
	"search_queries": ["best crm small business 2026"],
	"credits": 3,
	"share_link": "https://…"
}
```

`cited` is `true` when the answer cites the page, `false` when the platform showed it without citing it, and `null` when the platform does not say.

### Check Brand Mentions

Ask a question, then check which of your **Brand Names** (comma-separated, case-insensitive) appear in the answer.

- **One Item per Brand** (default, good for spreadsheets): `brand`, `mentioned`, `rank`, `mentioned_in_sources`, `platform`, `question`, `task_id`, `credits`, `share_link`.
- **One Item per Question**: the full Ask output plus `brands_mentioned` and a `mentions` list.

`rank` is the order of first appearance **among the names you gave**, not a position in the AI's full list. If the answer names Salesforce and then HubSpot, and you entered `HubSpot, Salesforce`, Salesforce is rank 1 and HubSpot rank 2. `mentioned_in_sources` lists the shown pages whose title, URL or snippet contains the name.

### Get Task

Read a task by its ID: status, and once it succeeded, the same output as Ask. Free.

## Example workflow

[`examples/weekly-brand-check.json`](examples/weekly-brand-check.json): every Monday at 9:00, ask 2 questions on ChatGPT, Perplexity and Google AI Mode, check 4 brand names and post one Slack message per answer. Import it with **Workflows → Import from File**, then pick your MaxAEO and Slack credentials and edit the question list in the **Questions** node.

```
Schedule Trigger → Code (questions × platforms) → MaxAEO: Check Brand Mentions → Slack
```

Six answers cost about 18 credits per run. To keep a history, replace the Slack node with **Google Sheets → Append Row** and switch the MaxAEO node to **One Item per Brand**.

## Notes

- **No double charging.** Submitting is not idempotent, so if the network drops or the API answers `ret=-1` while submitting, the node first looks the task up by question text and only resubmits if none exists. This is the same logic as the official [Python](https://pypi.org/project/maxaeo/) and [Node.js](https://www.npmjs.com/package/maxaeo) SDKs.
- **Batches run in parallel.** With many input items, the node submits all questions first and then polls them together, so a batch takes about as long as its slowest answer (most arrive within 3 minutes).
- **Timeouts.** A task still running after `Max Wait (Minutes)` is reported with its task ID; it keeps running on MaxAEO and is charged only if it succeeds, so read it later with Get Task instead of asking again. If your n8n instance sets an execution timeout, keep it above the max wait.
- **Errors** show the API's English message and what to do next (invalid key, out of credits, rate limited, platform under maintenance). Turn on **Settings → On Error → Continue** to get them as items instead of stopping the workflow.
- Rate limits (`1024`, `1025`) are retried with backoff. Read-only calls are retried on network problems.

## Compatibility

Built with `@n8n/node-cli` 1.5 and tested against `n8n-workflow` 3.x. Requires an n8n version that supports community nodes (1.x or later).

## Development

```bash
npm install
npm run build
npm run lint
npm test        # offline tests with a fake API: no network, no credits
npm run dev     # starts n8n with this node loaded
```

## Links

- [MaxAEO AI Visibility API](https://maxaeo.ai/ai-visibility-api/?utm_source=n8n&utm_medium=integration)
- [API docs](https://maxaeo.ai/docs/developers/?utm_source=n8n&utm_medium=integration)
- [Pricing](https://maxaeo.ai/developers/pricing?utm_source=n8n&utm_medium=integration)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- Support: support@maxaeo.ai

## License

[MIT](LICENSE.md)
