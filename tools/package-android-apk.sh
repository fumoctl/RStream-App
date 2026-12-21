#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="${RSTREAM_VERSION:-$(git -C "$root" describe --tags --exact-match 2>/dev/null || echo "v0.1.0")}"
semver="${version#v}"
dist_dir="$root/dist"

mkdir -p "$dist_dir"

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:?ANDROID_HOME or ANDROID_SDK_ROOT must be set}}"
ndk="${ANDROID_NDK_HOME:-$(ls -1d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -n 1)}"
[ -n "$ndk" ] && [ -d "$ndk" ] || { echo "ANDROID_NDK_HOME not found under $sdk/ndk" >&2; exit 1; }
export ANDROID_NDK_HOME="$ndk"

ndk_bin=""
for cand in "$ndk"/toolchains/llvm/prebuilt/*/bin; do
  if [ -d "$cand" ]; then
    ndk_bin="$cand"
    break
  fi
done
[ -n "$ndk_bin" ] || { echo "NDK llvm bin not found under $ndk" >&2; exit 1; }

export CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER="$ndk_bin/x86_64-linux-android26-clang"
export CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384"
export CC_x86_64_linux_android="$ndk_bin/x86_64-linux-android26-clang"
export CXX_x86_64_linux_android="$ndk_bin/x86_64-linux-android26-clang++"
export AR_x86_64_linux_android="$ndk_bin/llvm-ar"

export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ndk_bin/aarch64-linux-android26-clang"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-C link-arg=-Wl,-z,max-page-size=16384"
export CC_aarch64_linux_android="$ndk_bin/aarch64-linux-android26-clang"
export CXX_aarch64_linux_android="$ndk_bin/aarch64-linux-android26-clang++"
export AR_aarch64_linux_android="$ndk_bin/llvm-ar"

bt_dir="$(ls -1d "$sdk"/build-tools/* | sort -V | tail -n 1)"
zipalign="$bt_dir/zipalign"
apksigner="$bt_dir/apksigner"
[ -x "$zipalign" ] || { echo "zipalign not found at $zipalign" >&2; exit 1; }
[ -x "$apksigner" ] || { echo "apksigner not found at $apksigner" >&2; exit 1; }

mpv_dir="${RSTREAM_MPV_ANDROID_DIR:-$root/vendor/mpv-android}"
if [ ! -f "$mpv_dir/arm64-v8a/libmpv.so" ] || [ ! -f "$mpv_dir/x86_64/libmpv.so" ]; then
  "$root/tools/fetch-mpv-android.sh"
fi
export RSTREAM_MPV_ANDROID_DIR="$mpv_dir"

rclone_dir="${RSTREAM_LIBRCLONE_VENDOR_DIR:-$root/vendor/librclone}"
if [ ! -f "$rclone_dir/android-arm64-v8a/librclone.so" ] || [ ! -f "$rclone_dir/android-x86_64/librclone.so" ]; then
  "$root/tools/build-goengine.sh" android
fi
export RSTREAM_LIBRCLONE_VENDOR_DIR="$rclone_dir"

gradle_root="$root/apps/rstream/gen/android"
mkdir -p "$gradle_root/app/src/main/assets"
cp "$root/LICENSE" "$root/THIRD_PARTY_LICENSES.md" "$gradle_root/app/src/main/assets/"
chmod +x "$gradle_root/gradlew"

pushd "$root/apps/rstream" >/dev/null
cargo tauri android build --apk --target aarch64 --target x86_64 --ci
popd >/dev/null

unsigned_apk="$(find "$gradle_root/app/build/outputs/apk" -type f -name '*universal*release*.apk' | head -n 1)"
if [ -z "$unsigned_apk" ]; then
  unsigned_apk="$(find "$gradle_root/app/build/outputs/apk" -type f -name '*.apk' | head -n 1)"
fi
[ -n "$unsigned_apk" ] && [ -f "$unsigned_apk" ] || { echo "No release APK produced under $gradle_root" >&2; exit 1; }

# Verify Universal APK bundles both 64-bit ABIs + librstream_lib + libmpv + librclone + cacert.pem + licenses.
apk_contents="$(unzip -l "$unsigned_apk")"
for abi in arm64-v8a x86_64; do
  for lib in librstream_lib.so libmpv.so librclone.so; do
    if ! grep -q "lib/${abi}/${lib}" <<<"$apk_contents"; then
      echo "Universal APK check failed: missing lib/${abi}/${lib}" >&2
      exit 1
    fi
  done
done
grep -q "assets/cacert.pem" <<<"$apk_contents" || { echo "Universal APK missing assets/cacert.pem" >&2; exit 1; }
grep -q "assets/LICENSE" <<<"$apk_contents" || { echo "Universal APK missing assets/LICENSE" >&2; exit 1; }
grep -q "assets/THIRD_PARTY_LICENSES.md" <<<"$apk_contents" || { echo "Universal APK missing assets/THIRD_PARTY_LICENSES.md" >&2; exit 1; }

out_apk="${RSTREAM_OUT_APK:-$dist_dir/RStream-${version}-universal.apk}"
ZIPALIGN="$zipalign" APKSIGNER="$apksigner" "$root/tools/sign-android-apk.sh" "$unsigned_apk" "$out_apk"
