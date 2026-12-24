import { appendFileSync, existsSync, rmSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

// A local model; the tests never call a real provider. The latest user message decides: a line `call:<json>` calls the
// tool `{ name, arguments }`; "hold" waits until $TG_RELEASE exists or the turn is aborted; "fail" fails. A tool result
// gets `done`, anything else `answer:<text>`. Each request goes to $TG_MODEL_LOG: its tools, prompt, and messages.
const textOf = (content: any) => (typeof content === "string" ? content : (content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join(""));

export default function (pi: any) {
	pi.registerProvider("tg-test", {
		api: "tg-test-api",
		baseUrl: "http://127.0.0.1:1",
		apiKey: "local-test-only",
		models: [{ id: "fake", name: "Local fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 1000 }],
		streamSimple(model: any, context: any, options: any) {
			const stream = createAssistantMessageEventStream();
			const messages = context.messages.filter((message: any) => message.role !== "system");
			const last = messages.at(-1);
			const text = last.role === "user" ? textOf(last.content) : "";
			const head = context.messages.find((message: any) => message.role === "system");
			// The tools declared to the model, as pi-ai's getCurrentTools reads them.
			const tools = new Set<string>();
			for (const message of context.messages.filter((each: any) => each.role === "system")) {
				for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
				for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
			}
			if (process.env.TG_MODEL_LOG)
				appendFileSync(
					process.env.TG_MODEL_LOG,
					`${JSON.stringify({ tools: [...tools], sections: head?.sections ?? {}, messages: messages.map((message: any) => ({ role: message.role, text: textOf(message.content) })) })}\n`,
				);
			const line = text.split("\n").find((each: string) => each.startsWith("call:"));
			const call = line ? JSON.parse(line.slice(5)) : undefined;
			const fail = text.includes("fail");
			const output: any = {
				role: "assistant",
				content: call ? [{ type: "toolCall", id: `call-${Date.now()}`, name: call.name, arguments: call.arguments }] : [{ type: "text", text: last.role === "user" ? `answer:${text}` : "done" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: call ? "toolUse" : fail ? "error" : "stop",
				...(fail && { errorMessage: "provider down" }),
				timestamp: Date.now(),
			};
			const release = process.env.TG_RELEASE;
			queueMicrotask(async () => {
				stream.push({ type: "start", partial: output } as any);
				if (text.includes("hold") && release) {
					while (!existsSync(release) && !options?.signal?.aborted) await new Promise((resolve) => setTimeout(resolve, 20));
					rmSync(release, { force: true });
				}
				if (options?.signal?.aborted) stream.push({ type: "error", reason: "aborted", error: { ...output, stopReason: "aborted" } } as any);
				else if (fail) stream.push({ type: "error", reason: "error", error: output } as any);
				else stream.push({ type: "done", reason: output.stopReason, message: output } as any);
				stream.end();
			});
			return stream;
		},
	});
}
