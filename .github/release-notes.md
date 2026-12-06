## 本版重点（0.3.0）

- 可见品牌统一为 **DavX**（窗口、托盘、关于、发布名），内部标识保持兼容，设置与自动更新不中断。
- 新增系统托盘：显示/隐藏主窗口、实时传输状态、退出；传输完成/失败可弹通知。
- 关闭窗口改为隐藏到托盘，Node 与传输继续，便于长期后台运行和远程访问。
- 开机自启可在登录后直接隐藏到托盘，后台常驻（登录自启方式，不是 Windows 服务）。
- 资产包含 `win64` 完整便携包（含 node.exe）与更小的 `update` 更新包；客户端自动使用更新包，首次安装请下载完整包。

## DavX 便携版

解压 `DavX-<version>-win64.zip`，双击 `davx-desktop.exe` 即可运行，无需安装 Node.js。

- 数据（配置、账号、传输记录、更新缓存）保存在 `%LOCALAPPDATA%\com.davx.desktop`；
- 内置 WebDAV：`http://<本机IP>:<端口>/dav/`，可被 Explorer / Finder / Cyberduck 等挂载；
- 设置 → 关于 → 检查更新：新版本在后台静默下载，下次启动客户端时自动替换并重启。

## 更新机制

1. 客户端启动 6 秒后及每 6 小时请求 `https://github.com/thinkbugs/DavX/releases/latest/download/latest.json`；
2. 发现更高版本时下载 ZIP，按清单中的 SHA-256 校验，写入待安装文件；
3. 下次启动时桌面壳校验哈希、解压覆盖程序目录，并自动启动新版本；程序目录需可写（便携版默认满足）。

如果程序装在只读目录（如 `C:\Program Files`），自动安装会被跳过，可改用便携版或手动替换。

## 校验

每次发布附 `latest.json`（版本 / 下载地址 / SHA-256）。下载后可自行校验：

```powershell
Get-FileHash .\DavX-*-win64.zip -Algorithm SHA256
```

> 构建产物未做代码签名，Windows SmartScreen 可能提示“未知发布者”，选择“仍要运行”即可。
