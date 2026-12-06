# DavX Android（手机节点）

内置 Node + 现有 DavX 服务与移动端双栏 UI，手机本身就是一个 WebDAV 节点。

## 已实现

- 手机作为 davx 节点：内置 nodejs-mobile 18.20.4 + 现有 server/public，UI 由本机 127.0.0.1 的 Node 提供。
- 移动端单栏布局：本机/远端切换、底部发送/接收箭头、上传（系统文件选择器）、设置全屏。
- 手机存储全盘访问（MANAGE_EXTERNAL_STORAGE，侧载 APK），本机面板可直接浏览 `/storage/emulated/0`。
- 前台服务常驻：切后台/锁屏后节点与传输继续，通知栏可“停止”。
- 关闭窗口/返回键只是退到后台；节点持续运行。
- 更新：Android 首版手动更新；设置 → 关于不会下载 Windows 安装包。

## 安装

安装 `dist/DavX-<version>-android-arm64.apk`（允许未知来源），首次启动：

1. 授予“所有文件访问”权限（用于手机存储面板）；
2. 允许通知（前台服务常驻）；
3. 等待 2–5 秒 Node 启动，进入界面。

## 让 PC 访问手机节点

手机默认只监听 `127.0.0.1`（仅手机内 UI）。要在 PC 上访问：

1. 设置 → 网络：监听地址选「局域网 (0.0.0.0)」，端口改为「固定」（例如 8787）；
2. 设置 → 账户：设置强密码；
3. 修改后从通知栏点「停止」，再重新打开 DavX；
4. PC 浏览器/DAV 客户端连接 `http://<手机IP>:8787/dav/`（账号为设置的所有者账号）。

手机的热点/Wi-Fi 与 PC 需在同一局域网；公网暴露请自行配置防火墙/HTTPS。

## 构建

要求：Android SDK build-tools 36 / platform android-36 / NDK 27.1、JDK 17、Node.js、
[nodejs-mobile 18.20.4](https://github.com/nodejs-mobile/nodejs-mobile/releases/tag/v18.20.4) 运行时。

```bash
# 提供 nodejs-mobile 解压目录（含 bin/arm64-v8a/libnode.so），或让它自动下载：
export NODE_MOBILE_DIR=/path/to/nodejs-mobile
bash android/build.sh
# 产物：dist/DavX-<version>-android-arm64.apk
```

构建脚本会在 `C:/temp/davx-android-build` 的 ASCII 临时目录编译（规避中文路径），
签名密钥默认生成在 `android/davx.keystore`（请保留以支持覆盖安装）。

## 限制

- 首版只构建 arm64-v8a（Apple Silicon 模拟器/Intel 模拟器不适用；可在 build.sh 增加 x86_64）。
- 未做自动更新、开机自启（Android 由前台服务+系统自启管理）、Play 商店发布（MANAGE_EXTERNAL_STORAGE 不适合上架）。
- Node 18 与 undici 6；不包含桌面端的 Windows 代理/静默安装更新逻辑。
