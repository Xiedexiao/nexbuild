# NexBuild base runtime image for published applications (specs/zhida/20-deployment.md §2.1).
#
#   nexbuild-app-runtime:1
#
# Every release image is `FROM nexbuild-app-runtime:1` plus the release's artifacts:
#   COPY static/ /app/static     frontend build output
#   COPY server/ /app/server     optional node backend (server.js)
# The image only adds the platform-maintained serve.mjs, which serves the static tree with SPA
# fallback, reverse-proxies /api/* and non-static paths to the backend child process, and answers
# GET /health/live — the path the deployer's container healthcheck polls.
#
# Build (either form works; the deployer also builds this image itself when it is missing):
#   docker build -f deploy/app-runtime.Dockerfile -t nexbuild-app-runtime:1 deploy/
#   docker compose -f deploy/docker-compose.yml build app-runtime
#
# Security: no root, read-only rootfs compatible (the deployer mounts tmpfs at /tmp), no shell tools
# beyond busybox, single-purpose entrypoint.

FROM node:24-alpine

WORKDIR /app

# /app/static + /app/server are the release payload mount points; /data is the app data volume
# (SQLite/JSON). Ownership matches the `node` user the containers run as.
RUN mkdir -p /app/static /app/server /data \
	&& chown -R node:node /app /data

# --chmod: repository files may be mode 600, and the app containers run as the unprivileged `node`
# user on a read-only rootfs — without this the runtime cannot even read its own entrypoint.
COPY --chmod=644 app-runtime/serve.mjs /app/serve.mjs

ENV NODE_ENV=production \
	PORT=3000 \
	HOME=/tmp

USER node

# Container port the platform proxies to (APP_RUNTIME_PORT). Never published on the host.
EXPOSE 3000

# Same probe the deployer configures on the container; useful when the image is run by hand.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then((r)=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "/app/serve.mjs"]
