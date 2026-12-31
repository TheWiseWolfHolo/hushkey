<p align="center">
  <img src="assets/icon-64.png" width="64" height="64" alt="Hushkey 图标">
</p>

<h1 align="center">hushkey</h1>

<p align="center">
  <strong>让 AI agent 用上你的密钥，又看不到密钥本身。</strong><br>
  原生本地弹窗收值、本地加密金库存值，待你亲眼核对完整命令并点头后，再把值通过环境变量或私有临时文件交给命令执行。
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111113.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.7-111113.svg" alt="Node.js 24.7+">
  <img src="https://img.shields.io/badge/MCP-11%20tools-111113.svg" alt="11 MCP tools">
  <img src="https://img.shields.io/badge/crypto-CNSA%202.0%20%2F%20PQC-D93E14.svg" alt="CNSA 2.0 / PQC">
</p>

---

当 AI 编程助手（Claude Code、Codex、OpenCode、Cursor、Gemini CLI、Zed 等）需要 API key、令牌或私钥文件时，不再让你把明文贴进对话，而是通过 MCP 调用 Hushkey：

1. **值不进对话。** Hushkey 在你的屏幕上弹出本地窗口。你把值贴进去或用内置生成器生成，金库立刻加密保存，只把密钥名交回给 agent。
2. **用前亲眼核对。** agent 调用 `run_with_secrets` 时，确认窗口原样展示完整命令（或直接启动的 `argv`）、经 `stdin` 喂给命令的全部内容、额外 `env`、变量映射、工作目录和 shell，并高亮标出读取注入变量的位置。
3. **注入并流式打码。** 你点击放行后（可选仅这一次、按客户端与工作目录独立的 15 分钟 / 1 小时，或永久），Hushkey 把值注入子进程，并在命令输出返回 agent 之前流式替换掉明文及 18 类常见编码形式。

<p align="center">
  <img src="docs/prompt-light.png" width="380" alt="保存密钥窗口">
  <img src="docs/approve-light.png" width="440" alt="使用前确认窗口">
</p>

<p align="center">
  <img src="docs/manager-dark.png" width="840" alt="Hushkey Monolith 桌面控制中心 - 密钥库视图">
</p>

<p align="center">
  <img src="docs/activity-dark.png" width="840" alt="Hushkey Monolith 桌面控制中心 - 使用记录视图">
</p>

## 核心特性

- **密钥值与模型上下文隔离。** 模型上游、中转网关和对话记录里只出现密钥名、用途、命令与按规则打码后的输出（具体打码长度与编码边界见 [SECURITY.md](SECURITY.md)）。
- **看到的就是跑的（`RunInputs`）。** 决定命令行为的全部输入（`command`、`argv`、`stdin`、`env`、`cwd`、`shell`）统一收口在同一个 TypeScript 类型里：启动子进程只认它，确认窗口必须渲染它的每个字段，浏览器测试逐字段核对页面可见性。
- **单一授权闸口（`src/guard.ts`）。** 删除、改名、缩短有效期（到期即删）、经标准输入或文件覆盖已有值、导出给公钥，无论「使用前问我」开没开都会弹窗确认；MCP 的 `update_secret` 只能把确认开关打开，关闭确认必须由人工显式操作（在审批弹窗选「永久」、在 `hushkey ui` 点击关闭，或在本地 CLI 的 `set --stdin` / `import-env` 显式传 `--no-confirm`）。CLI 和 MCP 共用同一闸口。
- **零外部密码学依赖的 CNSA 2.0 栈。** 直接基于 Node.js 24.7+ 内置 OpenSSL 3.5+：Vault v2 每条目独立盐值经 `HKDF-SHA-512` 派生子密钥配合 `AES-256-GCM` 与 AAD v3，`Argon2id` 口令锁与混合锁，`ML-KEM-1024` / `ML-DSA-87` 后量子非对称备份。
- **Windows 一等原生体验，核心跨平台可用。** 自带 Rust 编写的无边框原生窗口助手 `hushkey-window`（`tao` + `wry` WebView2），支持 DWM 深浅窗框同步、Windows Hello 悬浮上下文横幅、系统托盘与 Win32 隔离剪贴板；在 macOS 与 Linux 上自动回退到 Edge/Chrome 应用窗口。

## 架构与安全设计

```text
AI Agent (Claude Code / Codex / OpenCode / ...)
   │  STDIO (`hushkey mcp`) 或鉴权本地 HTTP (`hushkey serve-http`)
   ▼
Hushkey MCP 服务端 (`src/mcp.ts`) ──► 授权闸口 (`src/guard.ts`) ──► Vault v2 (`src/vault.ts` + 系统凭据库)
   │                                                                     │
   │  127.0.0.1 一次性本地服务（256-bit 一次性路径令牌经 stdin 传入         │ 每条目独立盐值 HKDF-SHA-512
   │  + 256-bit X-Hushkey-Session 请求头）                                │ + AES-256-GCM + AAD v3
   ▼                                                                     ▼
原生窗口 (`hushkey-window`)  ──► 已批准 RunInputs ──► 执行器 (`src/runner.ts`) ──► 18 类流式打码器 (`src/scrub.ts`)
```

由代码结构与自动化测试共同保证的安全机制：

- **本地回环窗口隔离**：每个弹窗在 `127.0.0.1` 启动一次性服务，校验精确 `Host`；256-bit 一次性路径令牌打开即销毁，第二次访问立即按拒绝终止会话；后续 POST 必须携带独立 256-bit `X-Hushkey-Session` 请求头与匹配 `Origin`。`hushkey-window` 通过 `stdin` 接收地址（不出现在进程命令行），严格限制仅允许初始 URL 同源导航，禁用新窗、开发者工具与浏览器快捷键，父进程退出时自动关闭。常驻 MCP 服务端启动时调用 `pinAssets()`，运行期间不受磁盘模板改动影响。
- **防误触与防视觉欺骗**：确认窗口自带 **450ms 防误触保护**，就绪前无法通过键盘或点击放行；超出高度的 `command`、`stdin` 或 `env` 必须滚动到末尾才会解锁允许按钮；不可见 Unicode 控制字符（双向文字覆写、零宽字符等）标红显示为 `U+XXXX` 编码并默认聚焦在拒绝按钮。`NODE_OPTIONS`、`LD_PRELOAD`、`DYLD_INSERT_LIBRARIES`、`BASH_ENV`、`PATH`、`GIT_SSH_COMMAND`、`GIT_CONFIG_*`、`NODE_TLS_REJECT_UNAUTHORIZED`、`HUSHKEY_*` 等运行期劫持变量在绑定和 `env` 中一律拒绝。
- **Vault v2（`cnsa2-sym-v1`）与 AAD v3**：每条密钥生成独立 32 字节随机盐，经 `HKDF-SHA-512`（`info = "hushkey-entry-v2:<NAME>"`）派生子密钥并以 `AES-256-GCM` 加密。AAD v3 将密钥名、`confirm` 开关、`expiresAt`、最多 16 条按 `(client, cwd)` 隔离的临时放行记录与盐值一并绑定进认证标签，篡改任何控制字段即认证失败。带密钥的 `HMAC-SHA-256` 指纹支持零解密查重；每次落盘先 fsync 再原子替换并保留 `vault.json.prev` 供 `hushkey recover` 恢复。
- **主密钥锁与内存清零**：主密钥存于系统凭据管理器（`@napi-rs/keyring`，服务名 `hushkey`），可选三种锁定模式：
  - `hushkey lock` / `--hello`（`hello-v2`）：Windows Hello RSA-2048 签名 + `HKDF-SHA-512`（本机生物识别/PIN 防静默读取，底层为经典 RSA-2048）。
  - `hushkey lock --passphrase`（`passphrase`）：`Argon2id`（64 MiB、3 轮、1 并发）+ `HKDF-SHA-512` + `AES-256-GCM`（符合 CNSA 2.0 对称要求）。
  - `hushkey lock --hybrid`（`hybrid`）：Windows Hello 与 `Argon2id` 口令经 `HKDF-SHA-512` 合并加密，解锁需同时通过双因子。
  - 解锁后的主密钥缓存采用 **15 分钟滑动窗口 + 60 分钟硬上限**（也可通过 `HUSHKEY_HELLO_MINUTES` 设为固定上限），到点由定时器自动清零内存，或随时经 `lock_vault` / 点击「立即锁定」清除。
- **18 类编码流式打码器**：跨任意分片边界替换原文与首尾去空白形式（**>= 3 字符**）及多种编码变体，并按编码类别设明确阈值：base64、无填充 base64、base64url、大小写及冒号分隔 hex、大小写 URL 百分号编码与表单 `+`、JSON / Python `\uXXXX` / PowerShell-Go HTML 安全转义 / .NET 转义、XML/HTML 实体与 shell 引号转义（**普通编码结果 >= 4 字符**）、任意字节偏移的嵌入 base64（**>= 10 字节**，覆盖 `Basic` 认证头与整体编码 JSON）、NUL 交错的 ASCII UTF-16LE 输出（**>= 6 字符**）、折行/空格分隔形式（**>= 16 字符**）及连接串口令，并将超长输出按**每个输出流保留前 20,000 + 后 80,000 个 UTF-16 码元**截断。（1 至 2 个字符的极短值不做原文替换以避免误伤输出，但 4 字符及以上的编码形式仍会匹配；超过 4,096 字节的完整值会收窄编码展开。）
- **私有文件绑定与安全剪贴板**：`ENV=@NAME` 把密钥写入隔离临时目录，Windows 下以 `icacls /reset /L` 断开继承仅留当前用户授权（POSIX 下 `0600`），命令退出立刻删除。在 Windows 控制中心复制密钥时自动排除 Win+V 剪贴板历史与云同步，30 秒后按剪贴板序列号和 SHA-256 校验未变更才自动清空。

## 平台支持

| 平台 | 支持层级 | 能力说明 |
|---|---|---|
| **Windows 10 / 11 (x64)** | 一等原生支持 | Rust 原生窗口 `hushkey-window.exe`（WebView2、Win11 DWM 圆角与深浅边框同步）、Windows Hello（`hello-v2` / `hybrid`）及悬浮上下文横幅、Win32 系统托盘（`--tray` / `--stop-tray`）与开机静默自启、隔离剪贴板、NTFS ACL 加固、默认 `pwsh` |
| **macOS (Apple Silicon / Intel)** | 二等支持（CLI + 浏览器回退） | 完整 CLI、MCP（STDIO 与 HTTP）、Vault v2、macOS Keychain（`@napi-rs/keyring`）、`passphrase` 口令锁（`Argon2id`）、`ML-KEM-1024`/`ML-DSA-87` 备份、默认 `sh`、POSIX `0600` 临时文件、Edge/Chrome 应用窗回退（可选自行 `cargo build --release`） |
| **Linux (x64 / arm64)** | 二等支持（CLI + 浏览器回退） | 完整 CLI、MCP（STDIO 与 HTTP）、Vault v2、Secret Service（`libsecret`）、`passphrase` 口令锁、`ML-KEM-1024`/`ML-DSA-87` 备份、默认 `sh`、POSIX `0600` 临时文件、Chrome/Edge 应用窗回退 |

运行环境需要 **Node.js 24.7+**（内置 OpenSSL 3.5+，原生提供 `argon2Sync`、`ML-KEM-1024` 与 `ML-DSA-87`）。

## 安装

### 方式一：Windows 预编译发布包（无需安装 Rust）

1. 从 [GitHub Releases](https://github.com/TheWiseWolfHolo/hushkey/releases) 下载 `hushkey-v1.1.0-windows-x64.zip` 和 `SHA256SUMS.txt`。
2. 校验 SHA-256 摘要：
   ```powershell
   Get-FileHash .\hushkey-v1.1.0-windows-x64.zip -Algorithm SHA256
   Get-Content .\SHA256SUMS.txt
   ```
3. 解压到 `%LOCALAPPDATA%\Programs\Hushkey` 并链接全局 CLI：
   ```powershell
   Set-Location "$env:LOCALAPPDATA\Programs\Hushkey"
   npm link --omit=dev
   hushkey doctor
   ```

> **Windows SmartScreen 提示：** `hushkey-window.exe` 目前未做商业 Authenticode 代码签名，首次运行可能触发 SmartScreen 未知发布者提示。请先核对 `SHA256SUMS.txt`，或按方式二自行从源码编译。

### 方式二：从源码编译安装（Windows）

需要 Node.js 24.7+ 与 Rust stable 工具链：

```powershell
git clone https://github.com/TheWiseWolfHolo/hushkey.git
Set-Location hushkey
npm ci

# 自动编译 TypeScript 与 Rust 原生窗口、运行含浏览器的全套测试、
# 安装到 %LOCALAPPDATA%\Programs\Hushkey、创建开始菜单无黑窗快捷方式与 pre-commit 钩子，并执行 hushkey doctor
npm run install:local
```

可选安装参数：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-local.ps1 `
  -InstallDir "$env:LOCALAPPDATA\Programs\Hushkey" `
  -DesktopShortcut `
  -EnableAutostart `
  -CleanRustTarget
```

如果安装到继承了 `Authenticated Users: Modify` 的非系统盘或共享目录，装完后传入相同的 `-InstallDir` 运行一次 ACL 加固脚本：

```powershell
pwsh -NoProfile -File scripts/harden-install-acl.ps1 -InstallDir "C:\Tools\Hushkey" -Apply
# 加 -AdminOnly 可连同移除当前非提权账号的写权限。
```

### 方式三：npm / macOS 与 Linux

```sh
# 从 npm 全局安装（发包后可用）
npm install -g hushkey

# 或从源码安装
git clone https://github.com/TheWiseWolfHolo/hushkey.git
cd hushkey
npm ci
npm run build
npm link
hushkey doctor
```

## 接入 AI 客户端

内置 **15 款主流 AI 客户端** 的结构化检测与一键登记/修复，覆盖标准 JSON（`mcpServers`）、OpenCode（`mcp`）、Zed JSONC（`context_servers`）以及 Codex/Grok TOML（`[mcp_servers.hushkey]`）。改写现有配置前自动生成 `.bak` 备份，Node STDIO 入口自动带上 `--disable-sigusr1` 防止同用户调试器附加（TOML 客户端同步写入 `tool_timeout_sec = 600`）：

```sh
hushkey clients                     # 查看已检测客户端的接入状态、传输方式与加固情况
hushkey setup --all --dry-run       # 预览将登记或修复的配置文件，不写入磁盘
hushkey setup --all                 # 为全部已检测客户端写入 hushkey MCP
hushkey setup --all --repair        # 同时修复旧路径或缺少 --disable-sigusr1 的配置
hushkey setup --client claude-code  # 仅配置单个客户端
hushkey skill --install all         # 向已安装客户端写入内置的规范 SKILL.md
```

支持自动识别与配置的 15 款客户端：**Claude Code**、**Claude Desktop**、**Codex**、**Gemini CLI**、**Antigravity**、**Antigravity CLI**、**Grok**、**Devin**、**Cursor**、**Windsurf**、**OpenCode**、**Kiro**、**Cline**、**Zed**、**Qwen Code**；客户端归并同时识别 **DeepSeek Harness**（`dsh`）与 **Mistral Vibe**（`vibe`）。

### 本地共享 HTTP MCP 模式（`hushkey serve-http`）

当多客户端通过本地 HTTP MCP 网关共用一个 Hushkey 实例时，可启动受 Bearer Token 保护的无状态 Streamable HTTP 服务：

```sh
export HUSHKEY_HTTP_TOKEN="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")"
node --disable-sigusr1 "$(which hushkey)" serve-http --host 127.0.0.1 --port 18488
```

`serve-http` 默认 fail-closed（未提供 `HUSHKEY_HTTP_TOKEN`、`--token-file` 或 `HUSHKEY_HTTP_TOKEN_FILE` 时拒绝启动），拒绝任何非空 `Origin` 请求头，启用 DNS 重绑定 `Host` 白名单，强制要求 `run_with_secrets` 传入显式绝对 `cwd`，并提供只读 `/healthz` 与仅限本地回环鉴权的 `/admin/shutdown`。

## 原生控制中心与系统托盘

- **五视图 Monolith 桌面控制中心（`hushkey ui`）**：
  - **密钥库**：多词搜索（`Ctrl+F` / `/`）、左侧分组栏、筛选与排序弹层、重复值并列对比清理弹窗、批量多选操作、右侧属性抽屉（内置 CSPRNG 随机密钥生成器、互斥 30 秒倒计时明文查看、失焦自动隐藏、后端直写隔离剪贴板）。
  - **批量导入**：拖放或粘贴 `.env` / JSON，先表格预览新增、覆盖、跳过与重复值，一次解锁完成写入。
  - **使用记录**：完整展示 14 种审计事件，点击查看命令与 `stdin`（各保留前 2000 字符；批准执行的记录写入前均会打码，被拒绝的请求仅记录 `stdin` 的 SHA-256 摘要并原样记录提交的 `command` 字符串）、`cwd`、放行范围与退出码。
  - **安全与备份**：切换主密钥锁模式（`hello-v2` / `passphrase` / `hybrid`）、v1 迁移、清理旧副本、生成 `ML-KEM-1024` / `ML-DSA-87` 密钥对及备份/恢复。
  - **客户端与体检**：可视化运行 `setup`、`doctor`、本地 HTTP 健康探测，并可直接开关 Windows 开机静默托盘自启。
  - 全局支持 `Ctrl+K` 命令面板；明暗主题与中英语言切换会实时同步到所有短弹窗。
- **原生 Windows 系统托盘（`hushkey-window --tray` / `--stop-tray`）**：纯 Win32 轻量托盘宿主，带单实例互斥锁与 `TaskbarCreated`（资源管理器重启自动重建图标），左键打开/聚焦控制中心，右键支持切换开机静默自启。
- **Windows Hello 上下文横幅**：触发 Windows Hello 验证时，`hushkey-window hello` 会在系统凭据弹窗上方显示紧凑悬浮横幅，写明是哪个客户端、哪项操作请求解锁。

## MCP 工具清单（共 11 个）

| 工具 | 权限类型 | 作用 |
|---|---|---|
| `list_secrets` | 只读 | 按 `names`、`query`、`group` 或 `cwd`（附带 `grantedForScope`）检索密钥元数据、`duplicateOf`、`defaultShell` 与 `availableShells`，绝不返回值 |
| `request_secret` | 弹窗收值 | 弹出本地窗口向用户要一把密钥（传 `replace: true` 轮换），默认永久有效 |
| `request_secrets` | 弹窗收值 | 在一个窗口里一次要最多 8 把关联密钥，支持统一 `group`，留空项返回在 `skipped` |
| `run_with_secrets` | 审批/放行执行 | 以 `command`（经 shell）或 `argv`（直接 `shell: false` 零转义）运行命令，支持 `NAME`、`ENV=NAME`、`ENV=@NAME` 绑定、`stdin`、非敏感 `env`、`cwd`、`shell`、`timeoutSeconds` 与 `dryRun: true` 预检 |
| `update_secret` | 受控修改 | 不读取值，仅改 `purpose`、`group`、`expires`、`confirm: true` 或 `newName`；改名与缩短有效期弹窗确认，确认开关只能开不能关 |
| `delete_secret` | 弹窗确认 | 删除密钥，无论「使用前问我」开没开，每次都弹窗确认 |
| `recent_activity` | 只读 | 查询最近审计记录（批准执行已打码，拒绝记录仅返回 `stdinSha256`、不返回 `stdin` 正文，并原样返回提交的 `command`；可按密钥名过滤） |
| `vault_status` | 只读、零解锁 | 零解锁查看 `lockMode`、`unlockedCached`、`needsInteractiveUnlock`、密钥/分组/重复/7 天内过期数量、`activeGrantsCount`、备份新鲜度、旧副本、`cnsa2Ready` 与可用 shell |
| `list_grants` | 只读、零解锁 | 按最快过期优先列出当前活跃的 `15m`/`1h` 临时放行及 `remainingSeconds`（可按 `name`、`client`、`cwd` 过滤） |
| `revoke_grant` | 收紧写入 | 无需弹窗立即撤销单把密钥（可细化到 `client`/`cwd`）或全部密钥（`all: true`）的临时放行，并记录 `revoke` 日志 |
| `lock_vault` | 会话重锁 | 立即清零当前运行中 MCP 服务端内存里的主密钥缓存（返回 `hadCachedKey`、`lockMode`） |

在 `cmd` 下请使用延迟展开 `!NAME!` 引用密钥，避免 `%NAME%` 在命令解析前展开导致含 `&` 或 `|` 的值被当作命令执行。

## CLI 命令总览（共 32 个）

### 检索、状态与放行管理
```sh
hushkey status [--json]                                         # 零解锁快速查看金库、放行、备份与 HTTP 服务状态
hushkey ls [--query <q>|-q <q>] [--group <g>] [--guarded|--unguarded] [--expiring] [--json]
hushkey search <query> [--group <g>] [--guarded|--unguarded] [--expiring] [--json]
hushkey groups [--json]                                         # 列出全部分组及条目数
hushkey dupes [--json]                                          # 通过带密钥指纹找出同值密钥（零解密）
hushkey grants [--name <NAME>] [--revoke <NAME> | --revoke-all] [--json]
hushkey log [NAME] [-n 20] [--json]                             # 查看审计记录（批准记录已打码；拒绝记录存 stdinSha256 与提交的 command）
```

### 存储、执行与桌面控制中心
```sh
hushkey set <NAME> [--purpose <text>] [--group <g>] [--hint <text>] [--expires 1h|1d|7d|30d|never] [--stdin [--no-confirm]]
hushkey import-env <FILE|-> [--only A,B] [--group <g>] [--purpose <text>] [--expires ...] [--no-confirm] [--overwrite] [--dry-run] [--json]
hushkey meta <NAME> [--purpose <text>] [--group <g>] [--expires ...] [--confirm]
hushkey get <NAME>                                              # 仅限人类终端：弹窗确认后打印单条明文
hushkey dump [--format table|json|env] [--out <FILE>] [--force] # 仅限人类终端：弹窗确认后查看或导出全部明文
hushkey rm <NAME> [NAME...]                                     # 弹窗确认后删除一把或多把密钥
hushkey mv <NAME> <NEW_NAME>                                    # 弹窗确认后改名
hushkey run <NAME|ENV=NAME|ENV=@NAME>[,...] [--shell ...] [--raw] -- <command...>
hushkey ui [--foreground]                                       # 打开桌面控制中心（默认后台分离单实例）
```

### 备份、后量子密码与锁管理
```sh
hushkey keygen [DIR] [--name <prefix>] [--force]                # 生成 CNSA 2.0 备份密钥对（ML-KEM-1024 + ML-DSA-87）
hushkey export [FILE] [--force] [--to <PUBKEY>] [--sign <PRIVKEY>]
hushkey backup [--to <PUBKEY>] [--sign <PRIVKEY>] [--dir <DIR>] # 带时间戳备份至 HUSHKEY_BACKUP_DIR 或 <dataDir>/backups
hushkey import <FILE> [--overwrite] [--key <PRIVKEY>] [--verify <PUBKEY>]
hushkey lock [--hello|--passphrase|--hybrid]                    # 以 Windows Hello、Argon2id 口令或双因子混合锁定主密钥
hushkey unlock                                                  # 解除当前主密钥锁
hushkey migrate                                                 # 将旧版 v1 条目升至 v2 并补齐缺失指纹
hushkey recover                                                 # 金库损坏时从 vault.json.prev 恢复上一版
```

### 客户端接入、服务与生态工具
```sh
hushkey clients [--json]                                        # 检查已检测 AI 客户端的 MCP 登记与加固状态
hushkey setup [--client <name> | --all] [--dry-run] [--repair]  # 自动登记或修复 15 款 AI 客户端配置
hushkey doctor [--json]                                         # 全面体检、CNSA 2.0 清单、原生窗口版本与 ACL 检查
hushkey mcp                                                     # 启动 STDIO MCP 服务端
hushkey serve-http [--host <addr>] [--port <num>] [--token-file <path>] [--client-header <name>] [--allowed-hosts <csv>]
hushkey skill [--print | --path | --install <antigravity|claude|codex|gemini|opencode|all> [--dry-run]]
hushkey completion <pwsh|bash|zsh>                              # 输出终端 Tab 补全脚本
hushkey help [command]                                          # 查看总帮助或单命令用法（每个命令也支持 -h/--help）
```

## 换设备与加密备份

单拷 `vault.json` 无法在新电脑上打开，因为主密钥留在原设备的系统凭据库里。请使用加密备份迁移：

```sh
# 1. 口令备份（v2 默认：Argon2id + HKDF-SHA-512 + AES-256-GCM；导入兼容旧版 v1 scrypt）
hushkey export ./hushkey-passphrase-backup.json
hushkey backup                                   # 写入 <backupDir>/hushkey-backup-<YYYYMMDD-HHMMSS>.json
hushkey import ./hushkey-passphrase-backup.json

# 2. 后量子非对称备份（FIPS 203 ML-KEM-1024 + 可选 FIPS 204 ML-DSA-87 签名）
hushkey keygen ./keys --name laptop
hushkey export ./hushkey-pqc-backup.json --to ./keys/laptop.pub.json --sign ./keys/laptop.key.json
hushkey import ./hushkey-pqc-backup.json --key ./keys/laptop.key.json --verify ./keys/laptop.pub.json
```

把接收方公钥放到 `<dataDir>/backup.pub.json` 或设置 `HUSHKEY_BACKUP_PUBKEY` 后，运行 `hushkey backup` 即可无需口令直接生成后量子加密备份。

## 防不住的情况

Hushkey 是用户态本地防线，不是内核隔离或硬件飞地。使用前请了解以下明确边界（完整威胁模型见 [SECURITY.md](SECURITY.md)）：

- **未加锁金库与同用户任意代码执行**：未开启主密钥锁（`hushkey lock`）时，以你当前系统用户身份运行的任意程序都能读取凭据库并解开 `vault.json`。开启 `--hybrid` 或 `--passphrase` 后，读取主密钥必须经过你的生物识别、PIN 或口令。
- **解锁缓存时间窗**：在默认 15 分钟滑动 / 60 分钟硬上限的缓存期内，具有进程内存读取权限的同用户程序理论上可读取内存中的主密钥。`hushkey setup` 已默认附加 `--disable-sigusr1` 关闭 Node 调试口，完成敏感操作后也可立刻调 `lock_vault` 或点击「立即锁定」。
- **加锁后的恢复代价**：重装系统、清空 TPM、重置 Windows Hello 或忘记口令后，锁定的金库只能从加密备份恢复。开启主密钥锁前请先导出备份。
- **命令对密钥做自定义变换后打印**：如果已批准执行的命令主动把密钥倒序、拆字或加密后再打印，输出打码器无法识别。放行前请核对命令内容。
- **整文件回滚与脱离进程树的后台进程**：AAD v3 认证 `vault.json` 内的控制字段（`version`、`name`、`confirm`、`expiresAt`、`allows` 与盐值），不覆盖描述性元数据（`purpose`/`group`），也防不住用同一主密钥加密的旧版 `vault.json` 整份覆盖（`hushkey doctor` 会提示同目录旧副本）。命令内通过 `Start-Process` 或 `nohup` 脱离进程树常驻的后台进程不在退出回收范围内，会继续携带继承的环境变量。

## 开发与贡献

```powershell
npm run typecheck                                               # TypeScript 严格类型检查
npm run check:native                                            # Rust clippy 检查（警告视为错误）
cargo test --manifest-path native/Cargo.toml                    # Rust 单元测试
$env:HUSHKEY_REQUIRE_BROWSER = '1'; npm test                    # 全量 JS + Playwright 浏览器测试
```

架构不变量（`RunInputs`、`guard.ts`、`HUSHKEY_HOME` 沙箱隔离、版本号一致性）与提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)，版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

基于 [MIT License](LICENSE) 开源。
