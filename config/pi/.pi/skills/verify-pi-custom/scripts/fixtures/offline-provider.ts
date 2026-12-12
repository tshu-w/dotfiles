import { writeFileSync } from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function baseAssistant(model: Model<any>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: "stop",
    timestamp: Date.now(),
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

export default function verifyOfflineProvider(pi: ExtensionAPI): void {
  // Sink MCP server registrations so --no-mcp runs never spawn host MCP servers or emit missing-connector errors.
  pi.on("mcp_servers_change", () => {});

  let callSeq = 0;

  pi.registerProvider("verify-offline", {
    name: "Verify Offline",
    api: "verify-offline",
    baseUrl: "http://verify-offline.invalid",
    apiKey: "verify-offline",
    models: [
      {
        id: "stub",
        name: "Verify Offline Stub",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
      },
    ],
    streamSimple(model: Model<any>, transcript: TranscriptContext) {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const messages = transcript.messages.filter((m) => m.role !== "system");
        const last = messages.at(-1);
        const output = baseAssistant(model);
        stream.push({ type: "start", partial: output });

        if (last?.role === "user") {
          const text = messageText(last.content).trim();
          if (text.startsWith("BASH:")) {
            const command = text.slice("BASH:".length).trim();
            const toolCall = { type: "toolCall" as const, id: `verify-call-${++callSeq}`, name: "bash", arguments: { command } };
            output.content.push(toolCall);
            output.stopReason = "toolUse";
            stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
            stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
            stream.push({ type: "done", reason: "toolUse", message: output });
            stream.end();
            return;
          }
          if (text.startsWith("QUESTIONNAIRE:")) {
            const toolCall = {
              type: "toolCall" as const,
              id: `verify-call-${++callSeq}`,
              name: "questionnaire",
              arguments: {
                questions: [
                  {
                    id: "q1",
                    label: "Mode",
                    prompt: "Select verification mode",
                    options: [{ value: "rpc", label: "RPC" }],
                  },
                ],
              },
            };
            output.content.push(toolCall);
            output.stopReason = "toolUse";
            stream.push({ type: "toolcall_start", contentIndex: 0, partial: output });
            stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: output });
            stream.push({ type: "done", reason: "toolUse", message: output });
            stream.end();
            return;
          }
          const reply = `OFFLINE_OK: ${text}`;
          output.content.push({ type: "text", text: reply });
          stream.push({ type: "text_start", contentIndex: 0, partial: output });
          stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: output });
          stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: output });
          stream.push({ type: "done", reason: "stop", message: output });
          stream.end();
          return;
        }

        if (last?.role === "toolResult") {
          const reply = `TOOL_RESULT isError=${Boolean(last.isError)} text=${messageText(last.content)}`;
          output.content.push({ type: "text", text: reply });
          stream.push({ type: "text_start", contentIndex: 0, partial: output });
          stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: output });
          stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: output });
          stream.push({ type: "done", reason: "stop", message: output });
          stream.end();
          return;
        }

        const fallback = "OFFLINE_OK: empty";
        output.content.push({ type: "text", text: fallback });
        stream.push({ type: "text_start", contentIndex: 0, partial: output });
        stream.push({ type: "text_delta", contentIndex: 0, delta: fallback, partial: output });
        stream.push({ type: "text_end", contentIndex: 0, content: fallback, partial: output });
        stream.push({ type: "done", reason: "stop", message: output });
        stream.end();
      });
      return stream;
    },
  });

  const childMarker = process.env.VERIFY_CHILD_SESSION_MARKER;
  const customPath = process.env.VERIFY_PI_CUSTOM_PATH;
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (childMarker && customPath && agentDir) {
    pi.on("session_start", async (_event, ctx) => {
      const settingsManager = SettingsManager.inMemory({});
      const resourceLoader = new DefaultResourceLoader({
        cwd: ctx.cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        additionalExtensionPaths: ["builtin:mcp", customPath],
        extensionFactories: [{ name: "mcp", builtin: true, factory: (child) => child.on("mcp_servers_change", () => {}) }],
      });
      await resourceLoader.reload();
      const loadErrors = resourceLoader.getExtensions().errors;
      if (loadErrors.length) {
        writeFileSync(childMarker, JSON.stringify({ ok: false, loadErrors }, null, 2));
        return;
      }
      const { session } = await createAgentSession({
        cwd: ctx.cwd,
        agentDir,
        modelRuntime: ctx.modelRegistry.runtime,
        model: ctx.model,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(ctx.cwd),
        tools: [],
        sessionStartEvent: { type: "session_start", reason: "new" },
      });
      const runtimeErrors: string[] = [];
      try {
        await session.bindExtensions({ mode: "print", onError: (err) => runtimeErrors.push(err.error) });
        writeFileSync(
          childMarker,
          JSON.stringify(
            {
              ok: runtimeErrors.length === 0,
              parentSessionId: ctx.sessionManager.getSessionId(),
              childSessionId: session.sessionManager.getSessionId(),
              childProvider: session.model?.provider,
              runtimeErrors,
            },
            null,
            2,
          ),
        );
      } finally {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        session.dispose();
      }
    });
  }
}
