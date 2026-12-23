const assert = require("node:assert/strict");
const { test } = require("node:test");
const { stripVTControlCharacters: stripAnsi } = require("node:util");
const { PI_PACKAGE: pkg, createPiJiti } = require("./pi-loader.cjs");
const jiti = createPiJiti(__filename);

async function setup(t) {
  const { installTranscriptDisplay } = await jiti.import("../transcript-display.ts");
  const pi = await import(`${pkg}/dist/index.js`);
  const tui = await import(`${pkg}/node_modules/@earendil-works/pi-tui/dist/index.js`);
  const themes = await import(`${pkg}/dist/modes/interactive/theme/theme.js`);
  themes.initTheme("dark");
  const { KeybindingsManager } = await import(`${pkg}/dist/core/keybindings.js`);
  const keybindings = new KeybindingsManager();
  keybindings.setUserBindings({ "app.tools.expand": "ctrl+o" });
  const previousKeybindings = tui.getKeybindings();
  tui.setKeybindings(keybindings);
  const prototype = {
    toggleToolOutputExpansion: pi.InteractiveMode.prototype.toggleToolOutputExpansion,
    renderInitialMessages() {},
    rebuildChatFromMessages() {},
  };
  const statusMessages = [];
  const mode = Object.assign(Object.create(prototype), {
    chatContainer: new tui.Container(),
    loadedResourcesContainer: new tui.Container(),
    pendingMessagesContainer: new tui.Container(),
    toolOutputExpanded: false,
    outputPad: 1,
    session: { isStreaming: false },
    ui: { requestRender() {} },
    setToolsExpanded: pi.InteractiveMode.prototype.setToolsExpanded,
    showStatus: (message) => statusMessages.push(message),
  });
  const editor = new pi.CustomEditor(mode.ui, themes.getEditorTheme(), keybindings);
  editor.onAction("app.tools.expand", () => mode.toggleToolOutputExpansion());
  let current = installTranscriptDisplay(prototype, () => themes.theme);
  const restore = () => { current(); tui.setKeybindings(previousKeybindings); };
  t?.after(restore);
  const chat = mode.chatContainer;
  const render = (width = 80) => stripAnsi(mode.chatContainer.render(width).join("\n"));
  const makeTool = (name, id, args = {}, definition) => new pi.ToolExecutionComponent(name, id, args, {}, definition, mode.ui, "/tmp");
  const makeUser = (text, timestamp) => timestamp === undefined
    ? new pi.UserMessageComponent(text, themes.getMarkdownTheme())
    : new pi.UserMessageComponent(text, themes.getMarkdownTheme(), 1, [], undefined, timestamp);
  return {
    ...pi, ...tui, mode, chat, editor, keybindings, themes, statusMessages, render, makeTool, makeUser,
    reinstall() { current = installTranscriptDisplay(prototype, () => themes.theme); },
    uninstall() { current(); },
    restore,
  };
}

function message(content, stopReason = "toolUse") {
  return { role: "assistant", content, stopReason, timestamp: 1 };
}

test("Ctrl+O cycles native views and compact live tool runs without changing messages", async (t) => {
  const { mode, chat, editor, keybindings, statusMessages, render, makeTool, AssistantMessageComponent, Text, visibleWidth, createReadToolDefinition } = await setup(t);
  const source = message([{ type: "thinking", thinking: "private reasoning" }, { type: "toolCall", id: "1", name: "read", arguments: {} }]);
  const original = structuredClone(source);
  const assistant = new AssistantMessageComponent(source);
  const tool = makeTool("read", "1", { path: "secret-path" }, createReadToolDefinition("/tmp"));
  chat.addChild(new Text("User question"));
  chat.addChild(assistant);
  chat.addChild(tool);
  mode.renderInitialMessages();
  assert.match(render(), /1 step: read, ctrl\+o to expand/);
  const output = Array.from({ length: 30 }, (_, i) => `result line ${i}`).join("\n");
  tool.updateResult({ content: [{ type: "text", text: output }] });
  editor.handleInput("\x0f");
  assert.equal(mode.toolOutputExpanded, false);
  assert.match(chat.render(80).join("\n"), /secret-path/);
  assert.doesNotMatch(chat.render(80).join("\n"), /result line 29|\d+ steps?:/);
  tool.updateResult(undefined, true);
  const initial = chat.render(80);
  mode.rebuildChatFromMessages();
  assert.deepEqual(mode.chatContainer.render(80), initial, "rebuild preserves the selected view");
  tool.updateResult({ content: [{ type: "text", text: output }] });
  editor.handleInput("\x0f");
  assert.equal(mode.toolOutputExpanded, true);
  assert.match(chat.render(80).join("\n"), /result line 29/);
  assert.doesNotMatch(chat.render(80).join("\n"), /\d+ steps?:/);
  editor.handleInput("\x0f");
  let text = chat.render(80).join("\n");
  assert.match(stripAnsi(text), /1 step: read/);
  assert.doesNotMatch(text, /private reasoning|secret-path|Thinking/);
  chat.addChild(new AssistantMessageComponent(message([{ type: "thinking", thinking: "more reasoning" }])));
  chat.addChild(makeTool("read", "2"));
  chat.addChild(makeTool("bash", "3"));
  tool.updateResult({ content: [{ type: "text", text: "hidden result" }] });
  assert.match(render(), /3 steps: read, bash, ctrl\+o to expand/);
  keybindings.setUserBindings({ "app.tools.expand": "ctrl+y" });
  assert.match(render(), /ctrl\+y to expand/);
  editor.handleInput("\x19");
  assert.equal(mode.toolOutputExpanded, false);
  editor.handleInput("\x19");
  assert.equal(mode.toolOutputExpanded, true);
  editor.handleInput("\x19");
  assert.equal(chat.children.length, 6);
  assert.equal((render().match(/\d+ steps?:/g) || []).length, 1);
  keybindings.setUserBindings({ "app.tools.expand": "ctrl+o" });
  assert.doesNotMatch(chat.render(80).join("\n"), /hidden result|more reasoning/);
  assert.ok(chat.render(1).every(line => visibleWidth(line) <= 1));
  // A narrow line drops tool names before the count and the hint.
  assert.match(render(60), /^ ─── Worked for 0s, 3 steps: read, …, ctrl\+o to expand ─── *$/m);
  assert.match(render(18), /^ ─── Worke\.\.\. ─── $/m);
  // The rule is indented by Pi's output pad.
  mode.outputPad = 3;
  assert.match(render(22), /^   ─── Worke\.\.\. ───   $/m);
  mode.outputPad = 1;
  const reply = new AssistantMessageComponent(message([{ type: "text", text: "Partial reply" }], "pending"));
  chat.addChild(reply);
  assert.match(chat.render(80).join("\n"), /Partial reply/);
  reply.updateContent(message([{ type: "thinking", thinking: "hidden" }, { type: "text", text: "Final reply" }], "stop"), false);
  chat.addChild(makeTool("read", "4"));
  text = chat.render(80).join("\n");
  assert.match(text, /Final reply/);
  assert.equal((stripAnsi(text).match(/\d+ steps?:/g) || []).length, 2);
  chat.invalidate();
  for (const width of [8, 20, 80]) {
    for (const line of chat.render(width)) {
      assert.ok(visibleWidth(line) <= width, `width=${width}, line=${JSON.stringify(line)}`);
    }
  }
  assert.deepEqual(source, original);
  assert.deepEqual(statusMessages, [], "view toggles must not append status messages");
  editor.handleInput("\x0f");
  assert.equal(mode.toolOutputExpanded, false);
  assert.match(chat.render(80).join("\n"), /private reasoning/);
  chat.children = [chat.children[0], assistant, tool];
  tool.updateResult(undefined, true);
  assert.deepEqual(chat.render(80), initial);
});

test("compact view summarizes custom messages but preserves user input across Ctrl+O modes", async (t) => {
  const { mode, chat, editor, restore, render, makeTool, makeUser, BranchSummaryMessageComponent, CustomMessageComponent, UserMessageComponent, Spacer, Text, visibleWidth, getMarkdownTheme } = await setup(t);
  const report = { customType: "pi-agents", content: "First observation\n\nHidden report detail", display: true, details: { sender: { name: "reviewer", id: "reviewer-1" } } };
  const original = structuredClone(report);
  const renderReport = (message, { expanded }) => new Text(`${expanded ? "Expanded detail" : `[worker] from ${message.details.sender.name}`}\n${message.content}`, 0, 0);
  const input = { customType: "worker", content: "Forwarded user input\n\nKeep this instruction", display: true, details: { user: true } };
  const renderInput = (message, { expanded, outputPad }) => expanded ? undefined : new UserMessageComponent(message.content, getMarkdownTheme(), outputPad);
  chat.addChild(makeUser("Direct user input\n\nKeep this too"));
  chat.addChild(new CustomMessageComponent(report, renderReport));
  chat.addChild(new CustomMessageComponent(input, renderInput));
  chat.addChild(new CustomMessageComponent({ customType: "notice", content: [{ type: "text", text: "Notice preview\n\nHidden notice detail" }], display: true }));
  chat.addChild(makeTool("read", "1"));
  chat.addChild(new Spacer(1));
  chat.addChild(new BranchSummaryMessageComponent({ role: "branchSummary", summary: "Hidden branch detail", fromId: "x", timestamp: 1 }));
  mode.renderInitialMessages();
  const compact = render(120);
  // Without replies, custom messages and tool calls share one line before the summary.
  assert.match(compact, /Keep this instruction\s+─── 3 steps: read, messages, ctrl\+o to expand ─── *\n *\n ─── Branch summary, ctrl\+o to expand ─── *$/);
  assert.doesNotMatch(compact, /First observation|Notice preview|Hidden report detail|Hidden notice detail|Expanded detail|reviewer-1|Hidden branch detail/);
  assert.match(compact, /Direct user input/);
  assert.match(compact, /Keep this too/);
  assert.match(compact, /Forwarded user input/);
  assert.match(compact, /Keep this instruction/);
  editor.handleInput("\x0f");
  assert.match(render(120), /Hidden report detail/);
  assert.match(render(120), /\[worker\] from reviewer/);
  assert.match(render(120), /Hidden notice detail/);
  assert.doesNotMatch(render(120), /Expanded detail/);
  editor.handleInput("\x0f");
  assert.match(render(120), /Expanded detail/);
  editor.handleInput("\x0f");
  assert.equal(render(120), compact);
  mode.rebuildChatFromMessages();
  assert.doesNotMatch(render(120), /Hidden report detail|Hidden notice detail/);
  const children = chat.children;
  chat.children = [children[1], children[3]];
  for (const width of [1, 8, 40]) {
    for (const line of chat.render(width)) {
      assert.ok(visibleWidth(line) <= width, `width=${width}, line=${JSON.stringify(line)}`);
    }
  }
  chat.children = children;
  assert.deepEqual(report, original);
  restore();
  assert.match(render(120), /Hidden report detail/);
});

test("finished turns keep only their last text while the running turn folds steps as they come", async (t) => {
  const { mode, chat, render, makeTool, makeUser, AssistantMessageComponent, CustomMessageComponent, Text } = await setup(t);
  const done = (component) => { component.updateResult({ content: [{ type: "text", text: "ok" }] }); return component; };
  chat.addChild(makeUser("First question", new Date(0).toISOString()));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Looking first" }])));
  chat.addChild(done(makeTool("bash", "1")));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "First answer" }], "stop"), timestamp: 83000 }));
  chat.addChild(makeUser("Second question", Date.now() - 42000));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Checking now" }])));
  chat.addChild(done(makeTool("read", "2")));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Almost there" }])));
  const running = makeTool("bash", "3");
  running.updateResult({ content: [{ type: "text", text: "partial output" }] }, true);
  chat.addChild(running);
  // A running tool folds right away, so fast commands don't flash.
  mode.renderInitialMessages();
  mode.session.isStreaming = true;
  let text = render();
  assert.match(text, /─── Worked for 1m 23s, 1 step: bash, ctrl\+o to expand ───\s+First answer/);
  assert.doesNotMatch(text, /Looking first/);
  assert.match(text, /Checking now\s+─── 1 step: read, ctrl\+o to expand ───\s+Almost there/);
  assert.match(text, /Almost there\s+─── 1 step: bash, ctrl\+o to expand ─── *$/);
  assert.doesNotMatch(text, /partial output/);
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Second answer" }], "stop"), timestamp: Date.now() }));
  mode.session.isStreaming = false;
  text = render();
  assert.match(text, /Second question\s+─── Worked for 4[2-4]s, 2 steps: read, bash, ctrl\+o to expand ───\s+Second answer/);
  assert.doesNotMatch(text, /Checking now|Almost there|partial output/);
  // A notification after the agent stopped starts a turn; one mid-run does not. Both fold.
  const notice = (content) => new CustomMessageComponent({ customType: "pi-agents", content, display: true, details: {} },
    (message, { expanded }) => new Text(expanded ? `${message.content} detail` : message.content, 0, 0));
  chat.addChild(notice("Agent finished"));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Notified once" }])));
  chat.addChild(notice("Steered notice"));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Notified reply" }], "stop")));
  text = render();
  assert.match(text, /Second answer\s+─── Worked for 0s, 2 steps: messages, ctrl\+o to expand ───\s+Notified reply/);
  assert.doesNotMatch(text, /Agent finished|Notified once|Steered notice|detail/);
  // A turn that folds only texts still shows its line.
  chat.addChild(makeUser("Third question", new Date(0).toISOString()));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Steered text" }], "stop"), timestamp: 20000 }));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Third answer" }], "stop"), timestamp: 30000 }));
  text = render();
  assert.match(text, /Third question\s+─── Worked for 30s, ctrl\+o to expand ───\s+Third answer/);
  assert.doesNotMatch(text, /Steered text/);
});

test("once the agent speaks to the user through message_user, turns keep only what it said that way", async (t) => {
  const { mode, chat, editor, render, makeTool, makeUser, AssistantMessageComponent } = await setup(t);
  const tool = (name, id, details, text = "ok") => {
    const component = makeTool(name, id);
    component.updateResult({ content: [{ type: "text", text }], details });
    return component;
  };
  chat.addChild(makeUser("First question", new Date(0).toISOString()));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Looking first" }])));
  chat.addChild(tool("read", "1"));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "First answer" }], "stop"), timestamp: 5000 }));
  mode.renderInitialMessages();
  // Without the marker, as before, also for a message_user result without it.
  chat.addChild(tool("message_user", "2", {}, "Not marked"));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Still the last text" }], "stop"), timestamp: 6000 }));
  let text = render();
  assert.match(text, /─── Worked for 6s, 2 steps: read, message_user, ctrl\+o to expand ───\s+Still the last text/);
  assert.doesNotMatch(text, /Looking first|First answer|Not marked/);
  chat.children.splice(-2);
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "About to say" }])));
  chat.addChild(tool("message_user", "3", { toUser: { text: "Here is what I found" } }, "Here is what I found"));
  chat.addChild(tool("bash", "4"));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Closing text" }], "stop"), timestamp: 9000 }));
  chat.addChild(makeUser("Second question", new Date(10000).toISOString()));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Checking" }])));
  chat.addChild(tool("grep", "5"));
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Second answer" }], "stop"), timestamp: 13000 }));
  text = render();
  // The turn that spoke keeps that alone, after its one line; the turn that did not folds whole.
  assert.match(text, /First question\s+─── Worked for 9s, 2 steps: read, bash, ctrl\+o to expand ───\s+[^─]*Here is what I found[^─]*Second question\s+─── Worked for 3s, 1 step: grep, ctrl\+o to expand ─── *$/);
  assert.doesNotMatch(text, /Looking first|First answer|About to say|Closing text|Checking|Second answer/);
  editor.handleInput("\x0f");
  assert.match(render(), /Closing text[\s\S]*Second answer/);
});

test("what message_user said keeps its own spacing after the line, and a compaction does not undo the session's rule", async (t) => {
  {
    const { mode, chat, restore, render, makeTool, makeUser, AssistantMessageComponent, Container, getMarkdownTheme } = await setup();
    try {
      // As pi-agents renders it: the text as a reply, in the tool's own frame.
      const definition = { name: "message_user", renderShell: "self", renderCall: () => new Container(), renderResult: (result, _options, _theme, context) => {
        const component = new AssistantMessageComponent(undefined, true, getMarkdownTheme(), undefined, context.outputPad);
        component.updateContent({ role: "assistant", content: [{ type: "text", text: result.details.toUser.text }], stopReason: "stop", timestamp: 1 });
        return component;
      } };
      const said = (id, text) => {
        const component = makeTool("message_user", id, {}, definition);
        component.updateResult({ content: [{ type: "text", text: "Message sent." }], details: { toUser: { text } } });
        return component;
      };
      const lines = (component) => stripAnsi(component.render(60).join("\n")).split("\n");
      const first = said("1", "First said"), second = said("2", "Second said");
      chat.addChild(makeUser("Question", new Date(0).toISOString()));
      chat.addChild(makeTool("read", "0"));
      chat.addChild(first);
      chat.addChild(second);
      chat.addChild(new AssistantMessageComponent({ role: "assistant", content: [], stopReason: "stop", timestamp: 5000 }));
      mode.renderInitialMessages();
      const shown = render(60).split("\n");
      const rule = shown.findIndex((line) => line.includes("─── Worked for"));
      // The projection adds no line of its own between the line and what was said, nor between two of them.
      assert.deepEqual(shown.slice(rule + 1), [...lines(first), ...lines(second)]);
    } finally {
      restore();
    }
  }
  // A compaction took the result out of the chat that a resume shows; the session still spoke through message_user, so a
  // turn without it folds.
  const { mode, chat, render, makeUser, AssistantMessageComponent } = await setup(t);
  // First a branch that never spoke that way, then, as after /tree, a shorter one whose result was compacted away.
  const plain = Array.from({ length: 3 }, () => ({ type: "message", message: { role: "user" } }));
  let branch = plain, reads = 0;
  mode.session.sessionManager = { getLeafId: () => (branch === plain ? "plain" : "spoke"), getBranch: () => (reads++, branch) };
  chat.addChild(makeUser("Later question", new Date(0).toISOString()));
  chat.addChild(new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "Plain text" }], stopReason: "stop", timestamp: 3000 }));
  mode.renderInitialMessages();
  assert.match(render(60), /Plain text/);
  // A frame of the same branch does not walk it again.
  chat.render(60);
  assert.equal(reads, 1);
  branch = [{ type: "message", message: { role: "toolResult", toolName: "message_user", details: { toUser: { text: "Earlier" } } } }];
  assert.doesNotMatch(render(60), /Plain text/);
  // The rule follows the branch shown, the same after the view is turned off and on again.
  branch = plain;
  assert.match(render(60), /Plain text/);
});

test("notifications without replies join the turn of the next reply", async (t) => {
  const { mode, chat, render, makeUser, AssistantMessageComponent, CustomMessageComponent } = await setup(t);
  const notice = (timestamp) => new CustomMessageComponent({ customType: "pi-agents", content: "notice", display: true, details: {}, timestamp });
  // As in a real session: two notifications arrive before the reply to them.
  chat.addChild(makeUser("Start agents"));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Started" }], "stop")));
  chat.addChild(notice(0));
  chat.addChild(notice(1000));
  // A rebuilt reply ends when its entry was written.
  chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: "Both done" }], "stop"), timestamp: 2000 }, false, undefined, undefined, 1, [], "id", new Date(61000).toISOString()));
  chat.addChild(notice(70000));
  chat.addChild(makeUser("Next", Date.now() - 5000));
  // A live reply ends when it is first seen finished.
  const live = new AssistantMessageComponent();
  live.updateContent({ ...message([{ type: "text", text: "Answer" }], "stop"), timestamp: Date.now() - 5000 }, true);
  chat.addChild(live);
  mode.renderInitialMessages();
  render();
  live.updateContent({ ...message([{ type: "text", text: "Answer" }], "stop"), timestamp: Date.now() - 5000 }, false);
  chat.addChild(notice(80000));
  const text = render();
  assert.match(text, /Started\s+─── Worked for 1m 01s, 2 steps: messages, ctrl\+o to expand ─── *\s+Both done\s+Next\s+─── Worked for [5-7]s, 1 step: messages, ctrl\+o to expand ─── *\s+Answer\s+─── 1 step: messages, ctrl\+o to expand ─── *$/);
  assert.equal((text.match(/───/g) || []).length, 6);
});

test("compact view refreshes cached replies after in-place text and error changes", async (t) => {
  const { mode, chat, render, AssistantMessageComponent } = await setup(t);
  const reply = message([{ type: "text", text: "First block" }, { type: "text", text: "Old block" }], "error");
  reply.errorMessage = "Old failure";
  chat.addChild(new AssistantMessageComponent(reply));
  mode.renderInitialMessages();
  assert.match(render(), /First block\s+Old block\s+Error: Old failure/);
  reply.content[1].text = "New block";
  assert.match(render(), /First block\s+New block\s+Error: Old failure/);
  reply.errorMessage = "New failure";
  assert.match(render(), /First block\s+New block\s+Error: New failure/);
});

test("compact view stays on across a reload that rebuilds the chat before reinstalling", async (t) => {
  const { mode, chat, render, reinstall, uninstall, makeTool } = await setup(t);
  chat.addChild(makeTool("read", "1"));
  mode.renderInitialMessages();
  const compact = render();
  assert.match(compact, /1 step: read/);
  uninstall();
  mode.rebuildChatFromMessages();
  reinstall();
  assert.equal(render(), compact);
  mode.rebuildChatFromMessages();
  assert.equal(render(), compact);
});

test("compact view keeps errors, supports rebuilt history, and restores on shutdown", async (t) => {
  const { mode, chat, restore, render, makeTool, makeUser, AssistantMessageComponent, Text } = await setup(t);
  const originalRender = chat.render;
  const originalMouse = chat.handleMouse;
  mode.rebuildChatFromMessages();
  chat.addChild(makeTool("read", "1"));
  const failed = message([{ type: "thinking", thinking: "hidden" }], "error");
  failed.errorMessage = "Request failed";
  chat.addChild(new AssistantMessageComponent(failed));
  assert.match(chat.render(80).join("\n"), /Request failed/);
  chat.clear();
  chat.addChild(new Text("Another branch"));
  assert.doesNotMatch(chat.render(80).join("\n"), /step|Request failed/);
  // A failure its turn recovers from folds, its text and all.
  chat.clear();
  const partial = message([{ type: "text", text: "Partial answer" }], "error");
  partial.errorMessage = "Stream cut";
  chat.addChild(new AssistantMessageComponent(failed));
  chat.addChild(new AssistantMessageComponent(partial));
  chat.addChild(makeTool("bash", "2"));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Done" }], "stop")));
  const text = render();
  assert.match(text, /─── Worked for 0s, 1 step, 2 retries: bash, ctrl\+o to expand ───\s+Done/);
  // Steps whose tool failed are counted after the retries, in the same warning color, one form for any number; a
  // result counts once it is final, and the next turn starts over.
  chat.clear();
  const failing = (name, id) => { const tool = makeTool(name, id); tool.updateResult({ content: [{ type: "text", text: "boom" }], isError: true }); return tool; };
  const later = makeTool("bash", "f2");
  later.updateResult({ content: [{ type: "text", text: "…" }], isError: true }, true);
  chat.addChild(new AssistantMessageComponent(failed));
  chat.addChild(failing("bash", "f1"));
  chat.addChild(later);
  chat.addChild(makeTool("bash", "ok1"));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Done" }], "stop")));
  assert.match(render(), /─── Worked for 0s, 3 steps, 1 retry, 1 failed: bash, ctrl\+o to expand ───\s+Done/);
  later.updateResult({ content: [{ type: "text", text: "boom" }], isError: true });
  assert.match(render(), /─── Worked for 0s, 3 steps, 1 retry, 2 failed: bash, ctrl\+o to expand ───\s+Done/);
  const raw = mode.chatContainer.render(80).join("\n");
  const colorOf = label => raw.match(new RegExp(`(\x1b\\[[0-9;]*m)${label}`))?.[1];
  assert.ok(colorOf("2 failed"));
  assert.equal(colorOf("2 failed"), colorOf("1 retry"), "in the warning color, as retries");
  // A message_user that failed is a failed step, not speech.
  const unsent = makeTool("message_user", "m1");
  unsent.updateResult({ content: [{ type: "text", text: "not sent" }], details: { toUser: { text: "hi" } }, isError: true });
  chat.addChild(makeUser("Next question"));
  chat.addChild(failing("bash", "f3"));
  chat.addChild(unsent);
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Again" }], "stop")));
  assert.match(render(), /─── Worked for 0s, 2 steps, 2 failed: bash, message_user, ctrl\+o to expand ───\s+Again/);
  assert.doesNotMatch(text, /Request failed|Stream cut|Partial answer/);
  chat.addChild(makeUser("Next question"));
  chat.addChild(new AssistantMessageComponent(failed));
  assert.match(chat.render(80).join("\n"), /Request failed/);
  chat.clear();
  for (const [label, firstTool, secondTool] of [["one", "a\x01b", "c"], ["two", "a", "b\x01c"]]) {
    chat.addChild(makeUser(label, new Date(0).toISOString()));
    chat.addChild(makeTool(firstTool, `${label}-1`));
    chat.addChild(makeTool(secondTool, `${label}-2`));
    chat.addChild(new AssistantMessageComponent({ ...message([{ type: "text", text: `done-${label}` }], "stop"), timestamp: 1000 }));
  }
  const distinct = render();
  assert.match(distinct, /2 steps: a\x01b, c/);
  assert.match(distinct, /2 steps: a, b\x01c/);
  restore();
  assert.equal(chat.render, originalRender);
  assert.equal(chat.handleMouse, originalMouse);
  mode.toggleToolOutputExpansion();
  assert.equal(mode.toolOutputExpanded, true);
});

test("Ctrl+O keeps render wrappers installed before and after it in the chain", async (t) => {
  const { mode, chat, editor, uninstall, reinstall, render, makeTool } = await setup(t);
  const wrap = (tag) => {
    const inner = chat.render;
    const outer = function (width) { return [...inner.call(this, width), tag]; };
    chat.render = outer;
    return outer;
  };
  const before = wrap("[before]");
  chat.addChild(makeTool("read", "1"));
  mode.renderInitialMessages();
  const after = wrap("[after]");
  const views = [];
  for (let i = 0; i < 6; i++) {
    const text = render();
    views.push(/1 step: read/.test(text) ? "compact" : mode.toolOutputExpanded ? "expanded" : "collapsed");
    assert.equal(chat.render, after);
    // The outer wrapper runs last and the inner one sits under pi-custom in every view.
    assert.match(text, /\[after\]$/);
    assert.equal((text.match(/\[before\]/g) || []).length, views.at(-1) === "compact" ? 0 : 1);
    editor.handleInput("\x0f");
  }
  assert.deepEqual(views, ["compact", "collapsed", "expanded", "compact", "collapsed", "expanded"]);
  // A reload while not outermost leaves the chain intact and does not wrap twice.
  editor.handleInput("\x0f");
  uninstall();
  assert.equal(chat.render, after);
  assert.match(render(), /\[before\]\n\[after\]$/);
  reinstall();
  mode.toolOutputExpanded = true;
  mode.toggleToolOutputExpansion();
  assert.match(render(), /1 step: read[^[]*\[after\]$/);
  assert.equal(chat.render, after);
  chat.render = before;
});

test("with message_user, the running turn folds plain texts while they stream", async (t) => {
  const { mode, chat, render, makeTool, makeUser, AssistantMessageComponent } = await setup(t);
  const said = makeTool("message_user", "2");
  said.updateResult({ content: [{ type: "text", text: "Told the user" }], details: { toUser: { text: "Told the user" } } });
  const failed = message([], "error");
  failed.errorMessage = "Unrecovered failure";
  chat.addChild(makeUser("Question", new Date(0).toISOString()));
  chat.addChild(new AssistantMessageComponent(message([{ type: "text", text: "Thinking aloud" }])));
  chat.addChild(makeTool("read", "1"));
  const streaming = new AssistantMessageComponent();
  streaming.updateContent(message([{ type: "text", text: "Streaming text" }], "pending"), true);
  chat.addChild(streaming);
  mode.renderInitialMessages();
  mode.session.isStreaming = true;
  // Without message_user, the running turn shows its texts as before.
  let text = render();
  assert.match(text, /Thinking aloud[\s\S]*Streaming text/);
  // An active message_user tool folds them before anything was said through it.
  let active = ["read", "message_user"];
  mode.session.getActiveToolNames = () => active;
  text = render();
  assert.doesNotMatch(text, /Thinking aloud|Streaming text/);
  assert.match(text, /1 step: read/);
  // What was said, and a failure nothing recovered from, still show.
  active = ["read"];
  chat.addChild(said);
  chat.addChild(new AssistantMessageComponent(failed));
  text = render();
  assert.doesNotMatch(text, /Thinking aloud|Streaming text/);
  assert.match(text, /Told the user[\s\S]*Unrecovered failure/);
});

test("a reload keeps an expanded view expanded and rewraps a chain another extension unwound", async (t) => {
  const { mode, chat, editor, uninstall, reinstall, render, makeTool } = await setup(t);
  chat.addChild(makeTool("read", "1"));
  mode.renderInitialMessages();
  editor.handleInput("\x0f");
  assert.doesNotMatch(render(), /1 step: read/);
  uninstall();
  reinstall();
  mode.rebuildChatFromMessages();
  assert.doesNotMatch(render(), /1 step: read/, "an expanded view stays expanded after a reload");
  mode.toolOutputExpanded = true;
  mode.toggleToolOutputExpansion();
  assert.match(render(), /1 step: read/);
  // Another extension wraps on top, pi-custom reloads under it, then the other one unwinds to the prototype's renderer.
  for (const unwind of [() => { delete chat.render; }, (inner) => { chat.render = inner; }]) {
    const inner = chat.render;
    chat.render = function (width) { return [...inner.call(this, width), "[outer]"]; };
    uninstall();
    unwind(Object.getPrototypeOf(chat).render);
    reinstall();
    assert.match(render(), /1 step: read/, "the compact view is back in the chain after a reload");
    assert.doesNotMatch(render(), /\[outer\]/);
  }
  // The same with a wrapper under pi-custom, when all of them are unwound by assigning the prototype's renderer.
  uninstall();
  const below = chat.render;
  chat.render = function (width) { return [...below.call(this, width), "[inner]"]; };
  reinstall();
  const top = chat.render;
  chat.render = function (width) { return [...top.call(this, width), "[outer]"]; };
  uninstall();
  chat.render = Object.getPrototypeOf(chat).render;
  reinstall();
  assert.match(render(), /1 step: read/);
  assert.doesNotMatch(render(), /\[inner\]|\[outer\]/);
  // Hooks the other extensions never wrapped were rewrapped in place, so a shutdown unwinds each to the prototype's.
  uninstall();
  const proto = Object.getPrototypeOf(chat);
  for (const key of ["render", "handleMouse", "invalidate"]) assert.equal(chat[key], proto[key], key);
});
