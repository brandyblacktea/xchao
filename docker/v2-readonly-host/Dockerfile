# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS builder
WORKDIR /build

# 仅安装精确锁定的打包器，避免把 postgres/drizzle/next 等数据库与前端依赖带入镜像
RUN npm install --no-save --no-audit --no-fund esbuild@0.28.2

COPY tsconfig.json ./
COPY src/engine-client/v2/host-server.ts \
     src/engine-client/v2/host-auth.ts \
     src/engine-client/v2/frozen-runner.ts \
     src/engine-client/v2/chunks.ts \
     src/engine-client/v2/codec.ts \
     src/engine-client/v2/protocol.ts \
     ./src/engine-client/v2/
COPY src/engine-client/child-env.ts ./src/engine-client/child-env.ts
COPY src/lib/redact.ts ./src/lib/redact.ts
COPY src/lib/versioning/manifest.ts src/lib/versioning/schema.ts ./src/lib/versioning/

RUN ./node_modules/.bin/esbuild src/engine-client/v2/host-server.ts \
  --bundle \
  --platform=node \
  --format=esm \
  --target=node22 \
  --tsconfig=tsconfig.json \
  --outfile=/build/dist/host-server.mjs

FROM python:3.12-slim-bookworm AS runtime
WORKDIR /app

# 从匹配 Debian Bookworm 的官方镜像复制 Node 22 二进制（零 npm/DB 依赖）
COPY --from=builder /usr/local/bin/node /usr/local/bin/node

# 固定与 engine_manifest.json 一致的 numpy==2.3.3（无缓存清理保持轻量）
RUN pip install --no-cache-dir numpy==2.3.3

# 创建非 root 运行用户与隔离临时目录
RUN groupadd --gid 10001 xchao \
  && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin xchao \
  && mkdir -p /tmp/xchao-host \
  && chown -R xchao:xchao /tmp/xchao-host

# 仅复制最小只读宿主入口、规则制品清单、13 份规则 Python 与冻结制品目录
COPY --from=builder /build/dist/host-server.mjs /app/dist/host-server.mjs
COPY engine_manifest.json /app/engine_manifest.json
COPY sim.py auto.py shangci.py xiangbing.py qi.py zonghui.py openedict.py opennorm.py play.py socsim.py evlog.py /app/
COPY api/org/authority_change.py api/org/dispatch.py /app/api/org/
COPY engine/artifacts /app/engine/artifacts

ENV NODE_ENV=production \
    PORT=8080 \
    V2_HOST_LISTEN_HOST=0.0.0.0 \
    TMPDIR=/tmp/xchao-host \
    HOME=/home/xchao \
    PYTHONNOUSERSITE=1 \
    PYTHONUTF8=1 \
    PYTHONIOENCODING=utf-8

USER xchao
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "/app/dist/host-server.mjs", "--healthcheck"]

CMD ["node", "/app/dist/host-server.mjs"]
