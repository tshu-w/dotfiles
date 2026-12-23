// Roam's `identity` section left out of the prompt; a section of another shape kept whole.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-roam/v1/worker";
import { isRoamIdentity, withoutIdentities } from "../identity.ts";

/** The section as Roam 1.11.0 wrote it in a session (its code paths shortened). */
const SECTION =
	"<identity>\nYou are Pi, the agent of Pi Roam, an experimental agentic operating system and platform by Earendil Inc. " +
	"Pi also names each person's installation of Pi Roam: their own server on their own machine, the one you run in, " +
	"where people and agents work together in sessions (like this one) inside workspaces. Everything beyond its base " +
	"(apps, kinds of things, tools, machines, models) comes from plugins. For questions about Pi, Pi Roam or its plugins, " +
	"read the docs (`pi__docs__tools` namespace; start with `pi:pi-roam`) instead of guessing.\n\nPi Roam's code on this " +
	"machine, for writing plugins: `/roam` holds the built-in plugins.\n</identity>";

it("recognizes Roam's own identity section", () => {
	assert.equal(isRoamIdentity(SECTION), true);
});

it("keeps a section of another shape whole", () => {
	for (const text of [
		"<identity>\nYou are Pi, a new agent. Pi names your installation.\n</identity>",
		"<identity>\nPi Roam is an operating system. You are Pi.\n</identity>",
		"<identity>\nYou are Pi, an agent. The platform works offline. Pi also names your installation.\n</identity>",
		"<identity>\nYou are Pi, an agent. Pi also names your installation.",
		"<identity>\nYou are Pi, a tutor! Answer in Spanish. Pi also names your installation.\n</identity>",
	])
		assert.equal(isRoamIdentity(text), false, text);
});

it("leaves the section out of every system message, and nothing else", () => {
	const first = { role: "system", content: "", sections: { identity: SECTION, where: "<where/>" }, timestamp: 0 };
	const user = { role: "user", content: "hi", timestamp: 1 };
	const update = { role: "system", content: "", sections: { identity: SECTION }, timestamp: 2 };
	const changed = withoutIdentities({ messages: [first, user, update] as unknown as Message[] } as TranscriptContext);
	const sections = (at: number) => (changed.messages[at] as unknown as { sections: Record<string, string> }).sections;
	assert.deepEqual(sections(0), { where: "<where/>" });
	assert.deepEqual(sections(2), {});
	assert.equal(changed.messages[1], user);
	assert.equal(first.sections.identity, SECTION, "the host's message is not changed");
	const other = { messages: [{ ...first, sections: { identity: "<identity>\nCustom.\n</identity>" } }, user] };
	const kept = other as unknown as TranscriptContext;
	assert.equal(withoutIdentities(kept), kept);
});

it("sends Roam's own replacing another identity as its removal", () => {
	const custom = {
		role: "system",
		content: "",
		sections: { identity: "<identity>\nCustom.\n</identity>" },
		timestamp: 0,
	};
	const back = { role: "system", content: "", sections: { identity: SECTION }, timestamp: 1 };
	const changed = withoutIdentities({ messages: [custom, back] as unknown as Message[] } as TranscriptContext);
	assert.equal(changed.messages[0], custom);
	assert.deepEqual((changed.messages[1] as unknown as { sections: object }).sections, { identity: null });
});
