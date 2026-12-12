# syntax=docker/dockerfile:1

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
ARG TARGETARCH
ARG CHROME_URL=""
ARG INSTALL_OCR=0

ENV DEBIAN_FRONTEND=noninteractive \
	LANG=C.UTF-8 \
	LC_ALL=C.UTF-8 \
	TZ=Asia/Shanghai \
	NODE_ENV=production \
	OCS_DATA_DIR=/data \
	OCS_WEB_PORT=8080 \
	OCS_API_PORT=15320 \
	OCS_INNER_PORT=15319 \
	OCS_BROWSER_PATH=/opt/chrome/chrome/chrome \
	OCS_OCR_PATH=/usr/local/bin/ocr \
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
	xvfb \
	x11-utils \
	x11vnc \
	novnc \
	websockify \
	fluxbox \
	fonts-noto-cjk \
	fonts-liberation \
	fonts-noto-color-emoji \
	fonts-symbola \
	libnss3 \
	libnspr4 \
	libxss1 \
	libxtst6 \
	libgtk-3-0 \
	libnotify4 \
	libatspi2.0-0 \
	libuuid1 \
	libsecret-1-0 \
	libgbm1 \
	libxkbcommon0 \
	libxkbcommon-x11-0 \
	libasound2 \
	libcups2 \
	libdrm2 \
	libdbus-1-3 \
	libx11-xcb1 \
	libxcb-dri3-0 \
	libxcomposite1 \
	libxdamage1 \
	libxfixes3 \
	libxrandr2 \
	libxshmfence1 \
	libegl1 \
	libgl1 \
	libglx0 \
	libpango-1.0-0 \
	libcairo2 \
	libatk1.0-0 \
	libatk-bridge2.0-0 \
	libgdk-pixbuf-2.0-0 \
	&& rm -rf /var/lib/apt/lists/*

# arm64 没有官方 Chrome for Testing Linux 构建，使用 Debian Chromium
RUN if [ "$TARGETARCH" = "arm64" ] || [ "$TARGETARCH" = "aarch64" ]; then \
		apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*; \
	fi

# x64 使用 Chrome for Testing 137（最后支持命令行加载扩展的稳定版本，含 H.264/AAC）
RUN if [ "$TARGETARCH" = "amd64" ] || [ "$TARGETARCH" = "x86_64" ] || [ -z "$TARGETARCH" ]; then \
		set -eux; \
		URL="${CHROME_URL:-https://registry.npmmirror.com/-/binary/chrome-for-testing/137.0.7151.55/linux64/chrome-linux64.zip}"; \
		curl -fL --retry 3 --retry-delay 2 "$URL" -o /tmp/chrome.zip \
			|| curl -fL --retry 3 --retry-delay 2 \
				"https://storage.googleapis.com/chrome-for-testing-public/137.0.7151.55/linux64/chrome-linux64.zip" \
				-o /tmp/chrome.zip; \
		echo "ffedd41a261f26e2e60e5d1692e0955c292caffafd15865344d21b845554a3d4  /tmp/chrome.zip" | sha256sum -c -; \
		mkdir -p /opt/chrome; \
		unzip -q /tmp/chrome.zip -d /opt/chrome; \
		mv /opt/chrome/chrome-linux64 /opt/chrome/chrome; \
		chmod +x /opt/chrome/chrome/chrome; \
		rm -f /tmp/chrome.zip; \
	fi

# 可选：内置 ddddocr（离线 OCR）
RUN if [ "$INSTALL_OCR" = "1" ]; then \
		apt-get update && \
		apt-get install -y --no-install-recommends python3 python3-pip && \
		pip3 install --break-system-packages --no-cache-dir "ddddocr==1.5.6" && \
		printf '#!/bin/sh\nexec python3 /opt/ocs/ocr_cli.py "$@"\n' > /usr/local/bin/ocr && \
		chmod +x /usr/local/bin/ocr && \
		rm -rf /var/lib/apt/lists/*; \
	fi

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
COPY packages/ocr-cli/ocr_cli.py /opt/ocs/ocr_cli.py
COPY tools /app/tools
COPY docker/entrypoint.sh /usr/local/bin/ocs-entrypoint

RUN chmod +x /usr/local/bin/ocs-entrypoint \
	&& useradd --create-home --uid 1001 --shell /bin/sh ocs \
	&& mkdir -p /data \
	&& chown -R ocs:ocs /data /app /opt/ocs

USER ocs
VOLUME ["/data"]
EXPOSE 8080 15320

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
	CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ocs-entrypoint"]
