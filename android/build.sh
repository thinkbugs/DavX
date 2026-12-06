#!/bin/bash
# Builds the DavX Android APK (arm64) with the bundled Node server.
# Requirements: Android SDK build-tools 36 + platform android-36 + NDK 27.1,
# JDK 17, and the nodejs-mobile 18.20.4 runtime (NODE_MOBILE_DIR or fetch).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
STAGE="${DAVX_ANDROID_BUILD:-/c/temp/davx-android-build}"
SDK="${ANDROID_SDK_ROOT:-/c/Android/sdk}"
BT="$SDK/build-tools/36.0.0"
AJ="$SDK/platforms/android-36/android.jar"
NDK="${ANDROID_NDK_HOME:-$SDK/ndk/27.1.12297006}"
ABI=arm64-v8a
CXX="$NDK/toolchains/llvm/prebuilt/windows-x86_64/bin/aarch64-linux-android31-clang++.cmd"
SYS="$NDK/toolchains/llvm/prebuilt/windows-x86_64/sysroot/usr/lib/aarch64-linux-android"
JAVA_BIN="$(dirname "$(command -v java)")"
VERSION="$(cd "$ROOT" && node -p "require('./package.json').version")"
VCODE="$(cd "$ROOT" && node -p "require('./package.json').version.split('.').map((n,i)=>i===0?Number(n)*10000:i===1?Number(n)*100:Number(n)).reduce((a,b)=>a+b,0)")"
OUT="$ROOT/dist/DavX-${VERSION}-android-arm64.apk"
KEYSTORE="${DAVX_ANDROID_KEYSTORE:-$HERE/davx.keystore}"
KS_PASS="${DAVX_ANDROID_KEYSTORE_PASS:-davx123456}"
KS_ALIAS="${DAVX_ANDROID_KEY_ALIAS:-davx}"

NODE_MOBILE_DIR="${NODE_MOBILE_DIR:-$HERE/build-cache/nodejs-mobile}"
if [ ! -f "$NODE_MOBILE_DIR/bin/$ABI/libnode.so" ]; then
  bash "$HERE/fetch-nodejs-mobile.sh"
  NODE_MOBILE_DIR="$HERE/build-cache/nodejs-mobile"
fi
if [ ! -f "$NODE_MOBILE_DIR/bin/$ABI/libnode.so" ]; then
  echo "missing $NODE_MOBILE_DIR/bin/$ABI/libnode.so (set NODE_MOBILE_DIR)" >&2
  exit 1
fi

echo "staging to $STAGE"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -r "$HERE/." "$STAGE/"
rm -rf "$STAGE/build-cache" "$STAGE/build" "$STAGE/dist"
cp -r "$NODE_MOBILE_DIR" "$STAGE/nodejs-mobile"
mkdir -p "$STAGE/node-project"
cp "$ROOT/package.json" "$STAGE/node-project/"
cp -r "$ROOT/server" "$ROOT/public" "$ROOT/node_modules" "$STAGE/node-project/"
cp "$HERE/nodejs/main.mjs" "$STAGE/node-project/"

cd "$STAGE"
rm -rf build
mkdir -p build/classes build/dex build/assets/nodejs-project build/jni/lib/$ABI
cp -r node-project/. build/assets/nodejs-project/

"$BT/aapt2.exe" compile --dir res -o build/res.zip
"$BT/aapt2.exe" link -o build/base.apk -I "$AJ" --manifest AndroidManifest.xml \
  -A build/assets -R build/res.zip --auto-add-overlay

"$CXX" -shared -fPIC -O2 -std=c++17 -I "$NODE_MOBILE_DIR/include/node" \
  native/node_runtime.cpp \
  "$NODE_MOBILE_DIR/bin/$ABI/libnode.so" \
  "$SYS/libc++_shared.so" \
  -llog -ldl -lm -Wl,-soname,libnode_runtime.so \
  -o "build/jni/lib/$ABI/libnode_runtime.so"
cp "$NODE_MOBILE_DIR/bin/$ABI/libnode.so" "build/jni/lib/$ABI/"
cp "$SYS/libc++_shared.so" "build/jni/lib/$ABI/"

"$JAVA_BIN/javac" -encoding UTF-8 -source 8 -target 8 -bootclasspath "$AJ" -cp "$AJ" \
  -d build/classes $(find src -name '*.java')
"$BT/d8.bat" --release --min-api 31 --lib "$AJ" --output build/dex $(find build/classes -name '*.class')

cp build/base.apk build/unsigned.apk
"$JAVA_BIN/jar" uf build/unsigned.apk -C build/dex classes.dex
( cd build/jni && "$JAVA_BIN/jar" uf ../unsigned.apk "lib/$ABI/libnode_runtime.so" "lib/$ABI/libnode.so" "lib/$ABI/libc++_shared.so" )
node fix-assets.mjs build/unsigned.apk
"$BT/zipalign.exe" -f 4 build/unsigned.apk build/aligned.apk

if [ ! -f "$KEYSTORE" ]; then
  echo "creating keystore $KEYSTORE"
  "$JAVA_BIN/keytool" -genkeypair -v -keystore "$KEYSTORE" -alias "$KS_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$KS_PASS" -keypass "$KS_PASS" \
    -dname "CN=DavX, OU=DavX, O=DavX, L=Local, ST=Local, C=CN" >/dev/null
fi
mkdir -p "$(dirname "$OUT")"
"$BT/apksigner.bat" sign --ks "$KEYSTORE" --ks-pass "pass:$KS_PASS" --ks-key-alias "$KS_ALIAS" \
  --out "$OUT" build/aligned.apk
echo "built $OUT"
ls -lh "$OUT"
