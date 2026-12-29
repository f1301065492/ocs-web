# OCS Web（Docker 可部署的浏览器版）

把原来的 OCS Desktop（Electron 桌面软件）重构为**独立的 Web 应用**：服务端通过 Playwright 调用独立的 Chrome 服务容器（系统浏览器模式，不把 Chrome 内置进 OCS 镜像），管理员通过浏览器访问界面，完成浏览器多开、脚本管理、自动化登录、实时画面与鼠标键盘控制等全部操作。

- 不依赖原 deb / 原 Docker 镜像 / Electron 运行时；
- `docker compose up -d --build` 即可部署；
- 保留原 `/api/v1/*` 远程 API 契约（HTTPS + API Key + SSE）。

## 功能

- 浏览器树：文件夹、标签、备注、拖拽、批量启动/关闭/删除、导入导出；
- 浏览器多开：每个浏览器独立 profile，Cookie/登录态隔离；
- 浏览器语言：简中/繁中/英文/跟随系统，控制网站语言与 Chromium 界面语言（新启动的浏览器生效）；
- **网页内实时控制**：实时画面 + 鼠标/键盘/滚轮/输入法，地址栏、前进后退、刷新、标签页；
- 用户脚本：GreasyFork / ScriptCat 搜索、版本切换、启动时自动安装；
- 自动化脚本：超星、智慧树、智慧职教、职教云、中国大学 MOOC、通用新建页面；
- 应用中心：脚本管理器（油猴/脚本猫）、OCR 等资源下载/解压/删除；
- 导航页：受控浏览器启动页（搜索、快捷平台、自定义网站）；
- 日志、资源监控、通知、主题、缓存清理、数据导入导出；
- 远程 API：与原桌面版一致的 `/api/v1/*`（浏览器 CRUD、启动/关闭任务、截图、页面、日志、SSE）。

## 架构

```
管理员浏览器 ──HTTP/WS :8080──┐
                              ▼
                    ┌─────────────────────────────────────┐
                    │ Node 22 服务端                       │
                    │  公共 Web  :8080  SPA + WS RPC + 登录 │
                    │  远程 API  :15320 /api/v1 + SSE      │
                    │  内部服务  :15319（容器网络）          │
                    │     书签页 / 图标 / 本地脚本           │
                    │  ProcessManager                      │
                    │    └─ worker 子进程（每浏览器一个）    │
                    └──────────────┬──────────────────────┘
                                   │ CDP / HTTP（容器网络，不映射宿主机）
              ┌────────────────────┼─────────────────────┐
              ▼                    ▼                     ▼
       ┌─────────────┐     ┌───────────────┐     ┌──────────────────┐
       │ ocs-ocr     │     │ ocs-chrome    │     │ /data 持久卷      │
       │ ddddocr     │     │ Chrome+Chrome │     │ profile/下载/扩展 │
       │ :8000       │     │ TigerVNC :9000│     │ 三容器共享         │
       └─────────────┘     └───────────────┘     └──────────────────┘
```

- 受控浏览器由独立的 `ocs-chrome` 容器提供（Chrome/Chromium + TigerVNC(Xvnc) + CDP broker），OCS 主容器只保留 Node 服务；画面通过 WebSocket 二进制帧推送到管理员页面，输入通过 CDP 转发。
- `ocs-web` 与 `ocs-chrome` 共享 `/data` 卷且挂载路径一致，因此浏览器 profile、扩展、下载目录在两侧路径相同；重建 OCS 镜像不会动 Chrome/OCR 容器，升级 Chrome 也只需重建 `ocs-chrome`。
- 管理端不依赖任何打开的标签页：关闭浏览器页面后，受控浏览器和自动化继续运行；远程 API 也照常可用。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| Docker | 20.10+，推荐 Compose v2 |
| 架构 | `amd64`（x64，推荐）或 `arm64` |
| 内存 | 最低 2GB（1 个浏览器），建议 4GB+ |
| 磁盘 | OCS 镜像不含 Chrome；`ocs-chrome` 独立镜像约 1.7GB，另有浏览器 profile 与下载 |
| 网络 | 首次启动需要访问 `cdn.ocsjs.com` 下载脚本管理器/官方脚本 |

> `ocs-chrome` 在 `arm64` 上使用 Debian Chromium，可能缺少 H.264/AAC 专有编解码器，部分网课视频无法播放；x64 使用 Chrome for Testing 137，含完整编解码器。

## 快速开始

```bash
cp .env.example .env
# 编辑 .env，至少修改 OCS_ADMIN_PASSWORD
docker compose up -d --build
docker compose logs -f
```

打开 `http://<服务器IP>:8080`，使用 `.env` 中的管理员账号登录。

首次启动会：

1. 启动 OCS Web / 内部服务 / 远程 API（如开启）；
2. 同时启动 `ocs-chrome`（内含 TigerVNC VNC + CDP broker）与 `ocs-ocr`；
3. 登录后创建浏览器时自动检测环境：缺失脚本管理器或官方脚本会从 OCS CDN 下载补全。

## 常用操作

### 创建并启动浏览器

1. 浏览器列表 → 新建浏览器（可先建文件夹）；
2. 点击卡片上的「启动」；
3. 卡片出现实时画面后，悬停画面 →「点击控制」，或点击操作栏的显示器图标进入交互查看器；
4. 在查看器内可直接点击、输入、滚动、切换标签、输入网址。

### 实时控制说明

- 点击画面获取键盘焦点；中文输入法可直接输入；
- 支持左/右/中键、双击、滚轮、前进后退、刷新、新建/关闭标签；
- `Ctrl+W`、`Ctrl+T` 等浏览器级快捷键无法透传，请使用查看器工具栏按钮；
- 网页内的 `alert/confirm/prompt` 会以浏览器原生弹窗形式出现在管理端，确认后回传；
- 网页的 `<input type=file>` 会弹出管理端上传框，上传后自动填入。

### VNC 桌面（可选）

查看器工具栏的「VNC 桌面」按钮会打开 `ocs-chrome` 容器内置的 noVNC 页面（`TigerVNC Xvnc + websockify`），直接操作整个虚拟桌面，适合视频播放、多窗口拖拽等场景。

- 访问路径 `/vnc/`，OCS 服务端**先校验登录会话再代理**到 `ocs-chrome` 的 websockify；
- noVNC 默认以 `resize=remote` 打开：浏览器窗口变化时通过 `ExtendedDesktopSize` 在线调整远程桌面分辨率（不重连、窗口不丢），桌面应用随窗口大小自适应；不支持该扩展的服务端只能退回 `resize=scale` 本地缩放；
- 受控 Chrome 窗口由 fluxbox apps 规则自动最大化：打开即铺满工作区，虚拟桌面分辨率变化时窗口随之重新贴合（`OCS_DISABLE_WM=1` 时不生效）；
- `5900`（Xvnc/Xtigervnc，RFB）在 `ocs-chrome` 容器内 `127.0.0.1` 监听；`6080`（websockify）在 `ocs-chrome` 容器网络内监听供 OCS 代理。两者都**不要**在 compose 里映射到宿主机；
- 所有受控浏览器共享同一个虚拟桌面，多开时靠窗口切换，没有逐浏览器预览；逐浏览器预览仍用卡片上的实时画面；
- 多窗口切换：镜像内置 **fluxbox** 窗口管理器，窗口有标题栏、可拖动缩放，可用 `Alt+Tab` 或底部任务栏切换；Chrome 窗口均为最大化状态，多开时会完全重叠（不再是 40px 级联错开）；需要并排时可手动还原窗口；
- 剪贴板与中文输入：`ocs-chrome` 常驻 `tigervncconfig -nowin` 桥接 X11 与 VNC 剪贴板；
- 「VNC 桌面」打开的是带顶部文本栏的包装页：先在远程页面点中输入框，再在顶部输入或粘贴中文/文本，按 Enter 会写入远程剪贴板并自动 Ctrl+V（Shift+Enter 换行）；
- 远程 Ctrl+C 复制的内容可在 noVNC 左侧 Clipboard 面板查看，或点顶部「复制远程剪贴板」按钮取回本地（非 HTTPS 下走 execCommand 回退，需点击触发）；逐字输入仍建议用查看器的输入层；
- 关闭：`OCS_DISABLE_VNC=1`（关闭 noVNC 与 `/vnc` 代理）、`OCS_DISABLE_WM=1`（不启动窗口管理器）；
- 日志写入共享卷：`/data/logs/xvnc.log`、`/data/logs/websockify.log`、`/data/logs/vncconfig.log`；`OCS_DISABLE_VNC=1` 时会回退到 Xvfb（无 VNC），日志在 `/data/logs/xvfb.log`。

### 用户脚本与自动化

- 「脚本列表」可搜索 GreasyFork / ScriptCat，添加后开启「自动安装」；
- 启动浏览器时自动把脚本安装进脚本管理器；
- 浏览器详情面板可为该浏览器添加自动化程序（如超星自动登录），填写账号密码后启动即执行。

### 应用中心

「软件设置 → 应用中心」可安装脚本管理器、OCR 等资源。资源下载到 `/data/downloads`，可在网页文件管理器中查看。

## 环境变量

所有变量见 `.env.example`，常用的：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OCS_ADMIN_USER` | `admin` | 管理员用户名 |
| `OCS_ADMIN_PASSWORD` | 空 | 管理员密码（至少 6 位）；留空则首次访问 `/setup` 初始化 |
| `OCS_WEB_PORT` | `8080` | Web 管理端口 |
| `OCS_API_PORT` | `15320` | 远程 API 端口（HTTPS） |
| `OCS_API_ENABLED` | `0` | 是否默认开启远程 API |
| `OCS_MAX_BROWSERS` | `4` | 最大同时运行浏览器数 |
| `OCS_MAX_LAUNCH_CONCURRENT` | `2` | 最大并发启动数 |
| `OCS_CHROME_API_URL` | `http://ocs-chrome:9000` | 独立 Chrome 服务地址（`ocs-chrome` 容器）；不配则回退本地 `launchPersistentContext`（桌面版/旧部署） |
| `OCS_BROWSER_SERVER_HOST` | `ocs-web` | 受控浏览器访问 OCS 内部服务（导航页/本地脚本）用的主机名；测试容器需改自己的容器名 |
| `OCS_INNER_HOST` | `0.0.0.0` | 内部服务监听地址；远程 Chrome 需要容器网络可达（15319 不映射宿主机） |
| `OCS_WINDOW_SIZE` | `1440,900` | 受控浏览器窗口尺寸 |
| `OCS_HEADLESS` | `0` | 1 = 无头模式（仅调试，扩展/视频可能异常） |
| `OCS_ALLOW_UNSUPPORTED_BROWSER` | `0` | 允许 Chrome >137（仅调试） |
| `OCS_SKIP_ENV_SETUP` | `0` | 跳过脚本管理器自动安装（仅调试） |
| `OCS_SKIP_EXTENSION_CHECK` | `0` | 跳过扩展检测（仅调试） |
| `OCS_MASTER_KEY` | 空 | 数据加密主密钥（32 字节 hex/base64），留空自动生成 `/data/secret.key` |
| `OCS_SESSION_SECRET` | 空 | 会话签名密钥，留空自动生成 `/data/session.key` |
| `OCS_COOKIE_SECURE` | `0` | 反向代理 HTTPS 时设为 1 |
| `OCS_TRUST_PROXY` | `0` | 受信任反代后设为 1 |
| `OCS_PUBLIC_ORIGIN` | 空 | 额外允许的浏览器 Origin（逗号分隔），反代域名与容器 Host 不一致时使用 |
| `TZ` | `Asia/Shanghai` | 时区 |
| `SHM_SIZE` | `1gb` | Docker 共享内存；多浏览器建议 1–2GB |
| `SCREEN` | `1920x1080x24` | 虚拟桌面初始分辨率（宽x高x色深）；VNC 连接后按浏览器窗口自适应 |
| `OCS_OCR_API_URL` | `http://ocs-ocr:8000` | 独立 OCR 服务地址（`ocs-ocr` 容器）；不配则回退镜像内 CLI（旧部署/桌面版） |
| `OCR_IMAGE_TAG` | `latest` | 独立 OCR 服务镜像 tag |
| `CHROME_IMAGE_TAG` | `latest` | 独立 Chrome 服务镜像 tag |

> Chrome 与 OCR 均已拆成独立容器：`ocs-chrome`（`packages/chrome-service`，Chrome/Chromium + TigerVNC(Xvnc) + CDP broker）与
> `ocs-ocr`（`packages/ocr-service`，ddddocr）。OCS 镜像不再内置 Chrome 或 ddddocr；
> 重建 OCS 镜像只需构建 `ocs-web`，Chrome/OCR 容器不受影响；`docker compose up -d` 会同时拉起三个服务。

## 远程 API

与原桌面版一致：HTTPS、自签证书、`X-API-Key`（也支持 `Authorization: Bearer` 和 SSE 的 `?apiKey=`）。

1. 登录后在「软件设置 → 远程 API」开启并生成密钥（明文只显示一次）；
2. 端口默认 `15320`，证书为自签，`curl` 用 `-k`；
3. 健康检查免鉴权：

```bash
curl -k https://<服务器IP>:15320/api/v1/health
curl -k -H "X-API-Key: <密钥>" https://<服务器IP>:15320/api/v1/browsers
```

主要接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/health` | 健康检查（免鉴权） |
| GET | `/api/v1/automation-scripts` | 自动化程序清单 |
| POST/GET | `/api/v1/browsers` | 创建（支持 `clientToken` 幂等）/ 列表 |
| GET/PUT | `/api/v1/browsers/:uid` | 详情 / 修改名称、备注、标签 |
| POST | `/api/v1/browsers/:uid/launch` | 启动（202 + taskId） |
| POST | `/api/v1/browsers/:uid/close` | 关闭（202 + taskId） |
| POST | `/api/v1/browsers/:uid/scripts` | 追加自动化程序（运行中自动重启） |
| DELETE | `/api/v1/browsers/:uid/scripts/:name` | 移除自动化程序 |
| GET | `/api/v1/browsers/:uid/pages` | 标签页列表 |
| GET | `/api/v1/browsers/:uid/screenshot` | 截图（返回图片二进制） |
| GET | `/api/v1/browsers/:uid/logs` | 日志（脱敏） |
| GET | `/api/v1/tasks/:id?wait=N` | 任务状态 / 有界长轮询 |
| GET | `/api/v1/events` | SSE（status / task） |

## SSH 反向隧道

设备没有公网 IP 时，可以让它主动连到一台有公网 IP 的 VPS，把远程 API 端口映射到 VPS 的**回环地址**上。映射后只有 VPS 本机能访问，公网碰不到，也不需要改 VPS 的 `sshd` 配置或开 `GatewayPorts`。

在「软件设置 → SSH 反向隧道」里操作：

1. 先在上方把**远程 API 开启**（隧道转发的是它的端口，没开就没有服务可转发）；
2. 填写 VPS 地址、SSH 端口（**未必是 22**）、登录用户名；
3. 点「生成密钥」，把显示的公钥整行追加到 VPS 上的 `~/.ssh/authorized_keys`；
4. 点「获取主机指纹」，与 VPS 上 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的结果核对一致后确认；
5. 状态变成「运行中」即建立成功。

VPS 侧只需要 `AllowTcpForwarding yes`（OpenSSH 默认就是）。如果 `sshd_config` 里有 `Match` 块或 `ForceCommand` 禁止转发，需要放开。

在 VPS 上验证：

```bash
ss -lntp | grep 15320
curl -k https://127.0.0.1:15320/api/v1/health
```

说明几点：

- 「运行中」只代表 `ssh` 进程还活着，远端目标是否可达它不检测；
- 断线会自动重连（最多 5 次，间隔递增）；认证失败、主机指纹变化这类错误不重试；
- 改了地址或端口会清掉已确认的指纹，需要重新核对——这是防止被中间人顶替；
- 隧道用的密钥是单独生成的，不碰你已有的 `~/.ssh`。

## DSH（DeepSeek Harness）集成

三块能力，都在「软件设置 → DSH 接入」里：

| 能力 | 作用 |
| --- | --- |
| MCP 桥接 | 往 DSH 的 `cordis.patch.yml` 写入受管块，让 DSH 能通过 MCP 调用 OCS（列浏览器、启停、截图、看日志等 12 个工具） |
| IM 命令 | 给飞书机器人打补丁，支持 `/ocs <命令>` 在本地执行、不经过模型 |
| 主动通知 | 推启动、关闭、课程全部播放完毕、验证码，以及需要人工干预的事件（人工提示/人脸识别/滑块/扫码/刷新重试/视频加载失败/脚本暂停等）；经 DSH 的 IM 接口直接发到聊天，零 token |

### 前置：把 DSH 数据目录挂进容器

桥接要改的是 DSH 的 `~/.dsh`，而 DSH 通常跑在另一个容器里。`docker-compose.yml` 已经预留了挂载：

```yaml
- ${OCS_DSH_HOME_HOST:-/mnt/data/Configs/DeepSeekHarness/data/dsh}:/dsh
```

宿主机路径不同就改 `.env` 的 `OCS_DSH_HOME_HOST`。挂进来之后还要把属主改成容器用户，否则写不进去：

```bash
chown -R 1001:1001 /mnt/data/Configs/DeepSeekHarness/data/dsh
```

DSH 以 root 运行，改属主不影响它。**DSH 新建的 profile 目录会是 root 属主，届时需要重新 chown 一次。**

另外两个参数：`OCS_DSH_GATEWAY`（容器访问 DSH 网关的地址，默认 `http://host.docker.internal:8085`）、`OCS_DSH_HOME_IN_DSH`（DSH 容器内的 `~/.dsh` 路径，默认 `/root/.dsh`，写进 MCP 配置的脚本路径要用它）。

### 使用

1. 「DSH 目录」默认 `/dsh`，点检测，能看到 profile 列表
2. 在「OCS 地址」填 **DSH 能访问到的** 本机地址，如 `https://192.168.1.2:15320`（不是 `127.0.0.1`，那在 DSH 容器里指的是它自己）
3. 先从远程 API 生成密钥并填入，点「写入配置」——会备份原文件再写入受管块，重复执行只替换不叠加
4. IM 补丁：装了 `@xmanrui/dsh-im` 才能用；当前未装时会提示文件不存在
5. 通知：填 Bot ID / 目标 ID 后启动，失败信息会显示在卡片里

### 限制

- 桥接进程跑在 DSH 容器里，OCS 看不到，所以「桥接运行状态」恒显示未运行，属预期
- MCP 脚本会被复制到 `<DSH目录>/ocs-bridge/`，DSH 那边不需要额外挂载
- IM 补丁依赖插件私有字段与固定锚点，插件升级会失效（有锚点数量校验兜底）
- 通知投递走 DSH 网关，若网关开了鉴权可能需要额外配置

## 数据、备份与升级

所有持久化数据都在 `/data` 卷：

```
/data/config.json            配置（render 字段 AES-256-GCM 加密）
/data/auth.json              管理员密码哈希
/data/secret.key             数据主密钥
/data/session.key            会话签名密钥
/data/profiles/<uid>/        浏览器 profile（Cookie、登录态）
/data/downloads/             下载文件、扩展（extensions/）、OCR
/data/userscripts/           本地/预下载用户脚本
/data/previews/<uid>.jpg     关闭后的最后一帧
/data/logs/YYYY-MM-DD/       日志
/data/remote-api/            远程 API 自签证书
/data/ssh-tunnel/            SSH 隧道专用密钥与 known_hosts
```

备份：

```bash
docker run --rm -v ocs-data:/data -v "$PWD":/backup busybox \
  tar czf /backup/ocs-data-$(date +%Y%m%d).tgz -C /data .
```

升级：

```bash
docker compose pull        # 如使用远程镜像
# 或修改代码后：
docker compose build --no-cache
docker compose up -d
```

`/data` 卷不会删除；配置、登录态、浏览器 profile 都会保留。

## 从桌面版迁移

桌面版的 `config.json` 使用机器绑定的密钥加密，不能直接拷贝。请在原软件里使用「工具 → 导出数据」生成 `.ocsdata`（建议设置导出密码），然后在新 Web 界面「工具 → 导入数据」导入。导入后浏览器缓存路径会自动映射到 `/data/profiles/<uid>`。

## 排错

| 现象 | 处理 |
| --- | --- |
| 8080 打不开 | `docker compose ps`、`docker compose logs ocs-web ocs-chrome ocs-ocr` |
| 登录后白屏 | 浏览器控制台看错误；确认 `/api/bootstrap` 200 |
| 启动浏览器失败：浏览器路径为空/不存在 | 远程模式检查 `OCS_CHROME_API_URL` 与 `docker compose ps ocs-chrome`；本地模式在设置页选择可用浏览器 |
| 启动失败：脚本管理器未检测到 | 打开「应用中心」安装脚本管理器；确认容器能访问 `cdn.ocsjs.com` |
| 页面中文乱码/方块 | `ocs-chrome` 镜像已装 `fonts-noto-cjk`；自定义镜像需补 |
| 脚本面板图标显示成方框 | 那些图标是 emoji，`ocs-chrome` 镜像已装 `fonts-noto-color-emoji`、`fonts-symbola`；自定义镜像需补 |
| 浏览器崩溃/白屏 | 增大 `SHM_SIZE`（`1gb`/`2gb`），减少同时运行数量 |
| 远程 API 连不上 | 设置页确认已开启；`docker compose port ocs-web 15320`；`curl -k` |
| 登录/上传提示「跨站请求被拒绝」 | 部分浏览器/隐私扩展把 `Origin` 发成 `null`；服务端已用双提交令牌兼容。仍复现时看日志 `CSRF 请求被拒绝` 里的 origin/host，必要时设置 `OCS_PUBLIC_ORIGIN` |
| 视频无法播放（arm64） | `ocs-chrome` 的 Debian Chromium 缺 H.264；改用 x64 或给 `ocs-chrome` 换带编解码器的 Chromium |
| 容器反复重启 | `docker inspect ocs-web --format '{{.State.ExitCode}}'`；退出码 137 通常是 OOM |

进容器排查：

```bash
docker exec -it ocs-web sh
ps aux | grep -E 'node'

# Chrome/TigerVNC/Xvfb 在独立容器里
docker exec -it ocs-chrome sh
ps aux | grep -E 'chrome|Xtigervnc|Xvnc|Xvfb|websockify'
echo $DISPLAY
```

## 反向代理示例（Nginx）

```nginx
server {
    listen 443 ssl;
    server_name ocs.example.com;
    ssl_certificate     /etc/nginx/ssl/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/privkey.pem;

    client_max_body_size 512m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_buffering off;
    }
}
```

使用反代时在 `.env` 设置 `OCS_COOKIE_SECURE=1`、`OCS_TRUST_PROXY=1`；WebSocket 必须转发 `Upgrade/Connection`，否则实时画面无法连接。

## 安全

- 默认仅建议在内网使用；公网暴露请在前面加 HTTPS 反向代理（Nginx/Caddy）并设置强密码，同时把 `OCS_COOKIE_SECURE=1`。
- 管理员界面与远程 API 是两套鉴权：管理员用会话 Cookie，远程 API 用独立 API Key。
- `/data` 中的 `secret.key`、`auth.json`、浏览器 profile 含敏感信息，请保护宿主机磁盘。
- 容器以非 root `ocs` 用户运行；`ocs-chrome` 中的 Chromium 使用 `--no-sandbox`（无用户命名空间的必要折中），请把 `ocs-web` / `ocs-chrome` 当作可信内网服务。

## 本地开发

```bash
pnpm install
pnpm --filter @ocs-desktop/common build
pnpm --filter @ocs-desktop/server dev     # 8080 / 15319 / 15320
pnpm --filter @ocs-desktop/web dev        # 5173，API/WS 代理到 8080
```

构建：

```bash
pnpm build
```

调试用环境变量：`OCS_HEADLESS=1`、`OCS_SKIP_ENV_SETUP=1`、`OCS_SKIP_EXTENSION_CHECK=1`、`OCS_ALLOW_UNSUPPORTED_BROWSER=1`。

## 已知限制

- 不做 Electron 托盘、开机自启、窗口置顶、桌面自动更新；
- 远程 API 的证书为自签，跨网络建议 SSH 隧道或反向代理；
- `GET /api/v1/browsers` 为兼容原契约仍返回自动化配置值，部署时请限制 API 访问范围；
- 单管理员、单浏览器树（与原桌面版一致）；多标签同时编辑树时以最后一次保存为准。
