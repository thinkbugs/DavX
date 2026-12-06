#!/bin/bash
# Downloads the Node.js 18.20.4 runtime used by the embedded local server.
set -e
cd "$(dirname "$0")"
VER=18.20.4
CACHE=build-cache
ZIP="$CACHE/nodejs-mobile-v$VER-android.zip"
DIR="$CACHE/nodejs-mobile"
URL="https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v$VER/nodejs-mobile-v$VER-android.zip"

if [ -f "$DIR/bin/arm64-v8a/libnode.so" ]; then
  echo "nodejs-mobile runtime already present: $DIR"
  exit 0
fi
mkdir -p "$CACHE"
if [ ! -f "$ZIP" ]; then
  echo "downloading $URL"
  curl -L --fail --max-time 600 -o "$ZIP" "$URL"
fi
rm -rf "$DIR"
mkdir -p "$DIR"
unzip -q -o "$ZIP" -d "$DIR"
echo "nodejs-mobile runtime ready: $DIR"
