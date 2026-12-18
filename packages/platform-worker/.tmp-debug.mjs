// 调试：LEGACY_CLIENT 模板字面量渲染后的内容是否包含迁移目标串
import { readFileSync } from "node:fs";

const testSource = readFileSync("test/publish-auth-redirect-migration.test.ts", "utf8");
const m = testSource.match(/const LEGACY_CLIENT = `([\s\S]*?)`;/);
const rendered = m[1].replace(/\\`/g, "`").replace(/\\\$\{/g, "${");
const target = 'const target = base === "/" ? "/login" : `$' + "$" + "{base}login`;";
console.log("target:", JSON.stringify(target));
for (const line of rendered.split("\n")) {
    if (line.includes("const target")) console.log("line:", JSON.stringify(line));
}
console.log("includes:", rendered.includes(target));
