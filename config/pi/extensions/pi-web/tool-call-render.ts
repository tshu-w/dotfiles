import { Text } from "@earendil-works/pi-tui";

type ToolCallTheme = {
	bold(text: string): string;
	fg(color: "toolTitle" | "text", text: string): string;
};

function renderValue(value: unknown): string {
	return JSON.stringify(value) ?? String(value);
}

export function renderToolCall(name: string, args: unknown, theme: ToolCallTheme, resultReady = false): Text {
	const entries = typeof args === "object" && args !== null && !Array.isArray(args)
		? Object.entries(args).filter(([, value]) => value !== undefined)
		: [];
	let text = theme.fg("toolTitle", theme.bold(name)) + theme.fg("text", "(");
	for (const [index, [key, value]] of entries.entries()) {
		if (index > 0) text += theme.fg("text", ", ");
		text += theme.fg("text", `${key}=${renderValue(value)}`);
	}
	return new Text(text + theme.fg("text", ")") + (resultReady ? "\n" : ""), 0, 0);
}
