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
