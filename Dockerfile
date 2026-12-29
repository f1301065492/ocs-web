# syntax=docker/dockerfile:1

# ---------- noVNC 静态资源（仅取 /usr/share/novnc，不把 python 依赖带进运行时） ----------
FROM debian:bookworm-slim AS novnc
RUN apt-get -o Acquire::Retries=5 update \
	&& apt-get install -y --no-install-recommends novnc \
	&& rm -rf /var/lib/apt/lists/*

# ---------- build ----------
FROM node:22-bookworm-slim AS builder
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# 构建阶段依赖走 npmmirror：npmjs.org 在部分网络下只有几 KB/s，会让 pnpm install 卡住
ENV COREPACK_NPM_REGISTRY=https://registry.npmmirror.com \
	NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/common/package.json packages/common/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN pnpm install --frozen-lockfile

COPY packages ./packages
RUN pnpm --filter @ocs-desktop/common build \
	&& pnpm --filter @ocs-desktop/server build \
	&& pnpm --filter @ocs-desktop/web build

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
	LANG=C.UTF-8 \
	LC_ALL=C.UTF-8 \
	TZ=Asia/Shanghai \
	NODE_ENV=production \
	OCS_DATA_DIR=/data \
	OCS_WEB_PORT=8080 \
	OCS_API_PORT=15320 \
	OCS_INNER_PORT=15319 \
	PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
	HOME=/data \
	XDG_CONFIG_HOME=/data/.config \
	XDG_CACHE_HOME=/data/.cache \
	COREPACK_NPM_REGISTRY=https://registry.npmmirror.com \
	NPM_CONFIG_REGISTRY=https://registry.npmmirror.com

# 国内构建加速：Debian apt 源切换到阿里云镜像
RUN set -eux; \
	for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
		[ -f "$f" ] || continue; \
		sed -i \
			-e 's|http://deb.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|g' \
			-e 's|http://deb.debian.org/debian|http://mirrors.aliyun.com/debian|g' \
			-e 's|https://deb.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|g' \
			-e 's|https://deb.debian.org/debian|http://mirrors.aliyun.com/debian|g' \
			-e 's|http://security.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|g' \
			-e 's|https://security.debian.org/debian-security|http://mirrors.aliyun.com/debian-security|g' \
			"$f"; \
	done

RUN apt-get -o Acquire::Retries=5 update && apt-get install -y --no-install-recommends \
	ca-certificates \
	curl \
	unzip \
	xz-utils \
	tini \
	procps \
	iproute2 \
	tzdata \
	openssh-client \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/common/package.json packages/common/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

COPY --from=builder /app/packages/common/lib packages/common/lib
COPY --from=builder /app/packages/server/dist packages/server/dist
COPY --from=builder /app/packages/web/dist packages/web/dist
COPY tools /app/tools
COPY docker/entrypoint.sh /usr/local/bin/ocs-entrypoint
COPY --from=novnc /usr/share/novnc /usr/share/novnc
# 带中文/粘贴工具栏的 VNC 包装页（noVNC 的 vnc.html 在 iframe 里，由 /vnc 鉴权后提供）
COPY docker/ocs-vnc.html /usr/share/novnc/ocs-vnc.html

RUN chmod 755 /usr/local/bin/ocs-entrypoint \
	&& chmod 644 /usr/share/novnc/ocs-vnc.html \
	&& useradd --create-home --uid 1001 --shell /bin/sh ocs \
	&& mkdir -p /data \
	&& chown -R ocs:ocs /data /app

USER ocs
VOLUME ["/data"]
EXPOSE 8080 15320

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
	CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ocs-entrypoint"]
