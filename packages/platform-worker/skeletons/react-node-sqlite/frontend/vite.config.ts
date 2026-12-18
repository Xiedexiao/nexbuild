import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 平台在发布构建时注入 VITE_BASE="./"（相对 base）：产物内资源引用全部相对当前文档，
// 配合 hash 路由（src/main.tsx）使已发布应用在任意反代前缀下都可用，无需重建。
// 预览时由平台生成的配置覆盖 base（/preview/{id}/）。
// 本文件为冻结约定：不要修改 base 的取值方式，不要移除 @vitejs/plugin-react。
// 注意：此前发布的旧应用用绝对 /apps/{slug}/ base，需重新发布才能在子路径下工作。
export default defineConfig({
	base: process.env.VITE_BASE || "/",
	plugins: [react()],
});
