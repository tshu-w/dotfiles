// Loads the Pi extension as Pi does, with jiti and Pi's own copies of its imports, from the Pi on PATH (pi-package.cjs),
// whose dependencies sit in its own node_modules or, as an npm install hoists them, above it.
const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

const PI_PACKAGE = require("../../../scripts/pi-package.cjs").piPackage();

/** The file `relative` of a package Pi depends on, as Node would resolve it from Pi's package. */
function dependency(relative) {
	for (let dir = PI_PACKAGE; dirname(dir) !== dir; dir = dirname(dir)) {
		const file = join(dir, "node_modules", relative);
		if (existsSync(file)) return file;
	}
	throw new Error(`Cannot find ${relative} from ${PI_PACKAGE}`);
}

const { createJiti } = require(dependency("jiti/lib/jiti.cjs"));

function createPiJiti(filename) {
	return createJiti(filename, {
		interopDefault: true,
		alias: {
			"@earendil-works/pi-coding-agent": join(PI_PACKAGE, "dist/index.js"),
			typebox: dependency("typebox/build/index.mjs"),
		},
	});
}

module.exports = { PI_PACKAGE, createPiJiti };
