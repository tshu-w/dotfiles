// Turns by key, as a model provider's requests take theirs: one piece of work per key at a time, in the order asked. A
// caller that stops waiting (its signal ends) leaves the turns as they were: the ones after it still wait for every
// one before it.

/** A taker of turns: `take(key, signal, work)` runs `work` in `key`'s turn, or rejects with `signal`'s reason first. */
export function turns<K>() {
	const tails = new Map<K, Promise<void>>();
	return async function take<T>(key: K, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
		const before = tails.get(key) ?? Promise.resolve();
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The next waits for this one and for every one before it, whether or not this one waited its turn.
		const tail = before.then(() => mine);
		tails.set(key, tail);
		void tail.then(() => {
			if (tails.get(key) === tail) tails.delete(key);
		});
		try {
			await untilDone(before, signal);
			return await work();
		} finally {
			release();
		}
	};
}

/** Resolves once `turn` settled; rejects with `signal`'s reason when it ends first. */
function untilDone(turn: Promise<void>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const aborted = () => reject(signal.reason);
		signal.addEventListener("abort", aborted, { once: true });
		void turn.then(() => {
			signal.removeEventListener("abort", aborted);
			resolve();
		});
	});
}
