import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const sharedSrc = fileURLToPath(new URL("../platform-shared/src", import.meta.url));

// 前缀无关化：产物与部署前缀解耦，外部 nginx 只需剥前缀转发即可在任意挂载点使用。
//   - build：base 恒为相对 "./"——vite 把 index.html 的静态资源引用写成相对路径
//     （./assets/...），浏览器按文档 base（挂载点）解析，自动补上任意反代前缀；
//   - serve/dev（npm run dev）：base "/"，本地开发走根路径 + 下方 proxy。
// 配合 hash 路由（main.tsx）与全站相对地址（src/lib/rel-url.ts），产物无需任何启动期/
// 构建期前缀注入，也不依赖 VITE_BASE / 占位符替换——一次构建，任意前缀/根路径/子域名直接可用。

export default defineConfig(({ command }) => ({
	base: command === "build" ? "./" : "/",
	plugins: [react()],
	resolve: {
		alias: [
			{ find: "@nexbuild/platform-shared/schema", replacement: `${sharedSrc}/schema.ts` },
			{ find: "@nexbuild/platform-shared", replacement: `${sharedSrc}/index.ts` },
		],
	},
	server: {
		port: 5173,
		proxy: {
			"/api": { target: "http://127.0.0.1:8080", changeOrigin: true },
			"/internal": { target: "http://127.0.0.1:8080", changeOrigin: true },
			"/preview": { target: "http://127.0.0.1:8080", changeOrigin: true, ws: true },
			"/apps": { target: "http://127.0.0.1:8080", changeOrigin: true },
		},
	},
	build: {
		outDir: "dist",
		sourcemap: true,
	},
}));
