#!/usr/bin/env bash
set -euo pipefail

# Build unified Go c-shared engine (librclone + anacrolix/torrent) into vendor/librclone/<platform>/
# Usage:
#   ./tools/build-goengine.sh                 # host platform only
#   ./tools/build-goengine.sh android         # Android arm64-v8a + x86_64 (16 KB page-aligned)
#   ./tools/build-goengine.sh windows         # Windows x86_64 (librclone.dll via mingw-w64)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GO_DIR="$ROOT_DIR/goengine"
OUT_ROOT="$ROOT_DIR/vendor/librclone"

build_host() {
  local os arch platform ext
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="x86_64" ;;
    aarch64|arm64) arch="aarch64" ;;
  esac
  case "$os" in
    darwin)
      platform="macos-${arch}"
      ext="dylib"
      ;;
    linux)
      platform="linux-${arch}"
      ext="so"
      ;;
    *)
      echo "Unsupported host OS: $os" >&2
      exit 1
      ;;
  esac
  mkdir -p "$OUT_ROOT/$platform"
  echo "==> Building goengine ($platform/librclone.$ext)..."
  (
    cd "$GO_DIR"
    CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -buildmode=c-shared \
      -o "$OUT_ROOT/$platform/librclone.$ext" .
  )
}

build_android() {
  local ndk="${ANDROID_NDK_HOME:-}"
  if [[ -z "$ndk" || ! -d "$ndk" ]]; then
    echo "ANDROID_NDK_HOME is not set or missing" >&2
    exit 1
  fi
  local bin="$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin"

  mkdir -p "$OUT_ROOT/android-arm64-v8a" "$OUT_ROOT/android-x86_64"

  echo "==> Building goengine for Android arm64-v8a (16 KB page-aligned)..."
  (
    cd "$GO_DIR"
    CGO_ENABLED=1 GOOS=android GOARCH=arm64 \
      CC="$bin/aarch64-linux-android26-clang" \
      CXX="$bin/aarch64-linux-android26-clang++" \
      CGO_LDFLAGS="-Wl,-soname,librclone.so -Wl,-z,max-page-size=16384" \
      go build -trimpath -ldflags="-s -w -checklinkname=0" -buildmode=c-shared \
      -o "$OUT_ROOT/android-arm64-v8a/librclone.so" .
  )

  echo "==> Building goengine for Android x86_64 (16 KB page-aligned)..."
  (
    cd "$GO_DIR"
    CGO_ENABLED=1 GOOS=android GOARCH=amd64 \
      CC="$bin/x86_64-linux-android26-clang" \
      CXX="$bin/x86_64-linux-android26-clang++" \
      CGO_LDFLAGS="-Wl,-soname,librclone.so -Wl,-z,max-page-size=16384" \
      go build -trimpath -ldflags="-s -w -checklinkname=0" -buildmode=c-shared \
      -o "$OUT_ROOT/android-x86_64/librclone.so" .
  )
}

build_windows() {
  mkdir -p "$OUT_ROOT/windows-x86_64"
  echo "==> Building goengine for Windows x86_64 (librclone.dll)..."
  (
    cd "$GO_DIR"
    CGO_ENABLED=1 GOOS=windows GOARCH=amd64 \
      CC="x86_64-w64-mingw32-gcc" \
      CXX="x86_64-w64-mingw32-g++" \
      go build -trimpath -ldflags="-s -w" -buildmode=c-shared \
      -o "$OUT_ROOT/windows-x86_64/librclone.dll" .
  )
}

case "${1:-host}" in
  host) build_host ;;
  android) build_android ;;
  windows) build_windows ;;
  all)
    build_host
    build_android
    build_windows
    ;;
  *)
    echo "Usage: $0 [host|android|windows|all]" >&2
    exit 1
    ;;
esac
