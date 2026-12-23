// Turns by key (`turns.ts`): one at a time in order, and a caller that stops waiting leaves the ones after it waiting
// for the one running.

import assert from "node:assert/strict";
import { it } from "node:test";
import { turns } from "../turns.ts";

it("keeps a later caller waiting for the running one when a caller between them stops waiting", async () => {
	const take = turns<string>();
	const log: string[] = [];
	let finishA!: () => void;
	const a = take("exa", new AbortController().signal, async () => {
		log.push("a starts");
		await new Promise<void>((resolve) => {
			finishA = resolve;
		});
		log.push("a ends");
	});
	await Promise.resolve();
	const gone = new AbortController();
	const b = take("exa", gone.signal, async () => log.push("b runs"));
	const c = take("exa", new AbortController().signal, async () => log.push("c runs"));
	// Another key's turn is its own.
	await take("jina", new AbortController().signal, async () => log.push("jina runs"));
	gone.abort(new Error("gone"));
	await assert.rejects(b, /gone/);
	// B gone, C still waits for A.
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(log, ["a starts", "jina runs"]);
	finishA();
	await Promise.all([a, c]);
	assert.deepEqual(log, ["a starts", "jina runs", "a ends", "c runs"]);
});
