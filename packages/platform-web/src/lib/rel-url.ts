// 浏览器侧 URL 的相对化（前缀无关化部署的唯一前端代入点）。
//
// 平台用「hash 路由 + 全站相对地址」实现前缀无关：外部 nginx 只需
//   location /xxx/ { proxy_pass http://平台:3100/; }   # 末尾斜杠剥前缀
// 平台部署侧零配置、零文件修改，即可在任意前缀 / 任意深度 / 根路径 / 子域名下全功能可用。
//
// 为什么这样就能无感：
//   - hash 路由：页面真实路径恒等于挂载点（如 /xxx/），路由状态在 "#" 之后——刷新、深链、
//     前进后退都不再产生「挂载前缀 vs 应用路由」的歧义路径，服务端无需知道前缀。
//   - 相对地址：本模块把根相对 URL（以 "/" 开头）转成「相对当前文档」的相对串。浏览器解析
//     相对 URL 时以文档 base（= 挂载点，location.pathname 中 "#" 之前的目录部分）为基准，
//     自动补上任意前缀；剥前缀后平台收到的仍是根路径。fetch / iframe src / window.open /
//     <a href> 都接受相对串，无需知道前缀。
//
// 服务端 DTO / 事件里的根相对 URL（/apps/{slug}/、/preview/{id}/、/api/v1/... 下载链接）保持
// 根相对不变——服务端对前缀无知，统一在前端消费处经 relUrl 转换（保持单一代入点）。

/**
 * Turn a root-relative path into a document-relative string (strip leading slashes), so the
 * browser resolves it against the current mount point under any reverse-proxy prefix.
 *
 * 相对当前文档解析：浏览器会自动补上任意挂载前缀（含根路径），因此产物与部署前缀解耦。
 * 例：relUrl("/apps/x/") -> "apps/x/"；在 /nexbuild/ 下解析为 /nexbuild/apps/x/，
 * 在根路径下解析为 /apps/x/。
 *
 * @param path 以 "/" 开头的根相对路径（服务端 DTO 或字面量）；已是相对串时原样返回。
 */
export function relUrl(path: string): string {
	return path.replace(/^\/+/, "");
}

/**
 * Build a shareable ABSOLUTE url for a server path (e.g. a published app "/apps/{slug}/"),
 * resolved against the current document base so the mount prefix is preserved.
 *
 * 用于「复制链接」：剪贴板需要可直接粘贴打开的绝对地址。这些目标是平台自身提供的**服务端路径**
 * （发布应用 /apps/{slug}/），不是 SPA 的 hash 路由，因此解析结果不含 "#"：
 *   new URL("apps/slug/", "https://host/nexbuild/#/admin") -> "https://host/nexbuild/apps/slug/"
 * hash 路由下 location.pathname 恰为挂载点，故相对解析天然带上正确前缀。
 *
 * @param path 以 "/" 开头的根相对服务端路径（或已相对化的串）。
 */
export function absoluteUrl(path: string): string {
	return new URL(relUrl(path), document.baseURI).href;
}
