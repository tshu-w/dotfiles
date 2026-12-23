// Links node_modules/@earendil-works/pi-roam to an install of the same version outside the dotfiles repository, so the Roam
// tests can build the plugin: Chord refuses a built-in contract (`@earendil-works/pi-roam/v1/providers`) whose file
// lies in a node_modules inside the repository under test (docs/roam.md, "Tests"). `--check` only says whether the link
// is in place.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const { devDependencies } = JSON.parse(readFileSync("package.json", "utf8"));
const version = devDependencies["@earendil-works/pi-roam"];
// A development cache outside the dotfiles repository.
const outside = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-roam-dev", `pi-roam-${version}`);
const installed = join(outside, "node_modules", "@earendil-works", "pi-roam");
const link = join("node_modules", "@earendil-works", "pi-roam");
const linked = () => {
  try { return readlinkSync(link) === installed; } catch { return false; }
};
if (process.argv.includes("--check")) {
  if (!linked()) {
    console.error(`${link} is not linked to Pi Roam ${version} outside the repository: run npm run link:roam`);
    process.exit(1);
  }
} else if (!linked()) {
  if (!existsSync(installed)) {
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "package.json"), JSON.stringify({ private: true }));
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", `@earendil-works/pi-roam@${version}`], { cwd: outside, stdio: "inherit" });
  }
  rmSync(link, { recursive: true, force: true });
  symlinkSync(installed, link);
}
