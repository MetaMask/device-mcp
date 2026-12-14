#!/usr/bin/env bash

set -euo pipefail

: "${ANDROID_HELPER_KEYSTORE_B64:?Set the Android helper keystore secret}"
: "${ANDROID_HELPER_KEYSTORE_PASSWORD:?Set the Android helper keystore password secret}"

keystore_b64="$ANDROID_HELPER_KEYSTORE_B64"
keystore_password="$ANDROID_HELPER_KEYSTORE_PASSWORD"
key_alias="${ANDROID_HELPER_KEY_ALIAS:-}"
unset ANDROID_HELPER_KEYSTORE_B64 ANDROID_HELPER_KEYSTORE_PASSWORD ANDROID_HELPER_KEY_ALIAS

yarn build

# Use the hosted runner's Android SDK and JDK instead of external setup actions.
sdkmanager="${ANDROID_SDK_ROOT:?Android SDK is required}/cmdline-tools/latest/bin/sdkmanager"
yes | "$sdkmanager" --licenses > /dev/null 2>&1 || true
"$sdkmanager" 'platforms;android-36' 'build-tools;36.0.0' > /dev/null

keystore="$(mktemp "${RUNNER_TEMP:?}/device-mcp-helper.XXXXXX")"
trap 'rm -f "$keystore"' EXIT
printf '%s' "$keystore_b64" | base64 --decode > "$keystore"

jdk_home="${JAVA_HOME_17_X64:?JDK 17 is required}"
JAVA_HOME="$jdk_home" PATH="$jdk_home/bin:$PATH" \
  DEVICE_MCP_HELPER_KEYSTORE="$keystore" \
  DEVICE_MCP_HELPER_KEYSTORE_PASSWORD="$keystore_password" \
  DEVICE_MCP_HELPER_KEY_ALIAS="$key_alias" \
  ./scripts/build-android-helper.sh "$(node -p "require('./package.json').version")" dist/android
