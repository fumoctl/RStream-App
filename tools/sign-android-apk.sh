#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <input-unsigned.apk> <output-signed.apk>" >&2
  exit 1
fi

in_apk="$1"
out_apk="$2"
[ -f "$in_apk" ] || { echo "Input APK not found: $in_apk" >&2; exit 1; }

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
bt_dir=""
if [ -n "$sdk" ] && [ -d "$sdk/build-tools" ]; then
  bt_dir="$(find "$sdk/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
fi

zipalign="${ZIPALIGN:-${bt_dir:+$bt_dir/zipalign}}"
zipalign="${zipalign:-$(command -v zipalign || true)}"
apksigner="${APKSIGNER:-${bt_dir:+$bt_dir/apksigner}}"
apksigner="${apksigner:-$(command -v apksigner || true)}"

[ -n "$zipalign" ] && [ -x "$zipalign" ] || { echo "zipalign not found" >&2; exit 1; }
[ -n "$apksigner" ] && [ -x "$apksigner" ] || { echo "apksigner not found" >&2; exit 1; }
apksigner="$(readlink -f "$apksigner")"

umask 077
work_dir="$(mktemp -d)"
chmod 0700 "$work_dir"
trap 'rm -rf "$work_dir"' EXIT

local_env="${XDG_CONFIG_HOME:-$HOME/.config}/rstream/android-release.env"
if [ -z "${ANDROID_KEYSTORE_BASE64:-}" ] && [ -z "${ANDROID_KEYSTORE_PATH:-}" ] \
  && [ "${RSTREAM_EPHEMERAL_SIGN:-0}" != "1" ] && [ -f "$local_env" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$local_env"
  set +a
fi

keystore="$work_dir/release.jks"
if [ -n "${ANDROID_KEYSTORE_BASE64:-}" ]; then
  printf '%s' "$ANDROID_KEYSTORE_BASE64" | tr -d '[:space:]' | base64 -d > "$keystore"
  ks_pass="${ANDROID_KEYSTORE_PASSWORD:?ANDROID_KEYSTORE_PASSWORD is required when ANDROID_KEYSTORE_BASE64 is set}"
  key_alias="${ANDROID_KEY_ALIAS:?ANDROID_KEY_ALIAS is required when ANDROID_KEYSTORE_BASE64 is set}"
  key_pass="${ANDROID_KEY_PASSWORD:-$ks_pass}"
elif [ -n "${ANDROID_KEYSTORE_PATH:-}" ]; then
  [ -f "$ANDROID_KEYSTORE_PATH" ] || { echo "ANDROID_KEYSTORE_PATH not found: $ANDROID_KEYSTORE_PATH" >&2; exit 1; }
  cp "$ANDROID_KEYSTORE_PATH" "$keystore"
  ks_pass="${ANDROID_KEYSTORE_PASSWORD:?ANDROID_KEYSTORE_PASSWORD is required}"
  key_alias="${ANDROID_KEY_ALIAS:?ANDROID_KEY_ALIAS is required}"
  key_pass="${ANDROID_KEY_PASSWORD:-$ks_pass}"
elif [ "${RSTREAM_REQUIRE_RELEASE_KEY:-0}" = "1" ]; then
  echo "Release signing keystore required (set ANDROID_KEYSTORE_BASE64 or ANDROID_KEYSTORE_PATH)" >&2
  exit 1
else
  echo "Warning: signing APK with ephemeral key (set ANDROID_KEYSTORE_BASE64 or ANDROID_KEYSTORE_PATH for updatable builds)" >&2
  ks_pass="rstream-release-ephemeral"
  key_alias="rstream"
  key_pass="$ks_pass"
  RSTREAM_KS_PASS="$ks_pass" RSTREAM_KEY_PASS="$key_pass" \
    keytool -genkeypair -noprompt \
      -keystore "$keystore" \
      -storetype PKCS12 \
      -storepass:env RSTREAM_KS_PASS \
      -keypass:env RSTREAM_KEY_PASS \
      -alias "$key_alias" \
      -keyalg RSA -keysize 2048 -validity 10000 \
      -dname "CN=RStream,O=RStream,C=US" >/dev/null 2>&1
fi
chmod 0600 "$keystore"

aligned_apk="$work_dir/app-aligned.apk"
"$zipalign" -P 16 -f 4 "$in_apk" "$aligned_apk"

mkdir -p "$(dirname "$out_apk")"
RSTREAM_KS_PASS="$ks_pass" RSTREAM_KEY_PASS="$key_pass" \
  "$apksigner" sign \
    --ks "$keystore" \
    --ks-key-alias "$key_alias" \
    --ks-pass env:RSTREAM_KS_PASS \
    --key-pass env:RSTREAM_KEY_PASS \
    --out "$out_apk" \
    "$aligned_apk"

"$apksigner" verify --verbose "$out_apk" >/dev/null
"$zipalign" -c -P 16 4 "$out_apk"
chmod 0644 "$out_apk"
echo "Built signed 16KB-aligned Universal Android APK: $out_apk"
