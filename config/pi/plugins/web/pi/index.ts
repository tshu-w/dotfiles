// web_search and web_fetch for Pi: the core's search and fetch (`core/web.ts`) with keys from Pi's environment, a fetched
// copy per Pi session, failures thrown as Pi's tools throw them, and output cut at Pi's limits with the full text in a
// temporary file, both notices in the text.
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { type TruncationResult, truncateHead, truncationNotice } from "../core/truncate.ts";
import { continuation, createWeb, DEFAULT_NUM_RESULTS, excerptPage, fetchRequest, formatSearchResults, type Keys, KEY_VARIABLES, MAX_EXCERPTS, MAX_NUM_RESULTS, TOOL_TEXTS, WebError, webError } from "../core/web.ts";

type TruncationMeta = { truncation?: TruncationResult; fullOutputPath?: string };
type WebSearchDetails = { phase: "searching" } | ({ count: number } & TruncationMeta);
type WebFetchDetails =
	| { phase: "fetching" }
	| ({ title: string; chars: number; total?: never } & TruncationMeta)
	| ({ title: string; chars: number; total: number; count: number; nextOffset?: number } & TruncationMeta);

const envKey = (name: string): string | null => process.env[name]?.trim() || null;
const keys = (): Keys => ({ exa: envKey(KEY_VARIABLES.exa), parallel: envKey(KEY_VARIABLES.parallel), jina: envKey(KEY_VARIABLES.jina), tavily: envKey(KEY_VARIABLES.tavily) });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export async function boundToolOutput(value: string): Promise<{ text: string } & TruncationMeta> {
	const truncation = truncateHead(value);
	if (!truncation.truncated) return { text: value };
	const fullOutputPath = join(await mkdtemp(join(tmpdir(), "pi-web-")), "output.txt");
	await writeFile(fullOutputPath, value, "utf8");
	const notice = `[${truncationNotice(value, truncation, fullOutputPath)}]`;
	return { text: truncation.content ? `${truncation.content}\n\n${notice}` : notice, truncation, fullOutputPath };
}

function renderToolCall(name: string, args: unknown, theme: Theme, resultReady = false): Text {
	const body = isRecord(args) ? Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${JSON.stringify(v) ?? String(v)}`).join(", ") : "";
	return new Text(theme.fg("toolTitle", theme.bold(name)) + theme.fg("text", `(${body})`) + (resultReady ? "\n" : ""), 0, 0);
}

function styleToolOutput(text: string, truncated: boolean, theme: Theme): string {
	if (!truncated) return theme.fg("toolOutput", text);
	const sep = Math.max(text.lastIndexOf("\n\n[Showing "), text.lastIndexOf("\n\n[Line "));
	const start = sep >= 0 ? sep + 2 : /^\[(?:Showing|Line) /.test(text) ? 0 : -1;
	if (start < 0) return theme.fg("toolOutput", text);
	const end = text.indexOf("\n", start), stop = end >= 0 ? end : text.length;
	return theme.fg("toolOutput", text.slice(0, start)) + theme.fg("warning", text.slice(start, stop)) + theme.fg("toolOutput", text.slice(stop));
}

function renderToolResult<D extends { phase?: string; truncation?: TruncationResult }>(
	result: { content: Array<{ type: string; text?: string }>; details?: D },
	opts: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	ctx: { isError: boolean; keyText: (k: "app.tools.expand") => string },
	defaultPhase: string,
	errorFallback: string,
	collapseView: (text: string, truncated: boolean) => { preview?: Text; header?: string; skipHidden?: boolean; extra?: string } | null,
): Component {
	if (opts.isPartial) return new Text(theme.fg("accent", result.details?.phase ?? defaultPhase), 0, 0);
	const textBlocks = result.content.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string");
	const text = textBlocks.map((c) => c.text).join("\n");
	if (ctx.isError) return new Text(theme.fg("error", textBlocks.length ? text : errorFallback), 0, 0);
	const truncated = result.details?.truncation?.truncated === true;
	const full = new Text(styleToolOutput(text, truncated, theme), 0, 0);
	const view = opts.expanded ? null : collapseView(text, truncated);
	if (!view) return full;
	return {
		render(width) {
			const base = view.preview ? view.preview.render(width) : [];
			const hidden = full.render(width).length - base.length;
			const tail = [
				...(view.header ? [view.header] : []),
				...(!view.skipHidden && hidden > 0 ? [theme.fg("muted", `... (${hidden} more lines, ${ctx.keyText("app.tools.expand")} to expand)`)] : []),
				...(view.extra ? [view.extra] : []),
			];
			return [...base, ...(tail.length ? new Text(tail.join("\n"), 0, 0).render(width) : [])];
		},
		invalidate() { view.preview?.invalidate(); full.invalidate(); },
	};
}

export default function (pi: ExtensionAPI) {
	const web = createWeb();
	pi.on("session_shutdown", () => web.clear());

	const webSearchParams = Type.Object({
		query: Type.String({ minLength: 1, pattern: "\\S", description: TOOL_TEXTS.search.query }),
		numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_NUM_RESULTS, description: TOOL_TEXTS.search.numResults })),
	}, { additionalProperties: false });

	pi.registerTool<typeof webSearchParams, WebSearchDetails>({
		name: "web_search",
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		label: "Web Search",
		description: TOOL_TEXTS.search.description,
		promptSnippet: TOOL_TEXTS.search.snippet,
		promptGuidelines: [...TOOL_TEXTS.search.guidelines],
		parameters: webSearchParams,
		async execute(_id, params, signal, onUpdate) {
			const query = params.query.trim();
			onUpdate?.({ content: [{ type: "text", text: `Searching: ${query}` }], details: { phase: "searching" } });
			try {
				const results = await web.search(keys, query, params.numResults ?? DEFAULT_NUM_RESULTS, signal);
				if (results.length === 0) return { content: [{ type: "text", text: "No results found." }], details: { count: 0 } };
				const { text, ...truncationMeta } = await boundToolOutput(formatSearchResults(results));
				return { content: [{ type: "text", text }], details: { count: results.length, ...truncationMeta } };
			} catch (err) {
				if (signal?.aborted) throw new Error("Search cancelled.");
				throw err instanceof WebError ? err : webError("Web search failed", err);
			}
		},
		renderCall: (args, theme, ctx) => renderToolCall("web_search", args, theme, !ctx.isPartial),
		renderResult: (result, opts, theme, ctx) => renderToolResult(result, opts, theme, ctx, "searching", "Web search failed", (text, truncated) => {
			if (result.details && "count" in result.details && result.details.count === 0) return null;
			return {
				preview: new Text(text.split("\n").filter((l) => l.startsWith("- ")).map((l) => theme.fg("toolOutput", l)).join("\n"), 0, 0),
				extra: truncated ? theme.fg("warning", "output truncated") : undefined,
			};
		}),
	});

	const webFetchParams = Type.Object({
		url: Type.String({ minLength: 1, pattern: "\\S", description: TOOL_TEXTS.fetch.url }),
		pattern: Type.Optional(Type.String({ minLength: 1, pattern: "\\S", description: TOOL_TEXTS.fetch.pattern })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_EXCERPTS, description: TOOL_TEXTS.fetch.limit })),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: TOOL_TEXTS.fetch.offset })),
	}, { additionalProperties: false });

	pi.registerTool<typeof webFetchParams, WebFetchDetails>({
		name: "web_fetch",
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		label: "Web Fetch",
		description: TOOL_TEXTS.fetch.description,
		promptSnippet: TOOL_TEXTS.fetch.snippet,
		parameters: webFetchParams,
		async execute(_id, params, signal, onUpdate, ctx) {
			const request = fetchRequest(params, signal);
			onUpdate?.({ content: [{ type: "text", text: `Fetching: ${request.url}` }], details: { phase: "fetching" } });
			const { title, content, excerpts } = await web.fetch(keys, ctx.sessionManager.getSessionId(), request, signal);
			try {
				if (excerpts && request.pattern) {
					const page = excerptPage({ title, content, excerpts }, request.pattern, request.offset, request.limit);
					const { text, ...truncationMeta } = await boundToolOutput(page.text);
					const more = page.nextOffset !== undefined ? `\n\n[${continuation(page.total - page.nextOffset, page.nextOffset)}]` : "";
					return {
						content: [{ type: "text", text: text + more }],
						details: { title, chars: content.length, total: page.total, count: page.page.length, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), ...truncationMeta },
					};
				}
				const { text, ...truncationMeta } = await boundToolOutput(`Title: ${title}\n\n${content}`);
				return { content: [{ type: "text", text }], details: { title, chars: content.length, ...truncationMeta } };
			} catch (err) {
				if (signal?.aborted) throw new Error("Fetch cancelled.");
				throw webError("Web fetch failed", err);
			}
		},
		renderCall: (args, theme, ctx) => renderToolCall("web_fetch", args, theme, !ctx.isPartial),
		renderResult: (result, opts, theme, ctx) => renderToolResult(result, opts, theme, ctx, "fetching", "Web fetch failed", (_text, truncated) => {
			const completed = result.details && "title" in result.details ? result.details : undefined;
			const excerpt = completed && completed.total !== undefined ? completed : undefined;
			const meta = `${completed?.chars ?? 0} chars${excerpt ? (excerpt.total === 0 ? ", no matches" : `, ${excerpt.count} of ${excerpt.total} matching excerpts`) : ""}`;
			return {
				header: theme.fg("success", completed?.title || "Fetched") + theme.fg("muted", ` (${meta}`) + (truncated ? theme.fg("warning", ", truncated") : "") + theme.fg("muted", ")"),
				skipHidden: excerpt?.count === 0,
				extra: excerpt?.nextOffset !== undefined ? theme.fg("dim", `[${continuation(excerpt.total - excerpt.nextOffset, excerpt.nextOffset)}]`) : undefined,
			};
		}),
	});
}
