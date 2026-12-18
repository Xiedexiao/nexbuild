# Changelog

## [Unreleased]

### Added

- 按项目缓存 `node_modules`（`.nb-project-deps`），恢复轮优先零拷贝 symlink 命中。
- 清理快照目录中的孤儿 tar 文件。
- 引擎预装 5 个 pi 社区扩展（web-access / subagents / mcp-adapter / agent-browser-native / rewind），每轮随引擎以重复 `-e` 加载，`PLATFORM_EXTENSIONS_DIR`/`PLATFORM_EXTENSIONS` 可裁剪。
- 每轮生成物化管理员配置的 MCP 服务到工作区 `.mcp.json`（pi-mcp-adapter 约定），stdio 环境变量与远程请求头解密后写入，注入失败不阻塞生成。

### Changed

- 轮末快照收尾（迁移快照、代码版本快照、上传与修剪）移至工作区锁释放后异步执行，下一轮启动前等待同项目未完成的收尾。
- 发布在后端 `package.json`/`package-lock.json` 未变化时硬链接复用上一版制品的 `node_modules`，跳过重装。
