import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const sharedSrc = fileURLToPath(new URL("../platform-shared/src", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		reporters: ["dot"],
		silent: "passed-only",
	},
	resolve: {
		alias: [
			{ find: /^@nexbuild\/platform-shared\/schema$/, replacement: `${sharedSrc}/schema.ts` },
			{ find: /^@nexbuild\/platform-shared\/crypto$/, replacement: `${sharedSrc}/crypto.ts` },
			{ find: /^@nexbuild\/platform-shared$/, replacement: `${sharedSrc}/index.ts` },
		],
	},
});
