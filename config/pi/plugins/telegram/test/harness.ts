// The end-to-end tests' world: a temporary home with Pi's agent directory, pi-agents, the fake model and this plugin;
// the fake Bot API; and the daemon, in this process, driving real `pd` hosts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { paths } from "../pi/control.ts";
import { Daemon, HOST_ARGS, hostEnv, type Options } from "../pi/daemon.ts";
import { FakeBot } from "./fake-bot.ts";

export const TOKEN = "123456:TEST-token-never-shown-0123456789abcdef";
const here = dirname(fileURLToPath(import.meta.url));
export const PLUGIN = resolve(here, "..");
/** pi-agents' extension beside the first `pd` on PATH that is pi-agents' own, not a wrapper, so that hosts load its version. */
const agentsExtension = resolve(
	execFileSync("/usr/bin/which", ["-a", "pd"], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map((file) => realpathSync(file))
		.find((file) => file.endsWith("/bin/pd.mjs"))!,
	"../../src/index.ts",
);

export async function until<T>(check: () => T | Promise<T>, label: string, ms = 30000): Promise<NonNullable<T>> {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value as NonNullable<T>;
		if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
		await delay(50);
	}
}

export class World {
	base: string;
	env: NodeJS.ProcessEnv;
	paths: ReturnType<typeof paths>;
	bot = new FakeBot(TOKEN);
	daemons: Daemon[] = [];
	exits: number[] = [];

	constructor({ speed = 1 }: { speed?: number } = {}) {
		this.base = realpathSync(mkdtempSync(join(process.env.TMPDIR || "/tmp", "tg-")));
		const dir = (name: string) => (mkdirSync(join(this.base, name), { recursive: true, mode: 0o700 }), join(this.base, name));
		const clock = join(this.base, "clock.mjs");
		// A host's clock and intervals `speed` times faster, so that its 10 minutes of idling pass in seconds.
		writeFileSync(clock, `if (process.env.PI_AGENTS_HOST && ${speed} !== 1) {\n  const now = Date.now, start = now();\n  Date.now = () => start + (now() - start) * ${speed};\n  const interval = globalThis.setInterval;\n  globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms / ${speed}, ...args);\n}\n`);
		this.env = {
			...process.env,
			HOME: dir("home"),
			XDG_CONFIG_HOME: dir("config"),
			XDG_DATA_HOME: dir("data"),
			XDG_STATE_HOME: dir("state"),
			XDG_CACHE_HOME: dir("cache"),
			PI_CODING_AGENT_DIR: dir("agent"),
			PI_AGENTS_STATE_DIR: join(this.base, "agents"),
			PI_OFFLINE: "1",
			PI_SKIP_VERSION_CHECK: "1",
			TG_MODEL_LOG: join(this.base, "model.log"),
			TG_RELEASE: join(this.base, "release"),
			NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${clock}`.trim(),
		};
		writeFileSync(
			join(this.base, "agent", "settings.json"),
			JSON.stringify({
				extensions: [join(here, "fixtures", "model.ts"), agentsExtension, join(PLUGIN, "pi", "index.ts")],
				defaultProvider: "tg-test",
				defaultModel: "fake",
				quietStartup: true,
				radiusIntroShown: true,
				"pi-agents": { messageUser: true },
			}),
		);
		this.paths = paths(this.env);
		mkdirSync(this.paths.state, { recursive: true, mode: 0o700 });
		mkdirSync(dirname(this.paths.token), { recursive: true, mode: 0o700 });
		writeFileSync(this.paths.enabled, "");
		writeFileSync(this.paths.token, TOKEN, { mode: 0o600 });
		writeFileSync(this.paths.allowed, "[42]\n", { mode: 0o600 });
	}

	options(): Options {
		return { paths: this.paths, entry: "telegram", apiBase: this.bot.base, pd: "pd", env: hostEnv(this.env), hostArgs: HOST_ARGS, idleMs: 60000, checkMs: 500, typingMaxMs: 60000, connectAttempts: 3, retryMs: 300, progressDelay: 200, log: (line) => this.log.push(line) };
	}

	log: string[] = [];

	async start(overrides: Partial<Options> = {}) {
		if (!this.bot.base) await this.bot.start();
		const daemon = new Daemon({ ...this.options(), ...overrides });
		daemon.exit = (code) => void this.exits.push(code);
		await daemon.start();
		this.daemons.push(daemon);
		return daemon;
	}

	release() {
		writeFileSync(this.env.TG_RELEASE!, "");
	}

	requests(): { tools: string[]; sections: Record<string, string>; messages: { role: string; text: string }[] }[] {
		const file = this.env.TG_MODEL_LOG!;
		return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	}

	mains(): Record<string, string> {
		const file = join(this.base, "agents", "main.json");
		return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	}

	/** The entries of a chat's main Agent Session. */
	entries(chat = "42"): any[] {
		const file = this.mains()[`telegram:${chat}`];
		return file && existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
	}

	hosts(): number[] {
		const runtime = join(this.base, "agents", "runtime");
		return existsSync(runtime) ? readdirSync(runtime).flatMap((name) => /^h-(\d+)\.sock$/.exec(name)?.[1] ?? []).map(Number) : [];
	}

	async close() {
		for (const daemon of this.daemons) await daemon.shutdown(0);
		// The hosts the tests started, by their sockets in this world's runtime directory.
		for (const pid of this.hosts()) {
			try {
				if (pid > 1) process.kill(pid, "SIGKILL");
			} catch {}
		}
		await this.bot.stop();
		await delay(200);
		rmSync(this.base, { recursive: true, force: true });
	}
}
