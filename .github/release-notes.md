## 本版重点（0.3.2）

- **新增 macOS 客户端（Apple Silicon）**：`DavX-<version>-macos-arm64.dmg`。
- Windows 继续提供 **NSIS 安装包** `DavX-<version>-setup.exe`（当前用户安装、无需管理员）。
- 可见品牌统一为 **DavX**；系统托盘、关闭隐藏、后台传输与通知保持。
- 安装后 Windows 通知显示 **DavX**（开发/便携运行才会显示 Windows PowerShell）。
- 平台化打包：Windows 与 macOS 使用独立 Tauri 配置；macOS 资源内置 arm64 Node 与 server。

## Android 安装（arm64）

下载 `DavX-<version>-android-arm64.apk`，允许未知来源安装（Android 12+）。首次启动授予“所有文件访问”和通知权限；手机本身作为 davx 节点，内置 Node 服务与移动端单栏 UI。Android 首版手动更新。

## Windows 安装

下载 `DavX-<version>-setup.exe`，双击安装（默认当前用户，无需管理员），从开始菜单/桌面启动。数据在 `%LOCALAPPDATA%\com.davx.desktop`，覆盖安装不丢失。

## macOS 安装（Apple Silicon）

下载 `DavX-<version>-macos-arm64.dmg`，打开后把 DavX 拖到 Applications。未做 Apple 签名/公证，首次如被 Gatekeeper 拦截请右键“打开”，或：

```bash
xattr -dr com.apple.quarantine /Applications/DavX.app
```

数据在 `~/Library/Application Support/com.davx.desktop`。

## 更新

- **Windows**：后台通过 GitHub API 下载安装包，SHA-256 校验，下次启动静默安装（自动使用系统代理）。
- **macOS 首版**：手动更新，设置 → 关于 会提示下载新版 DMG；不会下载 Windows 安装包。
- 每次发布附 `latest.json`（Windows 安装包版本 / 地址 / SHA-256）。

> 安装包未做代码签名：Windows SmartScreen 可能提示“未知发布者”，macOS 可能提示未验证的开发者。
