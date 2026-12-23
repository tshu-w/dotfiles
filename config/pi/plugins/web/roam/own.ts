// The plugin's own objects on the server: the providers' keys as owners set them (`WebKeys`), and as a session's worker
// takes them for one call (`CallKeys`). What an owner typed (a key, or a reference to one: `"$NAME"`, `"!command"`) is
// kept in Secrets for Pi's web tools thing; neither object answers it to anyone, and a worker gets a key only for the
// call that asks, a reference resolved on the server for that call.

import { arr, lit, method, nul, obj, oneOf, opt, Server, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { PROVIDERS, type Provider } from "../core/providers.ts";
import { webPlugin } from "./plugin.ts";

/** A provider whose key Pi keeps: Exa, Parallel, Jina or Tavily. */
export const KeyProvider = oneOf(...(PROVIDERS as [Provider, ...Provider[]]));

/**
 * What an owner types for a key, trimmed, without control characters: a key (printable ASCII without spaces, as a
 * request header takes it, so no request refuses it with its value in the error; the server checks it), or a reference
 * (`"$NAME"` / `"${NAME}"`, `"!command"`).
 */
export const KeyValue = str({ min: 1, max: 4000, pattern: "^[^\\u0000-\\u001F\\u007F]+$" });

/**
 * Where a kept key comes from: typed as it is (`key`), the login shell's variables (`variables`, their names), or a
 * command's output (`command`, never its text).
 */
export const KeySource = union([
	obj({ kind: lit("key") }),
	obj({ kind: lit("variables"), names: arr(str()) }),
	obj({ kind: lit("command") }),
]);

/** Where a kept key comes from. */
export type KeySource = Static<typeof KeySource>;

/** The keys kept, each with where it comes from. */
export const KeptKeys = arr(obj({ provider: KeyProvider, source: KeySource }));

/**
 * Owners only: the keys kept and where each comes from (`keys`), the providers with none kept whose variable of the
 * login shell is set (`environment`: their key comes from it), and setting or removing one.
 */
export const WebKeys = webPlugin.remote("keys", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { keys: KeptKeys, environment: arr(KeyProvider) },
	methods: {
		/** Keeps `key` (a key or a reference) for `provider`, in place of the one kept. */
		setKey: method(obj({ provider: KeyProvider, key: KeyValue })),
		/** Forgets `provider`'s key; nothing when none is kept. */
		removeKey: method(obj({ provider: KeyProvider })),
	},
});

/** Each provider's key, `null` where none is kept. */
export const Keys = obj({
	exa: union([str(), nul()]),
	parallel: union([str(), nul()]),
	jina: union([str(), nul()]),
	tavily: union([str(), nul()]),
	/** A provider whose key could not be had for the call, why in words naming no value or command: it is not asked. */
	problems: obj({ exa: opt(str()), parallel: opt(str()), jina: opt(str()), tavily: opt(str()) }),
});

/** The tool a call's keys are for: a fetch gets only Exa's and Jina's. */
export const KeysUse = oneOf("search", "fetch");

/**
 * A session's worker only: the keys the call it makes now may use (`use`), read from Secrets at each ask; `null` for
 * the others.
 */
export const CallKeys = webPlugin.remote("call-keys", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { keys: method(obj({ use: KeysUse }), Keys) },
});
