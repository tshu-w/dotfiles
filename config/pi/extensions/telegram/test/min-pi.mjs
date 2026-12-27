// Runs the tests again on the lowest Pi this plugin supports, 1.10.0, put first on PATH as `pi`, which the tests' loader
// and pd's hosts then use: the package in PI_MIN_PACKAGE_DIR, or else one npm installs, without scripts, in a
// temporary directory, from its cache when it has it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "1.10.0";
const NAME = "@earendil-works/pi-coding-agent";
const work = mkdtempSync(join(tmpdir(), "min-pi-"));
try {
	let dir = process.env.PI_MIN_PACKAGE_DIR;
	if (!dir) {
		execFileSync("npm", ["install", "--prefix", work, "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", "--no-save", `${NAME}@${VERSION}`], { stdio: "inherit" });
		dir = join(work, "node_modules", NAME);
	}
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	if (pkg.name !== NAME || pkg.version !== VERSION) throw new Error(`${dir} is not ${NAME} ${VERSION}.`);
	const cli = join(dir, typeof pkg.bin === "string" ? pkg.bin : pkg.bin.pi);
	writeFileSync(join(work, "pi"), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`, { mode: 0o755 });
	console.log(`Pi ${pkg.version} from ${dir}`);
	execFileSync("npm", ["test"], { stdio: "inherit", env: { ...process.env, PATH: `${work}:${process.env.PATH}` } });
} finally {
	rmSync(work, { recursive: true, force: true });
}
