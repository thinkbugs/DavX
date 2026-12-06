# DavX · WebDAV 节点与双栏传输台

每个 DavX 进程既是 **WebDAV 服务端**（托管共享根 `DAVX_ROOT`；可选开启整机 `/files/` 通道），也是 **双栏传输控制台**：

- 左边「本机」有两种来源：
  - **本机文件**：浏览运行 DavX 的这台电脑的所有磁盘、目录和文档（桌面端默认；仅桌面端或本机回环访问可用）；
  - **节点存储**：本节点通过 WebDAV 对外共享的目录；
- 右边「远端」= 另一台 DavX（或 Nextcloud / 坚果云 / 任意 WebDAV）；
- 两侧勾选后，用**中间的 → / ← 箭头**互传（→ 发送到远端，← 下载到本机）；传输走 **服务端直复制**，文件字节不经过浏览器（本机文件也是由 Node 直接读盘/写盘）；
- 浏览器 UI 只是这个节点的一个客户端；其他 DAV 客户端（davx、Explorer、Finder、Cyberduck…）可以直接挂载 `/dav/`。

```
┌──────────────── DavX 节点 A (PORT 8790) ────────────────┐        ┌──────────── DavX 节点 B (PORT 8791) ────────────┐
│  浏览器控制台 (public/)      内置 WebDAV /dav            │  DAV   │            内置 WebDAV /dav                     │
│  ── /api/* ──►  控制面  ──►  DAVX_ROOT_A  ◄─────────────┼───────►│  DAVX_ROOT_B  ◄── /api/* ── 浏览器控制台        │
│  选中两侧文件后：A 的 Node 直接 DAV → DAV 搬运           │        │  同样可反向连接 A                                │
└─────────────────────────────────────────────────────────┘        └──────────────────────────────────────────────────┘
```

## 快速开始

```bash
npm install
npm start                      # http://127.0.0.1:8787/dav/ 与 http://127.0.0.1:8787/
```

首次打开页面会弹 HTTP Basic 认证：默认 **davx / davx**。改端口或账号：

```bash
PORT=8790 DAVX_USER=me DAVX_PASS=secret npm start
```

Windows PowerShell：`$env:PORT=8790; $env:DAVX_PASS='secret'; npm start`。

本机存储默认在仓库下的 `.davx-data/`，用 `DAVX_ROOT` 指向任意目录。

## 两台 DavX 互传（核心用法）

```bash
# 节点 A
PORT=8790 DAVX_ROOT=.davx-a npm start
# 节点 B
PORT=8791 DAVX_ROOT=.davx-b DAVX_USER=b DAVX_PASS=b npm start
```

1. 浏览器打开 A：`http://<A-IP>:8790/`（账号 davx/davx）；
2. 右上「连接远端」填 B 的地址 `http://<B-IP>:8791/dav/`，账号 b/b；
3. 左右两侧都可自由浏览；「本机文件」默认显示主目录，顶部下拉切换盘符/桌面/文档/下载；勾选文件/目录后点**中间向右的「发送」箭头**（或直接拖到另一侧），远端勾选后点**中间向左的「接收」箭头**；
4. 搬运由 A（或 B）的服务端完成，浏览器只发控制请求；切到「节点存储」标签则可直接操作本节点的 WebDAV 存储。

反向同理：打开 B 的控制台，把远端指向 A。

### 远端页能浏览什么

- 远端页是完整的 WebDAV 浏览器：**远端节点共享根下的所有子目录/文档**都能进入（点目录、路径栏输入、上一级均可），不是固定列表。
- 共享根由**远端节点自己的设置**决定：默认是它的「节点存储」；在远端节点的 设置 → 存储 → **共享位置** 选择盘符/桌面/文档/下载（或直接填 `C:\` 等目录），保存并重启后，远端页即可浏览该目录下的全部内容。
- 「本机文件」只给桌面端/本机回环使用；远端只能看到对方通过 WebDAV 共享的根，这是有意保留的边界。

### 远端本机文件通道（显式开启）

默认关闭。需要浏览**对方整台电脑**时，在被浏览的节点上打开：

1. 被浏览节点 → 设置 → 账户 → 打开「允许其他节点浏览本机文件」并保存；
2. 该节点会暴露 `/files/`（整机磁盘的 WebDAV 视图，Windows 下根目录列出 C:/D:/…）；
3. 在另一台节点的远端页重新连接它，右上出现「远端存储 / 远端文件」切换；「远端文件」即可浏览/传输对方整机目录与文档。

安全提示：`/files/` 是**全机读写**通道（Node 进程权限），只应在信任对方时开启；默认关闭，开启后请使用强密码，或只在本机回环使用。

### 账户与权限（所有者 / 成员）

- **所有者账号**：现有节点账号；拥有整台电脑与控制台的完全权限。桌面/网页控制台只允许所有者登录。
- **成员账号**：在 设置 → **成员账户** 中添加，**支持多个（最多 20 个）**，可同时使用；列表每行可**编辑**（用户名/密码/授权目录/只读，密码留空不改）与**删除**，保存后生效。每个成员只用于 WebDAV `/dav` 共享存储与 `/files` 本机文件通道，不能进入设置/控制台。
  - 每个成员可设置 **授权目录**（一个或多个名称+绝对路径；点「选择…」可直接浏览本机目录；`/files` 的根只显示这些目录）与 **只读**；
  - 成员的 `/files` 路径做 realpath 校验，`..`、符号链接逃逸、非授权路径一律拒绝；
  - 成员可以访问共享存储 `/dav`（只读成员同样不能写）；
  - 成员密码以 scrypt 哈希保存在配置中，API 不回传密码/哈希；
  - 修改目录/只读/密码立即生效，已连接的对端重新连接即可看到新权限。
- 自己使用：用所有者账号 + 打开「允许其他节点浏览本机文件」即可访问整台电脑；给别人：给成员账号并勾选授权目录/只读。

## 外部客户端挂载

| 客户端 | 地址 | 说明 |
| --- | --- | --- |
| 另一台 DavX | `http://host:8790/dav/` | 本项目的标准用法 |
| Cyberduck / curl 等 | `http://host:8790/dav/` | Basic Auth |
| Windows 资源管理器 | `http://host:8790/dav/` | 协议层已支持 LOCK/UNLOCK/PROPPATCH；Windows 默认只允许 HTTPS 下用 Basic，建议套 TLS 反代或调整 `BasicAuthLevel` |
| macOS Finder | `http://host:8790/dav/` | 「前往 → 连接服务器」；明文 HTTP 会有安全提示 |

接真实服务端作为「远端」时，地址要填到用户根目录（末尾斜杠保留）：

| 服务 | 地址 |
| --- | --- |
| Nextcloud | `https://your.host/remote.php/dav/files/<用户名>/` |
| ownCloud | `https://your.host/remote.php/webdav/` |
| 坚果云 | `https://dav.jianguoyun.com/dav/`（密码用应用密码） |
| Apache mod_dav | `https://your.host/dav/` |

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 控制台 + WebDAV 同端口 |
| `DAVX_HOST` | `0.0.0.0` | 监听地址；桌面客户端固定用 `127.0.0.1` |
| `DAVX_ROOT` | `./.davx-data` | 本机存储根目录 |
| `DAVX_USER` / `DAVX_PASS` | `davx` / `davx` | 整个节点（UI + API + DAV）的 Basic Auth |
| `DAVX_AUTH` | `basic` | 设为 `none` 关闭认证（仅限可信局域网） |
| `DAVX_TLS_INSECURE` | 未设置 | 设为 `1` 时允许远端自签名证书（降低安全性） |
| `DAVX_CONFIG` | `./.davx-config.json`（桌面：`%LOCALAPPDATA%\com.davx.desktop\config.json`） | 配置文件路径 |

环境变量在运行时覆盖配置文件；界面里保存的值写入配置文件，端口/监听/存储/账户等需要重启后才会用新值。

## 设置

右上角「设置」是节点级配置，Web 与桌面共用同一套字段：

| 分区 | 内容 | 生效方式 |
| --- | --- | --- |
| 常规 | 主题（跟随系统/浅色/深色）；桌面端：开机自启、自启时最小化 | 主题即时；启动项下次登录生效 |
| 网络与端口 | 仅本机 / 局域网 / 自定义 IP；自动（每次随机）或固定端口 | **重启** |
| 账户 | WebDAV 用户名、密码、认证开关；同时用于网页登录与节点互连 | **重启** |
| 存储 | 共享根目录；「共享位置」可直接选盘符/桌面/文档/下载；打开存储/配置/日志目录。远端节点看到的就是这个根 | **重启** |
| 账户 | 所有者账号；可打开「允许其他节点浏览本机文件」(`/files/` 全机通道，默认关闭) | 即时 |
| 成员账户 | 多成员账号；授权目录、只读、密码管理；成员仅 DAV/文件通道，不能进控制台 | 即时 |
| 远端地址簿 | 保存远端名称/地址/用户名（不保存远端密码），连接弹窗可直接预填 | 即时 |
| 传输 | 同名冲突（覆盖/跳过/自动重命名）、并发 1-4、传输后自动刷新 | 即时 |
| 关于 | 版本、运行地址、WebDAV 地址、配置与存储路径；检查更新（GitHub Releases） | — |

- 端口/监听/存储/账户改动保存后：桌面端出现「立即重启」，网页节点需手动重启服务。
- 桌面端的重启由 Node 以退出码 42 通知 Tauri 壳，壳拉起带 `--await-restart` 的新实例（等待 WebView2 释放后启动）。
- 开机自启写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\davx-desktop`，指向当前 exe + `--autostart`；勾选「自启时隐藏到托盘」后登录即后台运行。
- 节点密码明文保存在当前用户的配置文件里；远端密码从不落盘。
- 「本机文件」直接读写运行 DavX 的这台电脑，**不经过 WebDAV**，仅在桌面端或本机回环访问时开放；局域网其他电脑即使拿到账号也只能用「节点存储」。

## Windows 桌面客户端（Tauri）

### 安装（推荐）

从 GitHub Releases 下载 `DavX-<version>-setup.exe`，双击安装：

- 默认按**当前用户**安装，不需要管理员权限；安装后生成开始菜单/桌面快捷方式；
- 安装包自带 `node.exe`、`server/`、`public/` 与生产依赖，本机无需安装 Node；
- 数据（配置、账号、传输记录、更新缓存）在 `%LOCALAPPDATA%\com.davx.desktop`，覆盖安装不丢失；
- 安装后 Windows 通知会显示 **DavX**（未安装的开发/旧便携运行会被系统归为 Windows PowerShell，这是 Tauri 通知在未注册应用身份时的行为）。

### 从源码构建

```bash
cd desktop
npm install
npm run dev                       # 开发运行（使用仓库 server/ 与 PATH 中的 node）
# 安装包：先把 node.exe 放进资源目录，再打包 NSIS
mkdir -p src-tauri/resources && cp "$(which node)" src-tauri/resources/node.exe
npx tauri build                   # 输出 src-tauri/target/release/bundle/nsis/*-setup.exe
```

- 桌面窗口默认 1120×720（按屏幕工作区兜底，可自行缩放）。
- 桌面壳启动时读取 `%LOCALAPPDATA%\com.davx.desktop\config.json`，在配置的端口（自动或固定）拉起 Node 服务，并用一次性 `DAVX_UI_TOKEN` 让 WebView 免 Basic 弹窗；`/dav/` 仍要求节点账号。
- 设置页的端口/账户/存储变更会调用节点重启：Node 退出码 42 → 壳拉起 `--await-restart` 新实例（先等 1.5s 释放 WebView2 锁）。
- 默认只监听 `127.0.0.1`；要允许其他机器连接，在设置里切换到「局域网」或设置 `DAVX_DESKTOP_HOST=0.0.0.0`（并建议改掉默认密码）。
- 存储目录：`%LOCALAPPDATA%\com.davx.desktop\data`；配置/日志：`com.davx.desktop\config.json`、`desktop.log`、`server.out.log`、`server.err.log`。
- 开发验收：`node verify.mjs`（启动 exe、CDP 检查、设置读写、窗口截图、托盘命令、关闭隐藏、托盘退出后端口释放）与 `node restart-test.mjs`（改端口 → 重启 → 新端口生效 → 复位）。

### 托盘与后台常驻

- 关闭窗口不会退出：窗口隐藏到托盘，Node、WebDAV 监听与进行中的服务端传输继续；托盘左键或「显示 DavX」恢复窗口，「退出 DavX」才结束 Node。
- 托盘菜单实时显示传输状态（如「传输：传输中 2 个 · 45%」）；窗口不在前台时，传输完成/失败会弹 Windows 通知。
- 首次关闭会提示「仍在后台运行」，避免误以为已退出。
- 开机自启：设置 → 启动 → **开机自启**（写入当前用户启动项，参数 `--autostart`）；勾选 **自启时隐藏到托盘** 后登录即后台运行，不弹窗口。
- 当前是「登录自启 + 托盘常驻」，不是真正的 Windows 服务：注销/关机后远程访问会中断，需要该用户重新登录。若需要无人登录也常开，请把 Windows 设为自动登录，或后续再加服务模式。
- 远程访问：设置 → 网络 → 监听地址切到「局域网 (0.0.0.0)」并设置强密码，保持托盘运行；其他设备即可随时连接 `http://<本机IP>:<端口>/dav/`。公网暴露请配合防火墙/HTTPS 反向代理。

### 自动更新（GitHub Releases）

- 设置 → 关于 → **检查更新**：桌面端启动 6 秒后自动检查一次，之后每 6 小时一次；网页节点只展示可用版本，不下载。
- 桌面壳读取 Windows 系统代理（`ProxyEnable` / `ProxyServer`），仅通过 `undici` 的 ProxyAgent 交给更新请求；WebDAV 与局域网传输不经过代理。无系统代理时直连，后台下载超时 2 小时。
- 默认通过 GitHub API 读取最新 Release：`https://api.github.com/repos/thinkbugs/DavX/releases/latest`，再经 `releases/assets/<id>` + `Accept: application/octet-stream` 下载 `latest.json` 和安装包（手动跟随签名 CDN 重定向），不依赖 `github.com/.../releases/download/...` 直连。
- 自定义/镜像：设置 `DAVX_UPDATE_URL` 可切回直连清单（`version` / `notes` / `url` / `sha256`），测试也走这条路径。
- 有新版本时 Node 后台静默下载安装包，边下边算 SHA-256，校验通过后写入 `%LOCALAPPDATA%\com.davx.desktop\pending-update.exe` + `pending-update.json`；下载失败或哈希不符会清掉临时文件并在「关于」显示错误。
- **下次启动**时，Tauri 壳校验哈希，启动隐藏的 PowerShell 助手等待当前进程退出 → 静默运行安装包（当前用户，无 UAC）→ 删除 pending → 启动新版 DavX。因此更新发生在下次启动，而不是运行中。
- 发布由 `.github/workflows/release.yml` 完成：读取三处版本（必须一致）→ 生成图标 → 复制 `node.exe` 资源 → `tauri build`（NSIS）→ 收集安装包 → 计算 SHA-256 → 写 `latest.json` → GitHub REST API 创建 Release 并上传安装包与清单。已存在同版本 Release 时自动跳过。
- 发新版：把三处版本号一起提升并推送到 `main`，工作流产出新的 setup；旧客户端下次检查即可更新。

## Android 客户端（手机节点，arm64）

- 同一 Release 提供 `DavX-<version>-android-arm64.apk`；本机构建产物在 `dist/`。Android 12+、arm64，侧载安装。
- **手机本身是 davx 节点**：内置 nodejs-mobile 18.20.4 + 现有 server/public；手机存储可作为本机面板（需授予“所有文件访问”）。
- 移动端单栏 UI：本机/远端切换、底部发送/接收、上传（系统文件选择器）、全屏设置。
- 前台服务常驻：切后台/锁屏后节点与传输继续；通知栏可「停止」。
- 数据在应用私有目录；首次启动授予“所有文件访问”和通知权限。
- **让 PC 访问手机节点**：设置 → 网络 选「局域网 (0.0.0.0)」+ 固定端口，设置强密码；从通知栏「停止」后重开 App；PC 连接 `http://<手机IP>:<端口>/dav/`。默认仅监听 127.0.0.1。
- 构建：`bash android/build.sh`（需 Android SDK/NDK 27.1、JDK 17、nodejs-mobile 18.20.4；脚本在 ASCII 临时目录编译）；签名密钥默认生成在 `android/davx.keystore`，请保留以支持覆盖安装。
- 限制：首版仅 arm64；无 Android 自动更新；`MANAGE_EXTERNAL_STORAGE` 不适合上架 Google Play。

## macOS 客户端（Apple Silicon）

- 同一 Release 附带 `DavX-<version>-macos-arm64.dmg`（Apple Silicon，由 GitHub Actions 的 macOS 14 runner 构建），与 Windows 安装包并列发布。
- 未做 Apple 签名与公证：首次打开如被 Gatekeeper 拦截，右键“打开”，或执行：

  ```bash
  xattr -dr com.apple.quarantine /Applications/DavX.app
  ```

- 支持 WebDAV 节点、双栏传输、托盘/关闭隐藏、后台常驻；数据在 `~/Library/Application Support/com.davx.desktop`。
- **macOS 首版手动更新**：设置 → 关于 显示“macOS 首版请手动下载新版 DMG”，不会下载 Windows 安装包；Windows 客户端自动更新不受影响。
- Windows 专属能力（开机自启、盘符枚举、“服务方式”启动项）在 macOS 上隐藏/不可用；如需 LaunchAgent 登录自启可作为后续。
- 构建：`.github/workflows/macos.yml`（手动 dispatch）；CI 会解包检查 `Contents/Resources/server|node|public|node_modules` 并直接运行 bundle 内 Node + server 做 PROPFIND 冒烟。

## 目录结构

```
server/dav-server.js   内置 WebDAV 服务（PROPFIND/GET/PUT/MKCOL/COPY/MOVE/LOCK…）
server/index.js        Express：整节点认证 + /dav 挂载 + /api 控制面 + 静态 UI
server/config.js       节点级配置：持久化、校验、重启检测、开机自启
server/local-fs.js     本机文件浏览与本地↔远端服务端直传（桌面/回环）
server/mime.js         扩展名 MIME 与安全预览类型
server/webdav.js       出站 WebDAV 客户端（node http/https，流式）
server/zip.js          目录下载用的流式 ZIP（无 ZIP64）
server/update.js       GitHub Release 检查 / 静默下载 / SHA-256 校验 / 待安装交接
public/                双栏控制台（两个面板都是 WebDAV 视图）
desktop/               Tauri Windows 壳（Rust 拉起 Node 服务 + WebView2 + 启动时应用待安装更新）
desktop/verify.mjs     桌面验收：WebView2 CDP + 设置读写 + 窗口截图 + 子进程退出
desktop/restart-test.mjs  重启验收：改端口 → 壳重启 → 新端口生效 → 复位
mock/webdav-server.js  本地 mock WebDAV（测试外部服务端用）
scripts/               dav / smoke / settings / local-fs / peer-files / accounts / ui-e2e / update
```

## 接口

### WebDAV（`/dav/`，Basic Auth）

`OPTIONS`、`PROPFIND`（Depth 0/1/infinity，infinity 上限 20000 项）、`PROPPATCH`（兼容性 200，不持久化自定义属性）、`GET`/`HEAD`（支持 `Range`）、`PUT`（临时文件 + 原子重命名）、`MKCOL`、`DELETE`、`COPY`/`MOVE`（Destination / Overwrite / Depth）、`LOCK`/`UNLOCK`（发放令牌，不做写入强制锁）。

### 整机文件（`/files/`，默认关闭，同账号 Basic Auth）

开启「允许其他节点浏览本机文件」后提供与 `/dav/` 相同的 WebDAV 方法；根目录列出盘符，`/files/C:/...` 映射到 `C:\...`，用于远端本机文件通道。

### 控制面（`/api/*`，同账号 Basic Auth）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/connect` | 握手校验；`{"embedded":true}` 连接本节点自带的 `/dav/` |
| GET | `/api/list?path=` | Depth 1 列目录 |
| POST | `/api/mkdir` / `/api/mkdirp` | 单层 / 递归建目录 |
| POST | `/api/delete` | 批量删除 |
| POST | `/api/move` / `/api/copy` | 移动 / **服务端直复制**（文件与整棵目录，字节不过浏览器） |
| GET | `/api/download?path=` | 文件流式下载；目录即时打 ZIP |
| GET | `/api/preview?path=` | 内联预览（类型白名单） |
| PUT | `/api/upload?dir=&name=` | 请求体直接 pipe 成 DAV PUT |

本机文件（仅桌面/回环）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/local/roots` | 盘符 + 主目录/桌面/文档/下载 |
| GET | `/api/local/list?path=` | 列出任意绝对路径目录 |
| GET | `/api/local/preview?path=` | 本地文件内联预览（同安全类型白名单） |
| PUT | `/api/local/upload?dir=&name=` | 浏览器文件写入本地目录 |
| POST | `/api/local/copy` | `direction=upload` 本机→远端 DAV；`direction=download` 远端 DAV→本机，支持目录与冲突策略 |

浏览器侧只持有 `x-dav-session`，远端账号密码存在服务端内存；本机存储的会话由服务端使用本节点凭据内部建立。

## 关键实现点

- **挂载前缀剥离**：Nextcloud / 坚果云 的 `href` 带 `/remote.php/dav/files/<user>/...` 前缀，`DavClient.relativePath()` 统一剥掉；否则子目录会二次拼接前缀 404。
- **XML 解析**：`fast-xml-parser` 必须 `parseTagValue:false`，否则数字命名目录（如 `2026`）打不开；`href` 先解码再剥离前缀。
- **数字/中文名**：`displayname` 强制 `String()`；href 按路径分段 `encodeURIComponent`。
- **PUT 原子性**：先写同目录临时文件，完成后 `rename`，中断不会留下半个目标文件。
- **目录搬运**：`/api/copy` 递归 `mkdirp` + 逐文件流式复制；目录下载走内置 `ZipWriter`（UTF-8 文件名）。
- **浏览器不搬字节**：两侧都是 DAV 会话，`/api/copy` 直接 `GET 源 → PUT 目标`。
- **整节点认证**：`/api/connect {embedded:true}` 若不受保护，就等于绕过 DAV 密码拿到本机存储会话，所以 UI、API、`/dav` 共用一组 Basic Auth。

## 安全边界（上线前必读）

- 认证是**单一账号、全节点读写**，没有按目录授权；不要把不可信用户放进同一节点。
- 节点账号密码明文保存在当前用户的配置文件中（Windows 用户目录权限保护）；共享机器上请自行加密磁盘。
- 开机自启会让当前用户登录时启动 DavX（托盘后台）；关闭时删除 `HKCU` 下对应启动项。这是「登录自启 + 托盘常驻」，不是 Windows 服务：注销/重启后需该用户登录才会恢复。
- 明文 HTTP 下 Basic Auth 等于明文密码；对外请用 HTTPS 反向代理。
- `DAVX_AUTH=none` 仅供完全可信的局域网；UI、API、DAV 会同时开放。
- LOCK 令牌只用于客户端兼容，**不做写入强制锁**；PROPPATCH 不持久化。
- `/api/preview` 与应用同源：只内联白名单类型，文本一律 `text/plain`，HTML/SVG/XML 不会被当活动内容执行，并带 `nosniff` 与 CSP。
- 出站 TLS 默认校验证书；自签名服务器需 `DAVX_TLS_INSECURE=1`。
- ZIP 不支持 ZIP64：单文件或总量超过 4 GB 会产出损坏包。
- 无配额、无限流、无断点续传；凭据仅存服务端内存，进程重启即失效。

## 自测

```bash
# 需先启动一个节点（默认 8787；本机示例用 8790）
DAVX_BASE=http://127.0.0.1:8790 npm run dav      # 28 项 WebDAV 协议：认证/PROPFIND/Range/PUT/COPY/MOVE/LOCK/穿越
DAVX_BASE=http://127.0.0.1:8790 npm run smoke    # 32 项控制面：目录/上传下载/ZIP/预览/前缀/本机↔远端直复制
npm run settings                                 # 25 项设置：持久化/校验/重启检测/冲突策略（自起临时节点）
npm run localfs                                  # 15 项本机文件：盘符/目录/上传/预览/本机↔远端复制（自起临时节点）
npm run peerfiles                                # 19 项远端本机文件：/files 读写、探测、跨节点传输、开关
npm run accounts                                 # 33 项多账户：哈希、授权目录、只读、控制台隔离、跨节点
npm run update                                   # 33 项更新：版本比较、直连清单/API 资产两条路径、非 Windows 手动更新、静默下载、哈希校验、pending 交接
DAVX_BASE=http://127.0.0.1:8790 npm run test:ui  # 34 项浏览器端到端，会自行拉起第二台 davx 节点
cd desktop && node verify.mjs && node restart-test.mjs  # 41 + 6 项桌面/重启验收（隔离数据目录，含托盘）

合计 266 项自动化断言；另有安装包「下载安装包 → 写入 pending → 启动 → 哈希校验 → 静默安装 → 重启」与安装后通知身份的真机演练（见 `docs/TEST-REPORT.md`）。
```

`test:ui` 默认使用 `C:/Program Files/Google/Chrome/Application/chrome.exe`，可用 `CHROME_PATH` 指定；账号可用 `DAVX_USER` / `DAVX_PASS` 覆盖。Linux 旧脚本 `scripts/restart.sh`、`scripts/smoke.sh` 仍保留，但路径是 `/mnt/work` 且不含新功能断言。

## 已知未验证 / 边界

- 协议层覆盖了 Explorer/Finder 常用的 LOCK/PROPPATCH，但**未在真实 Windows 资源管理器 / Finder 上实测**挂载写入；Windows 对明文 HTTP + Basic 有策略限制。
- 真实 Nextcloud / 坚果云 未实测；已用带路径前缀的 baseUrl 回归。
- UI 目前聚焦浏览 + 双向搬运；删除、重命名、新建目录、同侧复制只有 API，没有界面入口。
- Depth: infinity 超过 20000 项会截断（防资源耗尽）。
- 开机自启 / 自启最小化已实现，但自动化验收未真正写入登录启动项（避免改动本机启动项）；未做托盘常驻与单实例锁。
- 设置页的存储目录需手填路径，暂未接原生文件夹选择器。
- 「本机文件」能读写的范围就是 Node 进程的权限（当前用户能访问的全部文件）；它只在桌面端或本机回环开放，但也要注意不要把本节点账号交给不可信的人。
- 把共享位置设为整盘（如 `C:\`）后，任何拥有该节点账号的远端都能浏览/写该盘；请配合强密码，或只在本机回环使用。
- 成员账号只能访问 `/dav` 共享存储与其授权目录；控制台仍只属于所有者。共享存储对所有有效账号开放（受只读约束），不要把敏感文件放进共享存储。
