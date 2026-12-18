// highlight.js 10.x 的官方类型（types/index.d.ts）内已含 lib/core.js 与 lib/languages/* 的
// 环境模块声明，但只有主入口被引用时才会加载；平台只导入子路径，声明不会被自动引入。
// 这里用显式 reference 把官方类型接入全局，子路径导入即可命中（无需新增 @types 依赖）。
/// <reference types="highlight.js" />
