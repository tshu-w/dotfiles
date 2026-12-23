// The owner's keys, after the web tools' switches in Settings: one row per provider saying whether a key is kept,
// opening a sheet to type a new one or remove it. A key typed goes to the server once and is never shown again. Owners
// only (`WebKeys` admits no one else): for anyone else the part draws nothing.

import type { Context } from "@earendil-works/pi-roam/v1";
import {
	ActionRow,
	ErrorLine,
	InputRow,
	KeyIcon,
	RowHeading,
	RowList,
	RowNote,
	RowSheet,
	useAction,
	useHeld,
	useMe,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { KEY_VARIABLES, PROVIDERS, type Provider } from "../core/providers.ts";
import { messages } from "./messages.ts";
import { type KeySource, WebKeys } from "./own.ts";

/** What the part reads of `WebKeys`. */
const KEYS_READ = ["keys", "environment"] as const;

/** The providers' names as people know them. */
const NAMES: Record<Provider, string> = { exa: "Exa", parallel: "Parallel", jina: "Jina", tavily: "Tavily" };

/** The keys' rows for an owner; nothing for anyone else. */
export function KeysPart() {
	const { t } = useMessages(messages);
	const me = useMe();
	const owner = me?.kind === "person" && me.owner;
	const hold = useHeld(WebKeys, owner ? {} : undefined, KEYS_READ);
	const [open, setOpen] = useState<Provider>();
	if (hold.kind !== "ready") return null;
	const kept = new Map(hold.held.data.keys.map(({ provider, source }) => [provider, source]));
	const environment = hold.held.data.environment;
	/** Where `provider`'s key comes from, in words: never its value or a command's text. */
	const sourceText = (provider: Provider) => {
		const source: KeySource | undefined = kept.get(provider);
		if (source === undefined) {
			return environment.includes(provider) ? t("fromEnvironment", KEY_VARIABLES[provider]) : t("notSet");
		}
		if (source.kind === "key") return t("setHere");
		if (source.kind === "command") return t("setHereFromCommand");
		return t(
			"setHereFromVariables",
			source.names.map((name) => `$${name}`),
		);
	};
	return (
		<>
			<RowHeading>{t("keys")}</RowHeading>
			<RowNote>{t("keysNote")}</RowNote>
			<RowList>
				{PROVIDERS.map((provider) => (
					<ValueRow
						data={{ "data-web-key": provider }}
						key={provider}
						label={NAMES[provider]}
						onChoose={() => setOpen(provider)}
						value={sourceText(provider)}
					/>
				))}
			</RowList>
			{open === undefined ? null : (
				<RowSheet Icon={KeyIcon} line={null} onClose={() => setOpen(undefined)} title={NAMES[open]}>
					{() => (
						<KeySheet
							keys={hold.held.plain}
							current={sourceText(open)}
							kept={kept.has(open)}
							onDone={() => setOpen(undefined)}
							provider={open}
						/>
					)}
				</RowSheet>
			)}
		</>
	);
}

/** `WebKeys` as an owner holds it: its methods. */
type KeysAccess = {
	readonly setKey: (args: { readonly provider: Provider; readonly key: string }, context: Context) => Promise<null>;
	readonly removeKey: (args: { readonly provider: Provider }, context: Context) => Promise<null>;
};

/**
 * One provider's key: typed and saved (Enter or Save), or removed while one is kept. What is kept is never shown: the
 * field is empty, its placeholder says where the key comes from.
 */
function KeySheet({
	keys,
	provider,
	current,
	kept,
	onDone,
}: {
	readonly keys: KeysAccess;
	readonly provider: Provider;
	readonly current: string;
	readonly kept: boolean;
	readonly onDone: () => void;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [key, setKey] = useState("");
	const typed = key.trim();
	const save = async () => {
		if (typed === "" || action.pending) return;
		if ((await action.run((ctx) => keys.setKey({ provider, key: typed }, ctx))).kind === "done") onDone();
	};
	const remove = async () => {
		if (action.pending) return;
		if ((await action.run((ctx) => keys.removeKey({ provider }, ctx))).kind === "done") onDone();
	};
	return (
		<>
			<RowList>
				<InputRow
					data={{ "data-web-key-value": provider }}
					label={t("key")}
					onChange={setKey}
					onSubmit={() => void save()}
					placeholder={current}
					secret
					value={key}
				/>
				<ActionRow disabled={typed === "" || action.pending} label={t("save")} onChoose={() => void save()} />
				{kept ? (
					<ActionRow danger disabled={action.pending} label={t("remove")} onChoose={() => void remove()} />
				) : null}
			</RowList>
			<RowNote>{t("keyHint", KEY_VARIABLES[provider])}</RowNote>
			<ErrorLine text={action.error} />
		</>
	);
}
