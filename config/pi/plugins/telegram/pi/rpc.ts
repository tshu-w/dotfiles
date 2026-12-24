// A `pd main --name <entry> --mode rpc` client: commands and their responses, and the Session's events, of every turn.
import { type ChildProcess, spawn } from "node:child_process";

export class Rpc {
	child: ChildProcess;
	pending = new Map<string, (response: any) => void>();
	next = 0;
	stderr = "";
	closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	ended = false;

	constructor(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, onEvent: (event: any) => void) {
		this.child = spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
		let buffer = "";
		this.child.stdout!.setEncoding("utf8");
		this.child.stdout!.on("data", (chunk: string) => {
			buffer += chunk;
			for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				if (!line.trim()) continue;
				let value: any;
				try {
					value = JSON.parse(line);
				} catch {
					continue;
				}
				const answer = value.type === "response" ? this.pending.get(value.id) : undefined;
				if (answer) {
					this.pending.delete(value.id);
					answer(value);
				} else if (value.type !== "response") onEvent(value);
			}
		});
		this.child.stderr!.setEncoding("utf8");
		// pd says on each connection to a running host that it keeps the host's options.
		this.child.stderr!.on("data", (text: string) => (this.stderr = (this.stderr + text).slice(-4000)));
		this.child.stdin!.on("error", () => undefined);
		this.closed = new Promise((resolve) =>
			this.child.once("close", (code, signal) => {
				this.ended = true;
				for (const answer of this.pending.values()) answer({ unanswered: "The RPC client exited." });
				this.pending.clear();
				resolve({ code, signal });
			}),
		);
		this.child.on("error", (error) => (this.stderr += `\n${error.message}`));
	}

	/**
	 * A command's data; rejects with its error, or when the client exits or `timeout` passes first, which says nothing of
	 * whether the Session carried the command out: such an error has `unanswered`.
	 */
	async request(type: string, params: object = {}, timeout = 30000): Promise<any> {
		const unanswered = (error: string) => Object.assign(new Error(error), { unanswered: true });
		if (this.ended) throw unanswered("The RPC client exited.");
		const id = `t${++this.next}`;
		const response: any = await new Promise((resolve) => {
			const timer = setTimeout(() => (this.pending.delete(id), resolve({ unanswered: `RPC ${type} timed out.` })), timeout);
			this.pending.set(id, (value) => (clearTimeout(timer), resolve(value)));
			this.child.stdin!.write(`${JSON.stringify({ id, type, ...params })}\n`);
		});
		// pd's answer for the commands of a connection its host's end cut off, before it opens the Session again.
		if (response.unanswered || response.error === "The Session stopped.") throw unanswered(response.unanswered ?? response.error);
		if (!response.success) throw new Error(response.error || `RPC ${type} failed.`);
		return response.data;
	}

	/** Ends the client, within 10 seconds; the Session, and a turn it runs, go on in their host. */
	async close() {
		if (!this.ended) this.child.stdin!.end();
		const term = setTimeout(() => this.child.kill("SIGTERM"), 5000);
		const kill = setTimeout(() => this.child.kill("SIGKILL"), 10000);
		await this.closed;
		clearTimeout(term);
		clearTimeout(kill);
	}
}
