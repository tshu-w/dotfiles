// The identity sentence left out of Roam's `identity` section, the facts after it kept; another shape kept whole.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { withoutIdentities, withoutIdentity } from "../identity.ts";

/** The section as Roam 1.11.0 wrote it in a session (its code paths shortened). */
const SECTION =
	"<identity>\nYou are Pi, the agent of Pi Roam, an experimental agentic operating system and platform by Earendil Inc. " +
	"Pi also names each person's installation of Pi Roam: their own server on their own machine, the one you run in, " +
	"where people and agents work together in sessions (like this one) inside workspaces. Everything beyond its base " +
	"(apps, kinds of things, tools, machines, models) comes from plugins. For questions about Pi, Pi Roam or its plugins, " +
	"read the docs (`pi__docs__tools` namespace; start with `pi:pi-roam`) instead of guessing.\n\nPi Roam's code on this " +
	"machine, for writing plugins: `/roam` holds the built-in plugins.\n</identity>";

it("leaves out the identity sentence and keeps the facts after it", () => {
	assert.equal(
		withoutIdentity(SECTION),
		"<identity>\nPi names each person's installation of Pi Roam: their own server on their own machine, the one you " +
			"run in, where people and agents work together in sessions (like this one) inside workspaces. Everything beyond " +
			"its base (apps, kinds of things, tools, machines, models) comes from plugins. For questions about Pi, Pi Roam or " +
			"its plugins, read the docs (`pi__docs__tools` namespace; start with `pi:pi-roam`) instead of guessing.\n\nPi " +
			"Roam's code on this machine, for writing plugins: `/roam` holds the built-in plugins.\n</identity>",
	);
});

it("keeps a section of another shape whole", () => {
	for (const text of [
		"<identity>\nYou are Pi, a new agent. Pi names your installation.\n</identity>",
		"<identity>\nPi Roam is an operating system. You are Pi.\n</identity>",
		"<identity>\nYou are Pi, an agent. The platform works offline. Pi also names your installation.\n</identity>",
		"<identity>\nYou are Pi, an agent. Pi also names your installation.",
		"<identity>\nYou are Pi, a tutor! Answer in Spanish. Pi also names your installation.\n</identity>",
	])
		assert.equal(withoutIdentity(text), text);
});

it("changes every system message's identity section, and nothing else", () => {
	const system = { role: "system", content: "", sections: { identity: SECTION, where: "<where/>" }, timestamp: 0 };
	const user = { role: "user", content: "hi", timestamp: 1 };
	const context = { messages: [system, user] as unknown as Message[] } as TranscriptContext;
	const changed = withoutIdentities(context);
	const sections = (changed.messages[0] as { sections: Record<string, string> }).sections;
	assert.ok(sections.identity!.startsWith("<identity>\nPi names "));
	assert.equal(sections.where, "<where/>");
	assert.equal(changed.messages[1], context.messages[1]);
	assert.equal(system.sections.identity, SECTION, "the host's message is not changed");
	const none = { messages: [user] as unknown as Message[] } as TranscriptContext;
	assert.equal(withoutIdentities(none), none);
});
