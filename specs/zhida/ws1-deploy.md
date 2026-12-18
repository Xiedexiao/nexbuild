# WS1 — 部署与基础设施（deploy lane）

所有权：`deploy/**`、`scripts/dev-*.sh`（新建）、`.dockerignore`、`deploy/README.md`（新建）。
禁止改动：packages/**（其他 lane 正在写）、根 package.json/tsconfig.json。

## 已有基线（orchestrator 写好，可修改完善）
- deploy/docker-compose.yml：postgres:16-alpine、redis:7-alpine、api、worker、web(nginx :3100->80)；卷 pgdata/redisdata/workspaces/releases；api/worker 共享 /data/workspaces 与 /data/releases。
- deploy/Dockerfile.api / Dockerfile.worker / Dockerfile.web：多阶段，node:24-bookworm 构建（npm ci --ignore-scripts → npm run build（pi 链）→ npm run build --workspace @nexbuild/platform-*），运行阶段拷整仓。
- deploy/nginx/web.conf：/ → SPA，/api/、/preview/（含 WS upgrade + map）、/apps/ → api:8080，SSE proxy_buffering off。
- deploy/.env.example。

## 任务
1. `docker compose -f deploy/docker-compose.yml config` 验证通过；修正问题。
2. **实际构建三个镜像**：`docker build -f deploy/Dockerfile.api -t nexbuild-api:test .`（web/worker 同理，在仓库根执行）。修 Dockerfile 直到构建成功（当前 server/worker 是占位代码，能编译即可）。构建慢没关系，必须真跑。
3. compose 补 healthcheck：api `node -e fetch('http://127.0.0.1:8080/api/v1/health/live')`（间隔 10s，retries 6，start_period 30s）；worker 用文件心跳或 /healthz 由 WS3 提供——compose 里先按 `test: ["CMD","node","-e","require('fs').existsSync('/tmp/nb-worker-alive')"]`，并在 README 标注依赖 WS3 写心跳文件 `/tmp/nb-worker-alive`（每 30s touch）。web 用 wget --spider /。
4. 资源限制：api/worker cpus/memory（worker 4cpu/4g，api 1cpu/1g），logging json-file 20m×3。worker 加 `init: true`。
5. deploy/docker-compose.infra.yml：仅 postgres+redis（本机开发用，端口 5433/6379 映射 127.0.0.1）。
6. scripts/dev-up.sh：起 infra compose + 提示本机跑 api/worker/web 的命令（PATH 用 ~/.nvm/versions/node/v24.15.0/bin）。scripts/dev-infra-down.sh。
7. deploy/README.md：完整部署手册——前置条件、.env 生成（openssl rand -hex 32 做 JWT_SECRET；BOOTSTRAP_ADMIN_PASSWORD 必填提示）、`docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build`、首登流程、常见故障（端口占用、卷权限、镜像重建）、本机开发流程（infra compose + npm run build + tsx/node 运行）。
8. compose 里 api/worker 环境补 `PI_CLI_PATH=/repo/packages/coding-agent/dist/bundle/cli.js`、`ENCRYPTION_SECRET=${JWT_SECRET}`（worker 解密 provider key 用）。
9. 端到端冒烟：up -d 后 postgres/redis healthy、api 起来（占位入口需 WS2 落地才有 /health/live；WS1 验证到"容器不退出+web 返回占位页"即可，完整验证由 orchestrator 集成阶段做）。验证完 `docker compose down`（保留卷）。

## 验收
- 三个镜像真实构建成功（贴出 docker build 结尾输出）。
- compose config 无告警；infra compose 可起 pg+redis。
- README 覆盖从零到 http://localhost:3100 的每一步。
