import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		reporters: ["dot"],
		silent: "passed-only",
	},
	resolve: {
		alias: [
			{ find: /^@nexbuild\/platform-shared\/crypto$/, replacement: `${srcDir}/crypto.ts` },
			{ find: /^@nexbuild\/platform-shared\/storage$/, replacement: `${srcDir}/storage/index.ts` },
			{ find: /^@nexbuild\/platform-shared$/, replacement: `${srcDir}/index.ts` },
		],
	},
});
