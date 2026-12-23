// The web plugin's texts people see: its tools kind's Settings, its switches and the owner's keys.

import { webPlugin } from "./plugin.ts";

/** A list in a sentence: "$A and $B". */
const LIST = new Intl.ListFormat("en", { type: "conjunction" });

/** The web plugin's texts, by key. */
export const messages = webPlugin.messages({
	en: {
		kindTitle: "Web",
		// Its tools kind's Settings (`switchesPage`): the note, what hiding it means, a row per switch.
		toolsNote: "Agents can search the web and read pages.",
		toolsHidden: "Disabled here: agents here and below get no web tools.",
		toolSearch: "Search the web",
		toolFetch: "Read pages and search within them",
		// The owner's keys, after the switches.
		keys: "Keys",
		keysNote:
			"Search asks Exa, Parallel and Jina with their keys, then Tavily; a page is read by Exa with its key, else by Jina Reader. Without keys, Tavily and Jina Reader answer within their own limits. A key not set here comes from the login shell's EXA_API_KEY, PARALLEL_API_KEY, JINA_API_KEY or TAVILY_API_KEY when it is set. The keys serve every session of this Pi.",
		// Where each key comes from, never its value.
		setHere: "Set here",
		setHereFromVariables: (names: readonly string[]) => `Set here: from ${LIST.format(names)}`,
		setHereFromCommand: "Set here: from a command",
		fromEnvironment: (variable: string) => `From the environment (${variable})`,
		keyHint: (variable: string) =>
			`A key, or "$NAME" to read a variable of the login shell, or "!command" to run a command on the server, at each call. With none set here, the key is the login shell's ${variable} when it is set.`,
		notSet: "Not set",
		key: "Key",
		save: "Save",
		remove: "Remove",
	},
});
