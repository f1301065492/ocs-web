# OCS Web 迁移清单

> 设备：iStoreOS `192.168.1.2`，Docker 数据根目录 `/mnt/data/docker`
> 仅覆盖 OCS Web。旧设备路径是 `/mnt/vio3-1`，换机后统一到 `/mnt/data`。

---

## 一、总览

### 端口

| 端口 | 用途 |
| --- | --- |
| 8080 | 管理界面 |
| 15320 | 远程 API（HTTPS 自签证书，默认关闭） |
| 15319 | 内部服务，**仅容器内 127.0.0.1**，不要映射 |

### 目录与数据

| 路径 | 内容 |
| --- | --- |
| `/mnt/data/ocs-web` | 源码 + Dockerfile + `docker-compose.yml` + `.env` |
| Docker 卷 `ocs-web_ocs-data` | 配置、管理员哈希、密钥、浏览器 profile、日志 |

### 镜像

| 镜像 | 用途 |
| --- | --- |
| `ocs-web:latest` | 主镜像，**本地构建**，公共仓库拉不到 |
| `node:22-bookworm-slim` | 仅重新构建时需要 |

---

## 二、新设备准备

1. 安装 Docker 20.10+ 与 Compose v2
2. 数据盘挂载点确认（下文统一用 `/mnt/data`，不同就全局替换）
3. Docker 数据根目录指到数据盘，避免撑爆 overlay

---

## 三、迁移步骤

### 1. 导入镜像

```bash
docker load -i ocs-web.tar.gz
docker load -i node-22-bookworm-slim.tar.gz   # 只有要重新构建时才需要
```

不要在新设备上 `docker pull` —— OCS 镜像是本地构建的，且国内直连 Docker Hub/ghcr 很慢。

### 2. 拷源码目录

```bash
rsync -a /mnt/old/ocs-web/ /mnt/data/ocs-web/
```

`.env` 一起带过来，`OCS_ADMIN_PASSWORD` 就沿用了。

### 3. 迁移数据卷

```bash
# 旧设备
docker run --rm -v ocs-web_ocs-data:/data -v /mnt/old:/backup \
  alpine tar czf /backup/ocs-data.tar.gz -C /data .

# 新设备
docker volume create ocs-web_ocs-data
docker run --rm -v ocs-web_ocs-data:/data -v /mnt/new:/backup \
  alpine tar xzf /backup/ocs-data.tar.gz -C /data
```

**卷必须整体迁移**：`secret.key` 丢了配置就解不开了，`auth.json` 丢了管理员密码要重设，`profiles/` 丢了所有网站登录态没了。

### 4. 启动

```bash
cd /mnt/data/ocs-web
docker compose up -d
```

### 5. 验证

```bash
curl -s http://127.0.0.1:8080/api/health      # 期望 200
docker compose logs -f                         # 看有没有 X display 报错
```

然后浏览器打开 `http://设备IP:8080`，用原管理员账号登录，确认浏览器树还在。

---

## 四、OCS Web 细节

**镜像构成**：Debian bookworm + Chrome for Testing 137 + Xvfb + x11vnc/noVNC + fluxbox。

**数据卷 `ocs-web_ocs-data` → `/data`**：

| 路径 | 内容 |
| --- | --- |
| `/data/config.json` | 加密配置（浏览器树、脚本、自动化账号） |
| `/data/auth.json` | 管理员密码哈希 |
| `/data/secret.key`、`session.key` | 配置主密钥、会话密钥 |
| `/data/profiles/<uid>/` | 每个浏览器的登录态 |
| `/data/downloads/`、`/data/logs/`、`/data/previews/` | 下载、日志、关闭后预览图 |

**`.env` 关键项**：

```env
OCS_ADMIN_USER=admin
OCS_ADMIN_PASSWORD=******          # 迁移时沿用，改后需重启
OCS_WEB_PORT=8080
OCS_API_PORT=15320
OCS_API_ENABLED=0
OCS_MAX_BROWSERS=4
OCS_BROWSER_PATH=/opt/chrome/chrome/chrome
OCS_WINDOW_SIZE=1440,900
OCS_HEADLESS=0
TZ=Asia/Shanghai
SHM_SIZE=1gb
SCREEN=1920x1080x24
```

**这台设备上做过、随源码一起走的改动**：

- `Dockerfile`：apt 走阿里云；构建期 npm 走 `registry.npmmirror.com`；emoji 字体 `fonts-noto-color-emoji`、`fonts-symbola`；noVNC 组件 `x11vnc novnc websockify fluxbox`
- `docker/entrypoint.sh`：清理 X 残留锁，启动 Xvfb/fluxbox/x11vnc/websockify，30 秒看护
- 前端：浏览器树保存修复、查看器点击修复、中文 locale、CSRF 双提交令牌、Arco 错误过滤
- VNC 入口：`/vnc/`（先鉴权再代理），查看器工具栏有「VNC 桌面」按钮

**注意**：

- `docker-compose.yml` 挂了 `host.docker.internal:host-gateway`，容器要访问宿主机服务时靠它
- 受控浏览器跑在同一容器内，**重建容器会关掉所有浏览器**，需要重新启动
- 直接导入镜像即可运行；只有改代码才需要 `docker compose build`

---

## 五、必须人工确认的凭据

| 凭据 | 位置 | 说明 |
| --- | --- | --- |
| 管理员密码 | `/mnt/data/ocs-web/.env` → `OCS_ADMIN_PASSWORD` | 随 `.env` 拷即可沿用 |
| 数据主密钥 | 卷内 `/data/secret.key` | **丢失 = 配置无法解密** |

> `secret.key`、`session.key`、`auth.json`、`config.json` 都在卷里，卷必须整体迁移。

---

## 六、已知坑

1. **拉不动镜像** —— 直接用导出的 tar.gz，不要 `docker pull`
2. **8080 被占** —— 群晖、路由器管理页常占，改 `.env` 的 `OCS_WEB_PORT`
3. **首次启动没有 X 显示** —— 日志出现 `Server is already active for display 99` 说明入口脚本没清理 `/tmp/.X99-lock`；容器重启会保留可写层，残留锁让 Xvfb 直接退出，有头浏览器就起不来
4. **重建卡在 pnpm install** —— 检查 `Dockerfile` 里的 `NPM_CONFIG_REGISTRY=https://registry.npmmirror.com` 是否还在；npmjs.org 在这条线路只有 2–3 KiB/s
5. **资源下载慢** —— docker.io 走国内镜像链；ghcr.io 换 `ghcr.nju.edu.cn`；GitHub 大文件用 aria2 多线程
6. **重建后浏览器消失** —— 正常，受控浏览器是容器内子进程，需要在界面里重新启动

---

## 七、LuCI 管理页面（可选）

在 iStoreOS「服务」菜单里加一个原生管理页，源码在 `deploy/istoreos-luci/`：

```bash
sh install.sh                                   # 直接安装
sh build-run.sh                                 # 或打成自解压包
```

| 页面 | 容器 | 端口 | 升级方式 |
| --- | --- | --- | --- |
| OCS Web | ocs-web | 8080 | 源码重新构建（`docker compose build`） |

页面按钮：升级应用 / 重建容器（不拉镜像）/ 导入 tar 后重建 / 启动 / 停止 / 重启 / 删除 / 打开。

> iStoreOS 25.12 用 apk-tools 3（ADB/v3 格式），设备上没有 `mkpkg`/`abuild`，手工拼的 Alpine v2 包会被判 `ADB header error`，所以产出的是自解压 `.run` 而不是 `.apk`。要真 `.apk` 只能用 OpenWrt SDK。
