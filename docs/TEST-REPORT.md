# DavX 测试报告（WebDAV 节点版）

- 日期：2026-12-06
- 环境：Windows 11 x64 / Node v24.22.1 / Rust 1.99 / VS BuildTools 18 / WebView2 158 / Tauri CLI 2.13
- 结论：**266/266 PASS**（WebDAV 协议 28 + 控制面 API 32 + 设置 API 25 + 本机文件 15 + 远端本机文件通道 19 + 多账户权限 33 + 浏览器双节点 UI 34 + Windows 桌面客户端 41 + 重启链路 6 + 自动更新 33），页面无 console error；另有安装包安装/通知/更新真机演练通过
- 端口说明：本机 8787 被 FileDrop 占用，浏览器节点使用 **8790**；未终止该进程

## 本轮架构变更

davx 从「WebDAV 客户端」升级为「WebDAV 节点 + 控制台」：

| 能力 | 实现 |
| --- | --- |
| 内置 WebDAV 服务 | `server/dav-server.js`，挂在 `/dav/`，托管 `DAVX_ROOT`（默认 `./.davx-data`） |
| 协议范围 | OPTIONS / PROPFIND（0/1/infinity，上限 2 万项）/ PROPPATCH / GET·HEAD（Range）/ PUT（临时文件后原子 rename）/ MKCOL / DELETE / COPY·MOVE（Overwrite·Depth）/ LOCK·UNLOCK |
| 客户端兼容 | 提供 LOCK/UNLOCK/PROPPATCH 与标准状态码，供 Explorer/Finder 等客户端写入 |
| 本机面板 | 前端启动时 `POST /api/connect {embedded:true}` 自动连接本节点 `/dav/`，变成真正的 DAV 视图 |
| 双节点传输 | 两个面板都是 DAV 会话，`/api/copy` 直接 `GET 源 → PUT 目标`，字节不经过浏览器 |
| 浏览器定位 | 浏览器只是客户端：所有 UI/API/DAV 共用一组 Basic Auth |
| 节点认证 | UI、控制面、`/dav` 统一使用 `DAVX_USER` / `DAVX_PASS`（默认 davx/davx）；`DAVX_AUTH=none` 可关闭 |

### 顺带修掉的安全问题

原先 `/api/connect {embedded:true}` 会无凭据返回本机存储会话，等于绕过 DAV 密码直接读写 `DAVX_ROOT`。现在整节点统一 Basic Auth：未认证访问首页返回 401，认证后 200；所有测试脚本都带凭据运行。

## 设置体系（本轮新增）

- 节点级配置文件（Web：`./.davx-config.json`，桌面：`%LOCALAPPDATA%\com.davx.desktop\config.json`），环境变量运行时覆盖；密码明文存于当前用户配置。
- 分区：常规（主题/开机自启/自启最小化）、网络与端口、账户（含「允许其他节点浏览本机文件」开关）、成员账户（最多 20 个，授权目录/只读/密码）、存储（含共享位置盘符选择）、远端地址簿、传输（冲突/并发/自动刷新）、关于。
- 端口/监听/存储/账户/认证保存后标记为「需重启」；桌面端提供页内「立即重启」，网页端提示手动重启。主题/传输/地址簿即时生效。
- 桌面重启链路：页面 POST `/api/settings/restart` → Node 关闭服务并以退出码 42 退出 → Tauri 壳拉起带 `--await-restart` 的新实例（等待 1.5s 释放 WebView2）→ 新端口生效。
- 远端地址簿只存名称/地址/用户名，不落远端密码；连接弹窗可预填，并支持「记住此地址」。
- 同名冲突策略由服务端统一执行：复制与上传都支持覆盖/跳过/自动重命名。
- 顺带修掉：`.dialog label` 选择器权重导致的设置项竖排/居中；连接弹窗在已填地址时点「取消」会误连接；列表滚动被整页防滚锁死。

## 复现方式

```bash
npm install
PORT=8790 node server/index.js        # 节点 A（浏览器/DAV 账号 davx/davx）

DAVX_BASE=http://127.0.0.1:8790 npm run dav      # 28 项 WebDAV 协议
DAVX_BASE=http://127.0.0.1:8790 npm run smoke    # 32 项控制面 + 本机↔远端直复制
npm run settings                                 # 25 项设置：持久化/校验/重启检测/冲突
npm run localfs                                  # 15 项本机文件：目录/上传/预览/本机↔远端直传
npm run peerfiles                                # 19 项远端本机文件：/files、探测、跨节点传输、开关
npm run accounts                                 # 33 项多账户：哈希、授权目录、只读、控制台隔离
DAVX_BASE=http://127.0.0.1:8790 npm run test:ui  # 34 项 UI；测试会自行启动节点 B

cd desktop && node verify.mjs                    # 41 项桌面验收（含托盘/关闭隐藏/托盘退出）
cd desktop && node restart-test.mjs              # 6 项重启链路验收
npm run update                                   # 33 项更新：直连清单 + GitHub API 资产 + 非 Windows 手动更新
```

`test:ui` 会在随机端口启动第二台 davx（独立临时 `DAVX_ROOT`），通过 A 的界面连接 B，验证双方浏览、按钮/拖拽直传、目录复制，并直接读取 B 的磁盘文件核对字节。`settings` 自起临时桌面模式节点；`verify`/`restart-test` 会启动真实 exe（WebView2 CDP），并清理测试文件。

## 托盘与后台（桌面 41 项中的新增断言）

| 断言 | 结果 |
| --- | --- |
| 托盘已创建且桌面状态命令可调用 | PASS（`desktop_state.tray === true`） |
| 传输状态写入托盘与 tooltip | PASS（`tray_set_status` 后 `desktop_state.status` 回读一致） |
| 关闭窗口隐藏到托盘、Node 继续监听 | PASS（WM_CLOSE 后进程存活、端口仍可连接、`visible=false`） |
| 托盘「退出」真正结束 Node | PASS（`quit_app` 后进程退出、端口释放） |
| 重启链路不被托盘拦截 | PASS（6/6 重启验收） |

说明：关闭按钮不再结束 Node，因此把原「关闭即停 Node」断言替换为「关闭隐藏 + 托盘退出停 Node」两条；新增托盘命令断言 1 条，桌面验收从 39 增至 41。

## 自动更新断言（33/33 PASS）

更新链路分两段：Node 负责「检查 + 静默下载安装包 + 落盘交接」，Tauri 壳负责「下次启动校验 + 静默安装 + 重启」。

| 组 | 断言 |
| --- | --- |
| 版本比较 | 相等 · 0.10 > 0.2 · v 前缀 · 缺省 patch 视为 0 |
| 无发布 | 404 -> `no-release`，不置 available |
| 静默下载 | 新版本 -> `downloaded` · 安装包字节一致 · `pending-update.exe/json` 落盘 · 清单含 version/sha256 · 状态文件持久化 |
| 重启交接 | 新实例读取 pending -> 仍为 `downloaded` 且哈希保留 |
| 失败路径 | SHA-256 不符 -> `error` 且不保留安装包 · 缺 sha256 -> 报错 · 非 http(s) 下载地址 -> 报错 |
| 版本判定 | 同版本 -> `current` 并清理过期 pending；Web 模式只置 `available`，绝不下载 |
| 去重 | 已有匹配 pending 时复用，不再请求下载 |
| GitHub API 路径 | 读取 releases/latest 资产清单 → 下载 latest.json → 按名称匹配 setup.exe → 经 assets/<id> 下载 → 哈希一致才落盘 |
| API 404 | latest release 不存在 -> `no-release` |
| 非 Windows | `platform=darwin` -> `unsupported`，不下载安装包 |

### 0.3.1 安装包与通知身份

- 安装方式改为 **NSIS 安装包**（`bundle.targets=["nsis"]`，`installMode=currentUser`），安装目录在 `%LOCALAPPDATA%` 下，无需管理员；安装包内置 `node.exe`、`server/`、`public/`、`node_modules/` 与 `package.json`。
- 安装器会给开始菜单/桌面快捷方式写入 `System.AppUserModel.ID=com.davx.desktop`；通知插件使用同一 identifier，因此安装后 Windows 通知显示 **DavX**。此前便携/开发运行没有注册应用身份，Windows 将其归到 **Windows PowerShell**，这是 Tauri 通知在未安装场景下的已知行为。
- 更新改为下载 **同一个 setup.exe**：Node 写入 `pending-update.exe`，下次启动时 Tauri 壳启动隐藏助手等待旧进程退出 → `setup.exe /S` 静默安装 → 启动新版。当前用户安装目录可写，不需要 UAC。
- 真机结果（0.3.1 官方 setup，27,090,950 字节，SHA-256 `21b478e9…d40204`，与 latest.json 一致）：
  - 静默安装到 `%LOCALAPPDATA%\DavX`；`FileVersion/ProductName = DavX/0.3.1`；目录含 `davx-desktop.exe`、`node.exe`、`server/`、`public/`、`node_modules/`、`package.json`；开始菜单与桌面快捷方式已创建。
  - 以安装目录的 `node.exe/server` 启动，配置使用 `%LOCALAPPDATA%\com.davx.desktop\config.json`，监听 `0.0.0.0:9966`，窗口 1120×720、托盘创建成功。
  - 关闭窗口后进程仍存活（后台/托盘），通知截图应用名为 **DavX**（不再是 Windows PowerShell）。
  - 更新演练：写入官方 setup 的 `pending-update.exe/json` → 重启安装版 → `update.log` 记录 `applying pending update v0.3.1` → 静默运行 setup → pending 清理 → 新版进程启动并重新拉起 Node。
  - 安装版的 关于 → 检查更新 返回 `state=current, current=0.3.1, latest=0.3.1`，GitHub API + 系统代理链路正常。

## macOS 构建（0.3.2）

- 平台化 Tauri 配置：`tauri.windows.conf.json`（NSIS、node.exe 资源）、`tauri.macos.conf.json`（DMG、bundle 内 `node` 资源）；基础配置不再绑定平台资源。
- Rust 裁剪：`winreg` / PowerShell 静默更新 / 注册表代理 / `LOCALAPPDATA` 只编译 Windows；macOS 使用 Tauri app data、资源内 `node`（补 +x）并关闭安装式更新（返回 `unsupported`）。
- GitHub Actions `macos-14`（arm64）构建 `.app/.dmg`；CI 解包检查 `Contents/Resources/server|node|public|node_modules|package.json`，并直接运行 bundle 内 Node + server 完成 `/dav/` PROPFIND 207 冒烟。
- DMG 未签名/未公证；当前开发环境为 Windows，macOS GUI 运行需在 Mac 上右键打开验证。

## WebDAV 协议断言（28/28 PASS）

| 组 | 断言 |
| --- | --- |
| 能力/认证 | OPTIONS 200 + DAV header · OPTIONS advertises write methods · no credentials -> 401 · wrong password -> 401 |
| 发现 | PROPFIND depth 0 = 207 multistatus · root href keeps the /dav mount · PROPFIND depth 1 lists UTF-8 child |
| 写入/读取 | MKCOL -> 201 · MKCOL existing -> 405 · PUT new file -> 201 · GET returns exact bytes · GET headers (type/etag/last-modified) · HEAD reports length · Range GET -> 206 partial · .json PUT body preserved |
| 复制/移动 | COPY file -> 201 · COPY content matches · COPY Overwrite:F existing -> 412 · MOVE renames · COPY directory -> 201 · directory COPY includes children · directory COPY Depth:0 copies shell only |
| 兼容层 | PROPPATCH -> 207 200 · LOCK grants a token · UNLOCK -> 204 |
| 安全/收尾 | encoded .. traversal refused · GET directory -> 405 · cleanup leaves nothing behind |

## 控制面 API 断言（32/32 PASS）

| 组 | 断言 |
| --- | --- |
| 连接 | connect returns session · connect root listing · wrong password -> 401 · no session -> 401 · missing base path -> 404 |
| 列表 | root has docs + notes.txt · numeric dir name stays string "2026" · traversal refused |
| 目录 | mkdir · mkdirp creates nested dir |
| 上传/下载 | upload UTF-8 filename · download round-trip content · 3MB upload size matches |
| ZIP | folder download is a zip · zip keeps UTF-8 entry name · zip sends download headers（并用 PowerShell Expand-Archive 实测解包） |
| 预览 | preview never serves text/html · preview sets nosniff · preview text readable · preview keeps raster images inline |
| 移动/复制 | move renames · copy file content · copy without overwrite -> 409 · copy directory tree |
| 前缀回归 | prefix: paths are root-relative · prefix: navigate + download |
| 本机节点/双节点 | embedded connect returns own DAV URL · embedded node accepts uploads · embedded -> remote direct copy · remote -> embedded direct copy |
| 收尾 | delete batch（10 项） · no test leftovers（两个存储都检查） |

## 设置 API 断言（25/25 PASS）

| 组 | 断言 |
| --- | --- |
| 启动/默认 | temp node started with a fresh config · desktop runtime is reported · default settings · fresh config needs no restart |
| 即时设置 | live settings saved without restart · live settings persisted · remote profile stored without password |
| 校验 | rejects an occupied port（另 7 项注入校验：端口越界/非法 IP/非法冲突/非法并发/非法主题/非 http 远端/含冒号用户名） |
| 重启检测 | restart required for port/account/root · config file stores node account |
| 冲突策略 | embedded session available · copy honours skip · upload honours skip · copy renames on conflict · upload renames on conflict · copy overwrites by default |
| 收口 | restart refused when unsupervised · open rejects unknown target |

## 本机文件断言（15/15 PASS）

| 组 | 断言 |
| --- | --- |
| 浏览 | desktop node reports local filesystem access · roots lists special folders and drives · lists any local directory · rejects listing a file as a directory |
| 写入/预览 | upload to a local directory · local preview keeps text inline · local upload honours skip · local upload honours rename |
| 本地↔远端 | embedded session for peer copies · local file -> remote copy · local directory -> remote tree · remote file -> local copy · remote directory -> local tree · remote -> local honours skip · remote -> local honours rename |

本机文件 API 仅在桌面端或回环访问时开放；局域网其他主机只能使用节点存储（`/dav` 或 `/api` 的 DAV 视图）。

## 远端本机文件通道（19/19 PASS）

被浏览节点打开 设置 → 账户 → 「允许其他节点浏览本机文件」后，以同账号 Basic Auth 暴露 `/files/`（整机磁盘的 WebDAV 视图，根列出盘符）；默认关闭。

| 组 | 断言 |
| --- | --- |
| 端点 | /files advertises the davx marker · /files still requires node auth · /files disabled by default（403 + marker） |
| 浏览 | root Depth:0 is just the machine root · root lists drives · browses an absolute path on the machine |
| 读写 | /files can write files · /files supports range reads · /files can create directories · /files MOVE works · /files DELETE works |
| 跨节点 | peer connect exposes a files session · peer files session lists the peer drives · peer without the setting is reported disabled |
| 传输 | local file -> peer files copy · peer files -> local copy |
| 开关 | security setting applies live · reconnect picks up the enabled peer channel |

## 多账户与目录权限（33/33 PASS）

| 组 | 断言 |
| --- | --- |
| 账户管理 | owner can create member accounts · account API never returns secrets · passwords are hashed on disk · 4 项非法账户校验（重复所有者/缺密码/目录不存在/名称含斜杠） |
| 成员文件 | member can open /files · member root lists only allowed shares · member browses an allowed directory · member reads allowed file · member cannot browse non-shared machine paths · member cannot traverse out of a share · member writes inside a share |
| 只读 | read-only member sees own share · read-only member can read · read-only member cannot write · read-only member cannot write the shared store |
| 控制台隔离 | members cannot use the control API · members cannot open the web console · owner still opens the console · owner sees the whole machine |
| 跨节点 | member peer exposes store + allowed files · peer files view lists allowed shares |
| 实时变更 | owner can edit member permissions · new shares apply immediately · new read-only flag applies immediately · owner can rotate passwords and delete members · old member password rejected · new works · deleted rejected |

## 浏览器双节点断言（34/34 PASS）

| 组 | 断言 |
| --- | --- |
| 本机节点 | local pane auto-connects to embedded DAV · remote starts disconnected with empty state |
| 本机文件源 | local files mode browses the machine（盘符 + 特殊目录） · local files mode opens any absolute directory · local file list scrolls inside its pane · switching back to the node store works |
| 远端本机文件 | peer exposes its files channel · peer files root lists drives · remote files mode browses the peer machine · switching back to the remote store works |
| 浏览器上传 | browser upload lands in embedded DAV（拖入文件 → 本机面板出现） |
| 连接远端 | remote node lists seeded content（第二台 davx） · remote badge shows the host |
| 服务端直传 | remote selection arms copy-to-local · remote -> local bytes are server-side and intact（用本机会话回读内容） · transfer lock prevents duplicate copies（双击只产生一个任务） · local -> remote bytes land on the peer disk（直接读 B 的磁盘） · directory copy recreates the tree |
| 列表交互 | filter by name · size sort desc puts the 1 MB file first · select-all reflects on header and rows · select-all cleared |
| 导航 | remote enters a subdirectory · remote path bar opens any nested directory · local path input opens a directory |
| 拖拽 | same-side drop ignored · cross-side drop starts a server-side copy |
| 设置页 | settings modal opens with all sections · web node hides desktop startup controls · settings sections switch and load values · settings closes without changes |
| 错误态 | expired session prompts reconnect · reconnect opens the dialog |
| 其他 | no page errors |

## Windows 桌面客户端（Tauri）断言（38/38 PASS）

构建产物：`desktop/src-tauri/target/debug/davx-desktop.exe`（`npx tauri build --debug --no-bundle`，首次编译 2m42s）。

| 组 | 断言 |
| --- | --- |
| 进程/窗口 | desktop process launched · window loads the davx UI（标题 `文件传输 · davx`） · desktop token is stripped from the address · real window captured（含标题栏的真窗口截图） · window title from OS |
| 本机文件 | desktop defaults to browsing the machine（本机文件标签 + 盘符下拉） · desktop can open any local directory · desktop file list scrolls inside its pane · node store reachable from the source toggle |
| 认证 | node still refuses anonymous access（401） · DAV credentials still work（200） · embedded /dav answers OPTIONS |
| 真实交互 | WebView upload reaches the desktop store（拖入文件 → 落盘） · peer davx node started · desktop connects to another davx node · desktop -> peer copy is server-side and intact |
| 设置读写 | desktop settings expose startup controls · live settings apply immediately（主题） · security toggle enables the files channel live · settings persist across reopen（主题/冲突/并发/地址簿） · restart-required change offers an in-app restart · reverting the port clears the restart hint · storage settings offer a share-location picker · member account created in settings browses its share · settings-created read-only member cannot write · settings lists multiple members · second member has independent share and write access · member list exposes edit/delete controls · owner can edit a member username and read-only flag · owner can delete a member from the UI · saved remote appears in the connect dialog · live settings reset for the next launch · settings screenshot captured |
| 收尾 | webview screenshot captured · real window captured · window title from OS · bottom task panel is fully visible · no page errors · closing the window stops the node sidecar（端口释放） |

## 重启链路断言（6/6 PASS）

| 断言 |
| --- |
| app starts with a local DAV port · port change is saved as restart-required · supervised node accepts restart · restarted app binds the configured port · settings survived the restart · auto port picks a fresh port after restart |

重启由 Node 退出码 42 触发；Tauri 壳拉起 `--await-restart` 新实例，等待 1.5s 释放 WebView2 后启动；两次重启后配置端口复位为自动。

桌面壳行为：

- Rust 读取 `%LOCALAPPDATA%\com.davx.desktop\config.json`：自动端口则挑选空闲回环端口，固定端口则按配置绑定，拉起同一个 Node 服务，用一次性 `DAVX_UI_TOKEN` 让 WebView 免 Basic 弹窗；`/dav/` 仍要求节点账号。
- 配置/数据：`com.davx.desktop\config.json`、`data\`；日志 `desktop.log` / `server.out.log` / `server.err.log`。
- 关闭窗口触发 `CloseRequested`，结束 Node 子进程；验收确认端口已释放。
- 设置重启：Node 退出码 42 → 壳拉起 `--await-restart`；验收确认新端口与配置持久化。
- 验收脚本：`desktop/verify.mjs`（WebView2 CDP + 设置读写 + 真窗口截图 + 子进程检查）、`desktop/restart-test.mjs`。

## 未覆盖 / 已知边界

- 未在真实 Windows 资源管理器 / Finder 上实测挂载写入；协议层已实现 LOCK/PROPPATCH，但 Windows 默认限制明文 HTTP 下使用 Basic Auth（需 HTTPS 反代或调整策略）。
- 未接真实 Nextcloud / 坚果云；已用带路径前缀的 baseUrl 回归。
- LOCK 仅发放令牌、不强制写入锁；PROPPATCH 返回 200 但不持久化自定义属性。
- 单一账号、全节点读写，无按目录授权；无配额、无限流、无断点续传。
- ZIP 不支持 ZIP64（> 4 GB 损坏）；PROPFIND Depth: infinity 超过 20000 项会截断。
- 浏览器下载到本地磁盘的入口已移除（本机面板现在是节点存储）；文件仍可双击预览，或通过 `/api/download` 直接取。
- 桌面预览构建从仓库源码启动服务（依赖 PATH 中的 `node`），不是完全独立安装包；后续可把 `node.exe` + `server/` + `public/` 作为 Tauri 资源打包。
- 「本机文件」以 Node 进程权限读写本机，仅在桌面端或回环访问时开放；桌面节点默认只监听 `127.0.0.1`，其他机器要反向连接它需在设置里切到局域网，并应更换默认密码。
- `/files/` 全机通道默认关闭；开启后拥有节点账号的客户端可读写整台电脑，请仅对可信节点开启。
- 桌面窗口默认 1120×720，并按显示器工作区兜底（过大屏幕不会超出）；顶栏/操作栏/任务栏固定高度，中间双栏内部滚动；窗口过小时任务栏不会被压扁。
- 桌面窗口关闭即停止服务；未做托盘常驻与单实例锁。
- 开机自启/自启最小化已实现，但验收没有真正写入本机登录启动项；存储目录暂为手填路径，未接原生选择器。
- 节点密码明文存于当前用户配置文件中；成员密码以 scrypt 哈希存储；远端密码不落盘。
- 成员仅能访问 `/dav` 共享存储与授权目录，不能使用控制台；共享存储对所有有效账号开放（受只读约束），敏感文件不要放入共享存储。
- 控制台仍只有所有者一个角色；如需多个管理员，需要再做角色/会话体系。

## 证据截图

- 以下截图为本地验收留存，未随公开仓库上传（`.gitignore` 排除 `docs/*.png`）。
- `docs/shot-e2e-1-local.png`：本机面板自动连上内置 DAV，左下角显示 `WebDAV http://…/dav/`
- `docs/shot-e2e-2-two-nodes.png`：A 的本机存储 + 已连接的远端节点 B
- `docs/shot-e2e-3-error.png`：远端不存在路径的错误态
- `docs/shot-e2e-4-final.png`：双向复制、目录复制后的最终状态
- `docs/shot-desktop-window.png`：Tauri 真窗口（标题 `davx · 文件传输`，左侧本机 DAV、右侧第二台节点）
- `docs/shot-desktop-settings.png`：桌面端设置页（深色主题、传输分区）
- `docs/shot-settings-light.png`：网页节点设置页（浅色主题）
- `docs/shot-desktop-preview.png`：正式预览实例（本机文件主目录、中间 →/← 发送/接收箭头、无底部操作栏、底部任务面板）
- `docs/shot-desktop-fs.png`：桌面端本机文件模式打开任意目录
- `docs/shot-e2e-1-fs.png`：网页节点切到本机文件模式（回环可用）
- `docs/shot-e2e-2-remote-files.png`：远端页切到「远端文件」浏览对方整机磁盘
- `docs/shot-settings-members.png`：成员账户列表（每行编辑/删除，多成员各自授权目录/只读）
- `docs/shot-desktop-webview.png`：桌面 WebView 内容（桌面 → 第二台节点直传后的两侧列表）
