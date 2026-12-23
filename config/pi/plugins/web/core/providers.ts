// The providers whose keys a host keeps, apart from the core's requests: no Node module, so a page (Pi Roam's keys
// sheet) imports it too.

/** The providers whose keys a host keeps, with the environment variables Pi reads them from. */
export const KEY_VARIABLES = { exa: "EXA_API_KEY", parallel: "PARALLEL_API_KEY", jina: "JINA_API_KEY", tavily: "TAVILY_API_KEY" } as const;

export type Provider = keyof typeof KEY_VARIABLES;
export const PROVIDERS = Object.keys(KEY_VARIABLES) as Provider[];

/**
 * The providers' keys for one call, `null` where there is none; `problems`, a provider whose key the host could not get
 * (a reference that failed), in words naming no value: that provider is not asked.
 */
export type Keys = Record<Provider, string | null> & { readonly problems?: Partial<Record<Provider, string>> };

/** The providers whose keys each tool may use: fetch asks Exa and Jina Reader only. */
export const KEYS_FOR = { search: PROVIDERS, fetch: ["exa", "jina"] } as const satisfies Record<string, readonly Provider[]>;
