# teleagent-dashboard

TeleAgent 云电脑的**多账号保活 + 一键打开云电脑 + 每日积分 + 电源管理 + 机器状态**控制台，为异地部署（Docker/NAS/VPS 或任意可访问平台的机器）设计。

## 功能

- 👥 **账号池**：一个面板管多个账号。每个账号独立目录，JWT、密码密文、积分状态、掉线时间线、日志互不影响；登录串行排队（间隔 3 秒），启动错峰
- 🔌 **实例保活（换票 + 官方心跳）**：每 5 分钟 `instance/connect` 换票，并同时发官方 `instance/refresh` / `heartbeat` 活跃信号（面板可见心跳轮数）；发现实例关机/排队时自动 `instance/start` **远程拉起**，排队中可一键 `instance/cancel` 取消
- 🚀 **一键打开云电脑**：页面按钮直达官方网页端（临时票据 URL，点击即用）
- 🎁 **每日积分**：自动/手动领取积分福利社 100 积分（平台 API，任意部署环境可用），状态实时展示
- ⚡ **电源管理**（均走平台接口，任意部署位置可用）：**重启云电脑**（`instance/restart`，与官方「恢复与重置」同一动作）、**重置云电脑服务**（`instance/rebuild`，页面二次确认+输入 RESET 后直调）、**平台服务状态**（`service/status`，10 分钟轮询）、**定时重启计划**（自动调 `instance/restart`）
- 🔑 **账号密码登录**：任意部署环境打开页面即可登录获取凭据（滑块验证码自动识别），登录态快过期时自动重登
- 🖥️ **机器状态**：CPU/内存/运行时长/凭据有效期
- 📢 **企微通知**：掉线/自动拉起/积分到账推送（webhook，带冷却去重）
- 📉 **掉线时间线**：记下每次关机/排队和自动拉起，给出今日次数、平均间隔、平均恢复耗时和 7 天柱状图，用来实测平台的回收周期
- 📜 活动日志 + 领取时间/保活间隔设置

## 运行（任意平台）

```powershell
cd teleagent-dashboard
node server.js       # 零依赖，直接用 Node >= 18.15
```

打开 http://127.0.0.1:8590 → 在「👥 账号池」里添加账号（手机号 + 密码），然后点「登录获取凭据」。
加多个账号就是重复一次，列表里点哪个，下面几张卡片就显示哪个账号。

每个账号的 JWT 落在 `data/accounts/<id>/jwt.txt`，重启后自动恢复；登录态快过期时自动重登。旧版单账号数据会在首次启动时自动迁移成一个账号。

测试：`npm test`，不需要账号也不会连平台（单元 + 起一个真实服务跑端到端）。

> 每日积分自动领取走平台 API（带 JWT 调 `checkTask`），任意部署环境可用；领取失败会通过企微通知提醒。

## Docker 部署（其他机器）

容器内无 Windows 客户端，**直接用页面登录即可**，无需任何 token 文件：

```powershell
# 1) 克隆仓库
git clone https://github.com/xiaozhang-call/xingchenbaohuo-pdc.git   # Gitee: gitee.com/han_ya_z/xingchenbaohuo-pdc
cd xingchenbaohuo-pdc
# 2) 启动
cp .env.example .env   # 首次部署必改：填 TA_PANEL_USER / TA_PANEL_PASSWORD（面板登录保护，公网/隧道暴露前必须）
docker compose up -d --build
# 3) 浏览器打开 http://127.0.0.1:8590 → 「🔑 账号登录」卡片 → 输入手机号+密码登录
```

> 端口默认只绑回环（`127.0.0.1:8590:8590`），局域网里打不开是正常的，别当成坏了。
> 要从别的机器访问：先把 `.env` 里的面板密码设好，再把 compose 里的端口改成 `"8590:8590"`，
> 并删掉 `TA_ALLOW_INSECURE`（有这个变量只是为了让容器内 0.0.0.0 监听能起来）。

> 面板登录密码不写在 `docker-compose.yml` 里（避免 `git pull` 冲突），统一由同目录 `.env`
> 或部署平台（Portainer / NAS 面板等）的 Environment variables 注入；`.env` 已被 .gitignore 排除。
> 修改 `.env` 后重新 `docker compose up -d` 即生效（配置变了会自动重建容器）。

> 基础镜像默认走 `docker.m.daocloud.io/library/node:20-alpine`（DaoCloud 公共加速，国内直拉）。
> 若构建机可以直连 Docker Hub 或想换镜像源，加 build 参数即可：
> `docker compose build --build-arg NODE_IMAGE=node:20-alpine`（或替换为任何可达的 node:20-alpine 镜像地址）。
> npm 源也固定为 npmmirror，无需外网访问 Docker Hub / npm registry。

登录后 JWT 写入容器内 `data/jwt.txt`（挂载卷持久化），工具自动接管并按 `reloginDays` 自动重登续期，无需人工维护。

> 每日积分领取走平台 API（带 JWT 调 `checkTask`），Docker 下同样可用（无客户端依赖），“立即领取”随时可点。

## 安全说明

- JWT/密码只保存在本机 `data/` 目录（密码为 AES-256-GCM 密文），`data/` 已被 .gitignore 排除；控制台默认只监听 127.0.0.1
- 加密密钥优先取环境变量 `TA_SECRET_KEY`（64 位 hex 或口令，设了就不落盘，适合 Docker/NAS）；未设时才用 `data/.secret`。**能读 `data/` 就能解出明文密码**，这是自动重登的必要代价——`data/` 的权限和备份要自己管好
- 监听非回环地址（如 `TA_HOST=0.0.0.0`）又没设面板密码时，服务会直接拒绝启动（退出码 1），免得云电脑票据裸奔。确实要这样跑才设 `TA_ALLOW_INSECURE=1`
- 密码明文仅在登录瞬间存在于内存，接口不回显、配置不可外部写入
- 重启/重置均走官方接口（`instance/restart` / `instance/rebuild`），重置需页面二次确认+输入 RESET
- **面板自带登录页（可选）**：未登录访问自动跳到内置登录页（深色风格，错误提示/摇动反馈）；验证通过后签发 HttpOnly + SameSite=Strict 会话 Cookie（7 天），期间免重复输入；Basic 照旧支持（curl/脚本带 `-u` 即可）；带节流（10 分钟内连续错 8 次锁定）
  - 会话能在服务端吊销：点「退出登录」会把纪元 +1 写进 `data/.session-epoch`，之前签发的 Cookie 立即失效。改面板密码也一样，签名密钥是从密码哈希派生的
  - Docker：同目录 `.env` 填 `TA_PANEL_USER` / `TA_PANEL_PASSWORD`（或部署平台的 Environment variables），`docker compose up -d` 生效；勿改 `docker-compose.yml`，`git pull` 会冲突
  - 本机：同上环境变量，或 `data/config.json` 写 `{ "panel": { "pass_hash": "<sha256(\"user:密码\") 的 hex>" } }`
  - 登录页默认不显示用户名（需在登录页露出提示时设 `TA_PANEL_HINT=1`）；未认证时 API 一律 401，不会重定向泄露入口
  - 公网暴露建议三层叠加：边缘身份（如 Cloudflare Access）+ 面板密码 + origin 只绑回环（`127.0.0.1:8590:8590`）
- 未开启面板密码时，任何能访问面板的人可调用 `/api/desktop/open` 拿到进入云电脑的临时票据 URL，请勿裸露
- 调试接口 `/api/welfare/probe`、`/api/welfare/daytask` 默认关闭（会连打 7 个未文档化接口、易触发风控），需要时设 `TA_DEBUG=1`
- ⚠️ 本工具是**第三方自动化**：自动过滑块验证码、伪造前端心跳、调用未公开接口，通常违反平台服务条款，有封号风险；`NOTICE.md` 里写清了代码来源与授权状态

## 数据目录

```
data/
├── accounts.json           # 账号列表（账号、密码密文、备注、启用状态）
├── accounts/<id>/          # 每个账号一套
│   ├── .secret             # 该账号的加密密钥（独立，互不影响）
│   ├── jwt.txt             # JWT
│   ├── config.json         # 该账号的保活间隔/领取时间/重启计划
│   ├── state.json          # 积分领取状态
│   ├── timeline.json       # 掉线时间线
│   └── logs/               # 该账号的活动日志
├── config.json             # 全局配置（企微通知等）
└── .secret                 # 旧版遗留（迁移用）
```

删掉 `data/accounts/<id>/` 就等于清掉这个账号的凭据和记录，云电脑本身不受影响。

## 环境变量

| 变量 | 说明 |
|---|---|
| `PORT` | 监听端口，默认 8590 |
| `TA_HOST` | 监听地址，默认 `127.0.0.1`（Docker 里是 `0.0.0.0`） |
| `TA_DATA_DIR` | 数据目录（config/jwt/logs/secret），默认 `./data` |
| `TA_PANEL_USER` / `TA_PANEL_PASSWORD` | 面板登录账号/密码（不设=不开面板登录，仅限本机） |
| `TA_PANEL_PASSWORD_HASH` | 上者的哈希形式：`sha256("user:密码")` 的 hex（优先于明文） |
| `TA_PANEL_HINT` | 设为 `1` 时登录页显示用户名提示 |
| `TA_SECRET_KEY` | 密码加密密钥（64 位 hex 或口令）；不设则用 `data/.secret` |
| `TA_ALLOW_INSECURE` | `1` = 允许「非回环监听 + 无面板密码」启动（默认拒绝） |
| `TA_DEBUG` | `1` = 打开 `/api/welfare/*` 调试接口 |
| `TA_OFFLINE` | `1` = 离线自检模式，不连平台（测试用） |

## 配置（data/config.json）

| 键 | 说明 | 默认 |
|---|---|---|
| `auth.account / auth.passwordEnc` | 登录账号与密码密文（仅页面登录写入，不可外部配置） | 空 |
| `auth.autoRelogin / auth.reloginDays` | 登录态剩余不足 N 天时自动重登 | true / 7 |
| `keepalive.enabled` | 保活开关 | true |
| `keepalive.mode` | 保活模式（ticket=换票不占位；claim 暂未实现） | ticket |
| `keepalive.refreshSec` | 换票间隔秒数（最小 60） | 300 |
| `notify.enabled / notify.wecomWebhook` | 企微推送 | false / 空 |
| `panel.pass_hash` | 面板 Basic Auth（sha256("user:密码") 的 hex；不设则不启用，优先级：env `TA_PANEL_PASSWORD_HASH` > `TA_PANEL_PASSWORD` > 此处） | 空 |
| `points.claim_time` | 每日领取时间 | 08:05 |
| `points.catchup_on_start` | 启动时补领 | true |
| `power.restart_plan` | 定时重启计划：enabled / mode（daily,weekly）/ time / weekday(0=周日)；面板可配，自动调平台 `instance/restart` 重启云电脑；领取进行中自动跳过 | false / daily / 04:30 / 0 |

> ⚠️ **重启云电脑**：面板按钮与定时重启计划均调用平台接口 `POST /teleagent-manager/v1/instance/restart`（body `{"id":"<实例id>"}`，与官方设置页「重启云电脑」完全一致）——任意部署位置可用，不重装、不影响数据，服务随系统自动启动，约 1 分钟恢复。
> 重置云电脑服务走 `instance/rebuild`（需在面板二次确认并输入 RESET 才会执行），会清系统盘安装的软件与数据、历史任务/工作空间/个人设置保留，约 2 分钟。
>
> 🔐 **首次部署必配面板账号密码**：`.env` 里设 `TA_PANEL_USER` + `TA_PANEL_PASSWORD`（或 `TA_PANEL_PASSWORD_HASH`，即 sha256("user:密码") 的 hex，二选一）——这是打开面板时的登录凭据；公网/隧道暴露前必须设置，否则任何能访问面板的人可调用 `/api/desktop/open` 拿到进入云电脑的临时票据 URL。
