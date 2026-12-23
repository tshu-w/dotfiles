// Output cut at Pi's limits, as Pi's tools cut theirs: whole lines from the start, at most 2,000 lines and 50KB, and the
// notice naming what was kept (pi-coding-agent's core/tools/truncate.ts, MIT, © Mario Zechner). Pi Roam's API has no
// such cut, so the core keeps its own, and both hosts use it.

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;

export interface TruncationResult {
	content: string;
	truncated: boolean;
	truncatedBy: "lines" | "bytes" | null;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	lastLinePartial: boolean;
	firstLineExceedsLimit: boolean;
	maxLines: number;
	maxBytes: number;
}

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** The first lines of `content` within the limits, never part of a line; none when the first line alone is too long. */
export function truncateHead(content: string, options: { maxLines?: number; maxBytes?: number } = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = content.length === 0 ? [] : content.split("\n");
	if (content.endsWith("\n")) lines.pop();
	const totalLines = lines.length;
	const result = { totalLines, totalBytes, lastLinePartial: false, maxLines, maxBytes };
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return { ...result, content, truncated: false, truncatedBy: null, outputLines: totalLines, outputBytes: totalBytes, firstLineExceedsLimit: false };
	}
	if (Buffer.byteLength(lines[0]!, "utf-8") > maxBytes) {
		return { ...result, content: "", truncated: true, truncatedBy: "bytes", outputLines: 0, outputBytes: 0, firstLineExceedsLimit: true };
	}
	const kept: string[] = [];
	let bytes = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const lineBytes = Buffer.byteLength(lines[i]!, "utf-8") + (i > 0 ? 1 : 0);
		if (bytes + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}
		kept.push(lines[i]!);
		bytes += lineBytes;
	}
	if (kept.length >= maxLines && bytes <= maxBytes) truncatedBy = "lines";
	const output = kept.join("\n");
	return { ...result, content: output, truncated: true, truncatedBy, outputLines: kept.length, outputBytes: Buffer.byteLength(output, "utf-8"), firstLineExceedsLimit: false };
}

/** What a cut kept, as Pi's tools say it, and where the whole text is when it was written to a file. */
export function truncationNotice(text: string, truncation: TruncationResult, fullOutputPath?: string): string {
	const summary = truncation.firstLineExceedsLimit
		? `Line 1 is ${formatSize(Buffer.byteLength(text.split("\n")[0]!, "utf8"))}, exceeds ${formatSize(truncation.maxBytes)} limit.`
		: `Showing lines 1-${truncation.outputLines} of ${truncation.totalLines}${truncation.truncatedBy === "bytes" ? ` (${formatSize(truncation.maxBytes)} limit)` : ""}.`;
	return fullOutputPath ? `${summary} Full output: ${fullOutputPath}` : summary;
}
