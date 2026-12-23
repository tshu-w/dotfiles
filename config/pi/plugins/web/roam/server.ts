// The web plugin on the server: the web tools kind's switches (the harness's `serveToolSwitches`), and the providers'
// keys. What an owner typed for a key (the key, or a reference: `"$NAME"` / `"${NAME}"`, `"!command"`, as a model
// provider's key value) is kept in Secrets for Pi's web tools thing (the seeded one, which nobody removes), its opaque
// token and where the key comes from (no value, no command) in the plugin's own document. Owners set and remove keys
// (`WebKeys`); a session's worker reads them for one call (`CallKeys`), as a model provider's request gets its auth,
// each reference resolved then and never kept: a variable from the login shell (the shell environment plugin's
// follower), a command run for the call (`key-commands.ts`), all within one budget. A provider with no key set here
// takes the login shell's variable Pi's extension reads (`EXA_API_KEY`, ...), when it is set.

import {
	allow,
	arr,
	BACKGROUND_CONTEXT,
	type Context,
	constant,
	contribute,
	defineFacet,
	deny,
	type FacetHost,
	invalid,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	reportError,
	type Static,
	str,
	type ThingId,
	union,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { admitOwner, OneThing } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { Secrets, valueUnavailable, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { ShellVariableFollowers } from "@earendil-works/pi-roam/v1/server/shell-env";
import { KEY_VARIABLES, KEYS_FOR, type Keys as KeysValue, PROVIDERS, type Provider } from "../core/providers.ts";
import { isReference, parseConfigValue, resolveTemplate, variablesOf } from "./config-value.ts";
import { WEB_SWITCHES, WebToolsKind } from "./contract.ts";
import { runKeyCommand } from "./key-commands.ts";
import { CallKeys, KeptKeys, KeyProvider, KeySource, Keys, KeysUse, KeyValue, WebKeys } from "./own.ts";
import { webPlugin } from "./plugin.ts";
import { turns } from "./turns.ts";

/** The web tools' switches, a value per thing (`switchesValue`). */
const WebSwitches = webPlugin.thingValue(WebToolsKind, "switches", switchesValue(WEB_SWITCHES));

/** Every wait of one call's keys (its variables, its commands, the vault) stays within this, as a model request's. */
const KEYS_BUDGET_MS = 15_000;

/** A key as a request header takes it: printable ASCII without spaces. */
const HEADER_SAFE = /^[!-~]+$/;

/** The providers' names in the agents' errors. */
const NAMES: Record<Provider, string> = { exa: "Exa", parallel: "Parallel", jina: "Jina", tavily: "Tavily" };

/** A kept key: its Secrets token and where it comes from, or none. */
const Kept = union([obj({ token: str(), source: KeySource }), nul()]);

/** Version 1 (before references): each provider's Secrets token, `null` where no key is kept. */
const Token = union([str(), nul()]);
const StoredV1 = obj({ tokens: obj({ exa: Token, parallel: Token, jina: Token, tavily: Token }) });

/** Each provider's kept key, `null` where none is. */
const Stored = webPlugin.document("keys", {
	schema: obj({ keys: obj({ exa: Kept, parallel: Kept, jina: Kept, tavily: Kept }) }),
	version: 2,
	// Version 1 kept keys as typed only.
	migrate: (old) => {
		const { tokens } = old as Static<typeof StoredV1>;
		const kept = (token: string | null) => (token === null ? null : { token, source: { kind: "key" as const } });
		return {
			keys: {
				exa: kept(tokens.exa),
				parallel: kept(tokens.parallel),
				jina: kept(tokens.jina),
				tavily: kept(tokens.tavily),
			},
		};
	},
	persist: true,
	// One small value: a checkpoint each time keeps it a single row.
	checkpointWhen: () => true,
	initial: () => ({ keys: { exa: null, parallel: null, jina: null, tavily: null } }),
});

/** The keys' one writer and reader (server only, checking no caller: `WebKeys` and `CallKeys` admit). */
const KeysStore = webPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		keys: KeptKeys,
		environment: arr(KeyProvider),
		setKey: method(obj({ provider: KeyProvider, key: KeyValue })),
		removeKey: method(obj({ provider: KeyProvider })),
		callKeys: method(obj({ use: KeysUse }), Keys),
	},
});

/** The plugin as a follower of the login shell's variables. */
const VARIABLES_FOLLOWER = webPlugin.id("variables");

export default defineFacet((host) => {
	serveToolSwitches(host, WebToolsKind, WEB_SWITCHES, WebSwitches);
	serveStore(host);
	// Held for the server's life, so the variables keys read are followed before a call needs them.
	contribute(host, webPlugin.id("store-held"), (self) => void self.get(KeysStore, {}));
	host.serve(
		WebKeys,
		(_params, _principal, _admitted, self) => {
			const store = self.get(KeysStore, {});
			return {
				keys: store.keys,
				environment: store.environment,
				setKey: store.setKey,
				removeKey: store.removeKey,
			};
		},
		{ admit: admitOwner },
	);
	host.serve(
		CallKeys,
		(_params, _principal, _admitted, self) => {
			const store = self.get(KeysStore, {});
			return { keys: store.callKeys };
		},
		{ admit: workerOnly },
	);
});

/** A followed variable's state, as the model providers keep theirs (`provider-variables.ts`). */
type VariableState =
	| { readonly kind: "pending" }
	| { readonly kind: "present"; readonly value: string }
	| { readonly kind: "missing" }
	| { readonly kind: "stopped" };

/** What a variables read answers: the values of the names present, the names missing and the names stopped. */
type Read = { values: Map<string, string>; missing: string[]; stopped: string[] };

/** Why a provider's key could not be had for a call, in words naming no value or command: the agent reads it. */
class KeyProblem extends Error {}

/** A key that changed twice while one call read it. */
const CHANGED = "key changed while it was read; try again";

/** One provider's resolution for a call: its key, or why none, with the token it was read from (`null`: none kept). */
type Outcome = { readonly token: string | null } & ({ readonly value: string | null } | { readonly error: unknown });

/**
 * Serves `KeysStore`: writes one at a time, each new value put before its token replaces the old one's. A secret a write
 * left behind (a call cancelled between the put and the document's change, a removal that failed) goes when the store
 * opens next, before it takes a write. It follows the login shell's variables the kept references read.
 */
function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(KeysStore, (_params, self) => {
		const stored = self.document(Stored);
		const secrets = self.get(Secrets, {});
		const seeded = self.get(OneThing, { kind: WebToolsKind.name });
		/** Pi's web tools thing, whose secrets these are: made when the kind registers. */
		const piThing = async (context: Context) => (await until(seeded.thing, (id) => id !== "", context)) as ThingId;
		// Every secret of the thing but those the document names goes: the document is loaded before natives open. A
		// vault failing now is reported and leaves them to the next opening: the keys kept still serve.
		self.open(
			async (ctx) => {
				const tokens = PROVIDERS.flatMap((provider) => stored.value.keys[provider]?.token ?? []);
				await secrets
					.keepOnly({ thing: await piThing(ctx), tokens }, ctx)
					.catch((error: unknown) => reportError("web: secrets left by an earlier write stay", error, ctx));
			},
			() => {},
		);

		// The variables the kept references read, and each provider's own (`KEY_VARIABLES`), its key when none is set here,
		// followed as the model providers follow theirs: each `pending` from
		// when it is named until the shell environment plugin tells its value, `stopped` while it says values can't be
		// read. Values stay in this object's memory, never logged.
		const names = self.derive([stored], ([{ keys }]) => {
			const all = new Set<string>(Object.values(KEY_VARIABLES));
			for (const provider of PROVIDERS) {
				const source = keys[provider]?.source;
				if (source?.kind === "variables") for (const name of source.names) all.add(name);
			}
			return [...all].sort();
		});
		const states = new Map<string, VariableState>();
		const waiters = new Set<() => void>();
		/** The names whose variable is set now, for where a key comes from in Settings (no value). */
		const present = self.writable<readonly string[]>([]);
		const changedStates = () => {
			const now = [...states].flatMap(([name, state]) => (state.kind === "present" ? [name] : [])).sort();
			if (now.join("\n") !== present.value.join("\n")) present.set(now);
			for (const wake of waiters) wake();
		};
		self.on(names, async ({ value }) => {
			const now = new Set(value);
			for (const name of [...states.keys()]) if (!now.has(name)) states.delete(name);
			for (const name of now) if (!states.has(name)) states.set(name, { kind: "pending" });
			changedStates();
		});
		self.contribute(ShellVariableFollowers, [
			{
				follower: VARIABLES_FOLLOWER,
				names,
				changed: async (variable, value) => {
					states.set(
						variable,
						value === undefined || value === "" ? { kind: "missing" } : { kind: "present", value },
					);
					changedStates();
				},
				notFollowed: async (variables) => {
					const listed = new Set(variables);
					for (const [name, state] of states) {
						if (state.kind === "stopped" && !listed.has(name)) states.set(name, { kind: "pending" });
					}
					for (const name of listed) states.set(name, { kind: "stopped" });
					changedStates();
				},
			},
		]);
		/** `wanted`'s answer now, or `undefined` while one is pending or not named yet (one seen and gone: missing). */
		const answer = (wanted: readonly string[], seen: Set<string>): Read | undefined => {
			const found: Read = { values: new Map(), missing: [], stopped: [] };
			let waiting = false;
			for (const name of wanted) {
				const state = states.get(name);
				if (state !== undefined) seen.add(name);
				else if (seen.has(name)) {
					found.missing.push(name);
					continue;
				}
				if (state === undefined || state.kind === "pending") waiting = true;
				else if (state.kind === "present") found.values.set(name, state.value);
				else if (state.kind === "missing") found.missing.push(name);
				else found.stopped.push(name);
			}
			return waiting ? undefined : found;
		};
		/** `wanted`'s values once none is pending, within `context` (the call's budget). */
		const readVariables = (wanted: readonly string[], context: Context): Promise<Read> => {
			const seen = new Set<string>();
			const now = answer(wanted, seen);
			if (now !== undefined) return Promise.resolve(now);
			const signal = context.abortSignal;
			return new Promise<Read>((resolve, reject) => {
				const done = () => {
					waiters.delete(wake);
					signal?.removeEventListener("abort", aborted);
				};
				const wake = () => {
					const found = answer(wanted, seen);
					if (found === undefined) return;
					done();
					resolve(found);
				};
				const aborted = () => {
					done();
					reject(signal?.reason);
				};
				waiters.add(wake);
				signal?.addEventListener("abort", aborted, { once: true });
				if (signal?.aborted === true) aborted();
			});
		};

		/** The key from what the owner typed (`text`), resolved now: its value, or a `KeyProblem` naming no value. */
		const resolveKey = async (text: string, source: KeySource, budget: Context) => {
			if (source.kind === "key") return text;
			const ref = parseConfigValue(text);
			let value: string;
			if (ref.kind === "command") {
				const ran = await runKeyCommand(ref.command, budget.abortSignal!);
				if (ran.kind === "stopped") throw budget.abortSignal!.reason;
				if (ran.kind === "failed") throw new KeyProblem("key command failed");
				value = ran.value;
			} else {
				const read = await readVariables(variablesOf(ref), budget);
				if (read.stopped.length > 0)
					throw new KeyProblem("key can't be read now: the login shell's variables can't be read");
				const resolved = resolveTemplate(ref.parts, (name) => read.values.get(name));
				if (resolved.kind === "missing") {
					const list = new Intl.ListFormat("en", { type: "conjunction" }).format(
						resolved.names.map((name) => `$${name}`),
					);
					throw new KeyProblem(
						`key reads ${list}, which ${resolved.names.length === 1 ? "isn't" : "aren't"} set in the login shell`,
					);
				}
				value = resolved.value;
			}
			// Never into a request header that would refuse it with its value in the error.
			if (!HEADER_SAFE.test(value)) throw new KeyProblem("key isn't one a request header takes");
			return value;
		};

		/**
		 * `provider`'s key from the login shell's variable Pi's extension reads, when it is set; none when it isn't, or
		 * while the shell's variables can't be read: the providers without keys still answer.
		 */
		const fromEnvironment = async (provider: Provider, budget: Context) => {
			const name = KEY_VARIABLES[provider];
			let value: string | undefined;
			try {
				value = (await readVariables([name], budget)).values.get(name);
			} catch (error) {
				// The shell not read within the call's budget (a cold start): no key from it, so the providers without keys
				// still answer. A caller gone is the caller's; a key set here meanwhile reads again from it.
				if (budget.abortSignal?.aborted !== true) throw error;
				return null;
			}
			if (value === undefined) return null;
			if (!HEADER_SAFE.test(value)) throw new KeyProblem(`key from ${name} isn't one a request header takes`);
			return value;
		};

		/**
		 * `provider`'s key for one call: the one kept here, else the environment's, with the token it was read from
		 * (`null`: none kept here). Resolutions of one provider take turns, as a model provider's requests do (a call
		 * that stops waiting leaves the turns as they were); one whose kept key changes meanwhile is stopped (a command
		 * killed) and resolves once more from the newest.
		 */
		const takeTurn = turns<Provider>();
		/** The resolutions of each provider's key under way, stopped when it changes. */
		const attempts = new Map<
			Provider,
			Set<{ readonly token: string | null; readonly controller: AbortController }>
		>();
		const tokenOf = (provider: Provider) => stored.value.keys[provider]?.token ?? null;
		const providerKey = async (provider: Provider, thing: ThingId, budget: Context): Promise<Outcome> => {
			const signal = budget.abortSignal!;
			try {
				return await takeTurn(provider, signal, async () => {
					for (let tries = 0; ; tries++) {
						const entry = stored.value.keys[provider];
						const token = entry?.token ?? null;
						const controller = new AbortController();
						const running = attempts.get(provider) ?? new Set();
						attempts.set(provider, running);
						const reading = { token, controller };
						running.add(reading);
						const attempt = withAbortSignal(AbortSignal.any([signal, controller.signal]), budget);
						let outcome: Outcome;
						try {
							outcome = {
								token,
								value:
									entry === null
										? await fromEnvironment(provider, attempt)
										: await keptKey(entry, thing, attempt),
							};
						} catch (error) {
							outcome = { token, error };
						} finally {
							running.delete(reading);
						}
						if (tokenOf(provider) === token) return outcome;
						if (tries > 0) return { token: tokenOf(provider), error: new KeyProblem(CHANGED) };
					}
				});
			} catch (error) {
				// Its turn not come within the budget, or the caller gone: that provider's outcome, the caller's to judge.
				return { token: tokenOf(provider), error };
			}
		};
		/** A kept key, read from Secrets and resolved; none when this Pi can't read its value (a restore without its key). */
		const keptKey = async (entry: NonNullable<Static<typeof Kept>>, thing: ThingId, budget: Context) => {
			let text: string;
			try {
				text = await withSecret(
					secrets,
					{ thing, token: entry.token },
					(bytes) => new TextDecoder().decode(bytes),
					budget,
				);
			} catch (error) {
				if (!valueUnavailable(error)) throw error;
				return null;
			}
			return resolveKey(text, entry.source, budget);
		};

		// One write at a time, so two sets of one key never both put and one token is lost.
		let line: Promise<unknown> = Promise.resolve();
		const inLine = <T>(write: () => Promise<T>): Promise<T> => {
			const run = line.then(write);
			line = run.catch(() => undefined);
			return run;
		};
		/** Sets `provider`'s kept key to `kept` and removes the secret of the one it replaced. */
		const replace = async (provider: Provider, kept: Static<typeof Kept>, context: Context) => {
			const thing = await piThing(context);
			const old = await stored.change((draft) => {
				const was = draft.keys[provider]?.token ?? null;
				draft.keys[provider] = kept;
				return was;
			}, context);
			// A resolution of the key replaced stops (its command killed): it resolves again from the newest. A removal of
			// none changes nothing.
			// Only those reading the key replaced: one that already read the new key keeps it.
			if (old !== (kept?.token ?? null)) {
				for (const attempt of attempts.get(provider) ?? []) if (attempt.token === old) attempt.controller.abort();
			}
			// Removed whatever becomes of the call (a page closed): the token is gone from the document. A failure is reported
			// and leaves a secret no token names, which the store's next opening removes.
			if (old !== null) {
				await secrets
					.remove({ thing, token: old }, BACKGROUND_CONTEXT)
					.catch((error: unknown) =>
						reportError("web: a replaced key stays in the vault", error, BACKGROUND_CONTEXT),
					);
			}
		};
		return {
			keys: self.derive([stored], ([{ keys }]) =>
				PROVIDERS.flatMap((provider) => {
					const kept = keys[provider];
					return kept === null ? [] : [{ provider, source: kept.source }];
				}),
			),
			environment: self.derive([stored, present], ([{ keys }, set]) =>
				PROVIDERS.filter((provider) => keys[provider] === null && set.includes(KEY_VARIABLES[provider])),
			),
			setKey: ({ provider, key }, ctx) => {
				// pi's grammar, as a model provider's key value: a command, a template reading variables, else a key, its
				// escapes (`$$`, `$!`) read as the `$` and `!` they stand for.
				const typed = key.trim();
				const source = sourceOf(typed);
				const text = source.kind === "key" ? literalOf(typed) : typed;
				if (source.kind === "key" && !HEADER_SAFE.test(text)) {
					throw invalid("args", "web: a key is printable ASCII without spaces; a reference starts with $ or !");
				}
				return inLine(async () => {
					const thing = await piThing(ctx);
					const token = await secrets.put({ thing, value: new TextEncoder().encode(text) }, ctx);
					await replace(provider, { token, source }, ctx);
					return null;
				});
			},
			removeKey: ({ provider }, ctx) =>
				inLine(async () => {
					await replace(provider, null, ctx);
					return null;
				}),
			callKeys: async ({ use }, ctx) => {
				// One budget for every wait of the call; the providers resolve side by side, each one's failure its own
				// problem, so a key that fails leaves the others theirs.
				const budget = withAbortSignal(AbortSignal.timeout(KEYS_BUDGET_MS), ctx);
				const thing = await piThing(budget);
				const keys: Omit<KeysValue, "problems"> = { exa: null, parallel: null, jina: null, tavily: null };
				const problems: Partial<Record<Provider, string>> = {};
				const tokens = new Map<Provider, string | null>();
				const resolve = async (provider: Provider) => {
					const outcome = await providerKey(provider, thing, budget);
					tokens.set(provider, outcome.token);
					keys[provider] = null;
					delete problems[provider];
					if ("value" in outcome) {
						keys[provider] = outcome.value;
						return;
					}
					const { error } = outcome;
					// The caller gone: the call is.
					if (ctx.abortSignal?.aborted === true) throw error;
					if (error instanceof KeyProblem) problems[provider] = error.message;
					else if (budget.abortSignal?.aborted === true) {
						// Out of time: a provider with no key kept here is asked without one, as when the shell isn't read.
						if (tokenOf(provider) !== null) problems[provider] = "key took too long";
					} else {
						// A vault failing now: said without its words, reported for the owner.
						reportError(`web: ${NAMES[provider]}'s key can't be read`, error, ctx);
						problems[provider] = "key can't be read now";
					}
				};
				await Promise.all(KEYS_FOR[use].map(resolve));
				// A key changed while the others were read: read again, once; changed again, none.
				const moved = () => KEYS_FOR[use].filter((provider) => tokens.get(provider) !== tokenOf(provider));
				await Promise.all(moved().map(resolve));
				for (const provider of moved()) {
					keys[provider] = null;
					problems[provider] = CHANGED;
				}
				return { ...keys, problems };
			},
		};
	});
}

/** A key typed with no reference in it (`isReference` false): its template's text, escapes read. */
function literalOf(text: string): string {
	const ref = parseConfigValue(text);
	const resolved = ref.kind === "template" ? resolveTemplate(ref.parts, () => undefined) : undefined;
	return resolved?.kind === "value" ? resolved.value : text;
}

/** Where a key typed as `text` comes from: a reference's variables or command, else the text itself. */
function sourceOf(text: string): KeySource {
	if (!isReference(text)) return { kind: "key" };
	const ref = parseConfigValue(text);
	return ref.kind === "command" ? { kind: "command" } : { kind: "variables", names: variablesOf(ref) };
}

/** Admits a session's worker; anyone else is denied: the keys go only to the agents' calls. */
function workerOnly(_params: object, principal: PiRoamPrincipal) {
	return constant(principal.kind === "worker" ? allow({}) : deny("web: a session's worker only"));
}
