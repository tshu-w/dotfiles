import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

interface QuestionOption { value: string; label: string; description?: string; }
interface Question { id: string; label: string; prompt: string; options: QuestionOption[]; allowOther: boolean; }
interface Answer { id: string; value: string; label: string; wasCustom: boolean; index?: number; }
interface QuestionnaireResult { questions: Question[]; answers: Answer[]; cancelled: boolean; }

const QuestionnaireParams = Type.Object({
  questions: Type.Array(Type.Object({
    id: Type.String({ description: "Unique identifier for this question" }),
    label: Type.Optional(Type.String({ description: "Short contextual label for tab bar, e.g. 'Scope', 'Priority' (defaults to Q1, Q2)" })),
    prompt: Type.String({ description: "The full question text to display" }),
    options: Type.Array(Type.Object({
      value: Type.String({ description: "The value returned when selected" }),
      label: Type.String({ description: "Display label for the option" }),
      description: Type.Optional(Type.String({ description: "Optional description shown below label" })),
    }), { description: "Available options to choose from" }),
    allowOther: Type.Optional(Type.Boolean({ description: "Allow 'Type something' option (default: true)" })),
  }), { description: "Questions to ask the user" }),
});

const errorResult = (text: string, questions: Question[] = []) => ({
  content: [{ type: "text" as const, text }],
  details: { questions, answers: [] as Answer[], cancelled: true } as QuestionnaireResult,
});

export default function questionnaire(pi: ExtensionAPI) {
  pi.registerTool({
    name: "questionnaire", label: "Questionnaire", parameters: QuestionnaireParams,
    description: "Ask the user one or more questions. Use for clarifying requirements, getting preferences, or confirming decisions.",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (ctx.mode !== "tui") return errorResult("Error: UI not available (running in non-interactive mode)");
      if (!params.questions.length) return errorResult("Error: No questions provided");
      const questions: Question[] = params.questions.map((q, i) => ({ ...q, label: q.label || `Q${i + 1}`, allowOther: q.allowOther !== false }));
      const isMulti = questions.length > 1, totalTabs = questions.length + 1;

      const result = await ctx.ui.custom<QuestionnaireResult>((tui, theme, _kb, done) => {
        let tab = 0, optionIndex = 0, inputQuestionId: string | null = null, cachedLines: string[] | undefined;
        const answers = new Map<string, Answer>();
        const fg = (c: "accent" | "muted" | "dim" | "warning") => (t: string) => theme.fg(c, t);
        const editorTheme: EditorTheme = { borderColor: fg("accent"), selectList: { selectedPrefix: fg("accent"), selectedText: fg("accent"), description: fg("muted"), scrollInfo: fg("dim"), noMatch: fg("warning") } };
        const editor = new Editor(tui, editorTheme);
        const refresh = () => { cachedLines = undefined; tui.requestRender(); };
        const submit = (cancelled: boolean) => done({ questions, answers: [...answers.values()], cancelled });
        const allAnswered = () => questions.every((q) => answers.has(q.id));
        const optionsFor = (q?: Question): Array<QuestionOption & { isOther?: boolean }> =>
          q ? [...q.options, ...(q.allowOther ? [{ value: "__other__", label: "Type something.", isOther: true }] : [])] : [];
        const advance = () => { if (!isMulti) return submit(false); tab = tab < questions.length - 1 ? tab + 1 : questions.length; optionIndex = 0; refresh(); };

        editor.onSubmit = (value) => {
          if (inputQuestionId === null) return;
          const trimmed = value.trim() || "(no response)";
          answers.set(inputQuestionId, { id: inputQuestionId, value: trimmed, label: trimmed, wasCustom: true });
          inputQuestionId = null; editor.setText(""); advance();
        };

        function handleInput(data: string) {
          if (inputQuestionId !== null) {
            if (matchesKey(data, Key.escape)) { inputQuestionId = null; editor.setText(""); } else editor.handleInput(data);
            return refresh();
          }
          if (isMulti && (matchesKey(data, Key.tab) || matchesKey(data, Key.right))) { tab = (tab + 1) % totalTabs; optionIndex = 0; return refresh(); }
          if (isMulti && (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left))) { tab = (tab - 1 + totalTabs) % totalTabs; optionIndex = 0; return refresh(); }
          if (tab === questions.length) {
            if (matchesKey(data, Key.enter) && allAnswered()) submit(false); else if (matchesKey(data, Key.escape)) submit(true);
            return;
          }
          const q = questions[tab], opts = optionsFor(q);
          if (matchesKey(data, Key.up)) { optionIndex = Math.max(0, optionIndex - 1); return refresh(); }
          if (matchesKey(data, Key.down)) { optionIndex = Math.min(opts.length - 1, optionIndex + 1); return refresh(); }
          if (matchesKey(data, Key.enter) && q) {
            const opt = opts[optionIndex]!;
            if (opt.isOther) { inputQuestionId = q.id; editor.setText(""); return refresh(); }
            answers.set(q.id, { id: q.id, value: opt.value, label: opt.label, wasCustom: false, index: optionIndex + 1 });
            return advance();
          }
          if (matchesKey(data, Key.escape)) submit(true);
        }

        function render(width: number): string[] {
          if (cachedLines) return cachedLines;
          const lines: string[] = [], w = Math.max(1, width), q = questions[tab], opts = optionsFor(q);
          const add = (prefix: string, text: string) => {
            const pw = visibleWidth(prefix);
            if (pw >= w) return void lines.push(...wrapTextWithAnsi(prefix + text, w));
            const pad = " ".repeat(pw);
            wrapTextWithAnsi(text, w - pw).forEach((l, i) => lines.push(`${i === 0 ? prefix : pad}${l}`));
          };
          lines.push(theme.fg("accent", "─".repeat(w)));
          if (isMulti) {
            const pill = (active: boolean, color: "success" | "muted" | "dim", text: string) => active ? theme.bg("selectedBg", theme.fg("text", text)) : theme.fg(color, text);
            const tabs = questions.map((item, i) => `${pill(i === tab, answers.has(item.id) ? "success" : "muted", ` ${answers.has(item.id) ? "■" : "□"} ${item.label} `)} `);
            tabs.push(`${pill(tab === questions.length, allAnswered() ? "success" : "dim", " ✓ Submit ")} →`);
            add(" ", `← ${tabs.join("")}`); lines.push("");
          }
          if (tab === questions.length) {
            add(" ", theme.fg("accent", theme.bold("Ready to submit"))); lines.push("");
            for (const item of questions) {
              const a = answers.get(item.id);
              if (a) add(" ", theme.fg("muted", `${item.label}: `) + theme.fg("text", (a.wasCustom ? "(wrote) " : "") + a.label));
            }
            lines.push("");
            const missing = questions.filter((item) => !answers.has(item.id)).map((item) => item.label);
            add(" ", missing.length ? theme.fg("warning", `Unanswered: ${missing.join(", ")}`) : theme.fg("success", "Press Enter to submit"));
          } else if (q) {
            add(" ", theme.fg("text", q.prompt)); lines.push("");
            opts.forEach((opt, i) => {
              const sel = i === optionIndex, editing = opt.isOther && inputQuestionId !== null;
              add(sel ? theme.fg("accent", "> ") : "  ", theme.fg(sel || editing ? "accent" : "text", `${i + 1}. ${opt.label}${editing ? " ✎" : ""}`));
              if (opt.description) add("     ", theme.fg("muted", opt.description));
            });
            if (inputQuestionId !== null) {
              lines.push(""); add(" ", theme.fg("muted", "Your answer:"));
              for (const l of editor.render(Math.max(1, w - 2))) lines.push(` ${l}`);
              lines.push(""); add(" ", theme.fg("dim", "Enter to submit • Esc to cancel"));
            }
          }
          lines.push("");
          if (inputQuestionId === null) add(" ", theme.fg("dim", isMulti ? "Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel" : "↑↓ navigate • Enter select • Esc cancel"));
          lines.push(theme.fg("accent", "─".repeat(w)));
          return (cachedLines = lines);
        }
        return { render, invalidate: () => { cachedLines = undefined; }, handleInput };
      }, { blocked: { kind: "question", message: isMulti ? `${questions.length} questions` : questions[0]!.prompt } });

      if (!result) return errorResult("Error: UI not available (no terminal attached)");
      if (result.cancelled) return { content: [{ type: "text", text: "User cancelled the questionnaire" }], details: result };
      const byId = new Map(questions.map((q) => [q.id, q.label]));
      return {
        content: [{ type: "text", text: result.answers.map((a) => {
          const l = byId.get(a.id) || a.id;
          return a.wasCustom ? `${l}: user wrote: ${a.label}` : `${l}: user selected: ${a.index}. ${a.label} (value: ${a.value})`;
        }).join("\n") }],
        details: result,
      };
    },
    renderCall(args, theme) {
      const qs = (args.questions as Question[]) || [], labels = qs.map((q) => q.label || q.id).join(", ");
      return new Text(theme.fg("toolTitle", theme.bold("questionnaire ")) + theme.fg("muted", `${qs.length} question${qs.length !== 1 ? "s" : ""}`) + (labels ? theme.fg("dim", ` (${labels})`) : ""), 0, 0);
    },
    renderResult(result, _options, theme) {
      const details = result.details as QuestionnaireResult | undefined;
      if (!details) return new Text(result.content[0]?.type === "text" ? result.content[0].text : "", 0, 0);
      if (details.cancelled) return new Text(theme.fg("warning", "Cancelled"), 0, 0);
      return new Text(details.answers.map((a) => `${theme.fg("success", "✓ ")}${theme.fg("accent", a.id)}: ${a.wasCustom ? `${theme.fg("muted", "(wrote) ")}${a.label}` : a.index ? `${a.index}. ${a.label}` : a.label}`).join("\n"), 0, 0);
    },
  });
}
