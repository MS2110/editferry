#!/usr/bin/env bash
set -euo pipefail

case "$#:${1:-}" in
  0:) tools_dir=$(cd "$(dirname "$0")/.." && pwd)/.mobile-tools ;;
  2:--backend-only|2:--postgrest-only) tools_dir=$2 ;;
  *) echo 'Usage: install-tools.sh [--backend-only DIRECTORY | --postgrest-only DIRECTORY]' >&2; exit 2 ;;
esac
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64)
    driver=uiautomator2@10.7.1
    auth_file=auth-v2.198.0-amd64.tar.xz
    auth_sha=4abe9134d7615faa9149cab514acada8e7133cd69d2ccd96fdcef0d795c05171
    rest_file=postgrest-v16.6-linux-static-x86-64.tar.xz
    rest_sha=335ea29f00145705fb569b1268b9c8e53d062f8f6f9188192e92ea3781d2dca1
    ;;
  Darwin/arm64)
    driver=xcuitest@13.9.1
    auth_file=auth-v2.198.0-darwin-arm64.tar.gz
    auth_sha=c28c3d67476cf1a76b0bff40fe8b839cbb8a68cc81d7b135a18c1081de3c6ba8
    rest_file=postgrest-v16.6-macos-aarch64.tar.xz
    rest_sha=8cde0b4272939cf2f7c8e081068a41e9da4335bfd1d7c94716772a4ee4b324d4
    ;;
  *) echo 'The pinned test binaries are available for Linux x86_64 and Apple silicon macOS.' >&2; exit 1 ;;
esac

mkdir -p "$tools_dir"
download_dir=$(mktemp -d)
trap 'rm -rf "$download_dir"' EXIT
download() {
  local url=$1 file=$2 sha=$3
  curl --fail --silent --show-error --location --retry 2 -o "$download_dir/$file" "$url/$file"
  (cd "$download_dir" && printf '%s  %s\n' "$sha" "$file" | shasum -a 256 -c -)
  case "$file" in
    *.zip) unzip -oq "$download_dir/$file" -d "$tools_dir" ;;
    *) tar -xf "$download_dir/$file" -C "$tools_dir" ;;
  esac
}
download https://github.com/PostgREST/postgrest/releases/download/v16.6 "$rest_file" "$rest_sha"
if [[ ${1:-} == --postgrest-only ]]; then
  test -x "$tools_dir/postgrest"
  exit 0
fi
download https://github.com/supabase/auth/releases/download/v2.198.0 "$auth_file" "$auth_sha"
if [[ ${1:-} == --backend-only ]]; then
  test -x "$tools_dir/auth"
  test -x "$tools_dir/postgrest"
  exit 0
fi
if [[ "$driver" == xcuitest@* ]]; then
  # This is the WebDriverAgent version bundled with XCUITest driver 13.9.1.
  download 'https://github.com/appium/appium-ios/releases/download/appium-webdriveragent%4017.2.1' \
    'WebDriverAgentRunner-Build-Sim-arm64.zip' \
    '712d805b3264bc16e983b02ec311ce018eca46bc09fed2cd5c0dd320b5ed76db'
  test -x "$tools_dir/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner"
fi

npm install --prefix "$tools_dir" --no-save --no-package-lock --no-audit --no-fund appium@4.1.0
appium="$tools_dir/node_modules/.bin/appium"
export APPIUM_HOME="$tools_dir/appium"
"$appium" driver uninstall "${driver%@*}" 2>/dev/null || true
"$appium" driver install "$driver"
