import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const sharedSrc = fileURLToPath(new URL("../platform-shared/src", import.meta.url));
const codingAgentSrc = fileURLToPath(new URL("../coding-agent/src/index.ts", import.meta.url));
const tuiSrc = fileURLToPath(new URL("../tui/src/index.ts", import.meta.url));
const aiSrc = fileURLToPath(new URL("../ai/src/index.ts", import.meta.url));
const agentSrc = fileURLToPath(new URL("../agent/src/index.ts", import.meta.url));

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		testTimeout: 30000,
		env: { PI_OFFLINE: "1" },
		unstubEnvs: true,
		reporters: ["dot"],
		silent: "passed-only",
	},
	resolve: {
		alias: [
			{ find: /^@nexbuild\/platform-shared\/schema$/, replacement: `${sharedSrc}/schema.ts` },
			{ find: /^@nexbuild\/platform-shared\/crypto$/, replacement: `${sharedSrc}/crypto.ts` },
			{ find: /^@nexbuild\/platform-shared\/storage$/, replacement: `${sharedSrc}/storage/index.ts` },
			{ find: /^@nexbuild\/platform-shared$/, replacement: `${sharedSrc}/index.ts` },
			{ find: /^@earendil-works\/pi-coding-agent$/, replacement: codingAgentSrc },
			// the coding-agent source pulls @earendil-works/pi-tui in by package name; without this
			// alias it resolves to the workspace package's dist (absent unless built first)
			{ find: /^@earendil-works\/pi-tui$/, replacement: tuiSrc },
			{ find: /^@earendil-works\/pi-ai$/, replacement: aiSrc },
			{ find: /^@earendil-works\/pi-agent-core$/, replacement: agentSrc },
		],
	},
});
