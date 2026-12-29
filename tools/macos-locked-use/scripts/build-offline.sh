#!/usr/bin/env bash
set -euo pipefail

# Offline local build helper for macOS feasibility verification only.
# Security boundary:
# - Compiles artifacts strictly inside tools/macos-locked-use/build/.
# - Never installs plugins into system directories.
# - Never modifies macOS authorizationdb and never invokes privilege escalation.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "build-offline.sh must run on macOS (Darwin)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BUILD_DIR="${ROOT_DIR}/build"
GUARD_SRC="${ROOT_DIR}/guard/LocalInputGuard.swift"
GUARD_OUT="${BUILD_DIR}/localmcp-input-guard"
PLUGIN_SRC="${ROOT_DIR}/plugin/LocalMcpAuthPlugin.c"
PLUGIN_PLIST="${ROOT_DIR}/plugin/Info.plist"
PLUGIN_BUNDLE="${BUILD_DIR}/LocalMcpLockedUseAuthorizationPlugin.bundle"
PLUGIN_BIN="${PLUGIN_BUNDLE}/Contents/MacOS/LocalMcpLockedUseAuthorizationPlugin"

mkdir -p "${BUILD_DIR}" "${PLUGIN_BUNDLE}/Contents/MacOS"

echo "[1/2] Building defensive LocalInputGuard (Swift)..."
swiftc -O -framework AppKit -framework CoreGraphics -framework IOKit \
  "${GUARD_SRC}" -o "${GUARD_OUT}"

echo "[2/2] Building fail-closed AuthorizationPlugin ABI prototype (C)..."
clang -Wall -Wextra -Werror -bundle -framework Security -framework CoreFoundation \
  "${PLUGIN_SRC}" -o "${PLUGIN_BIN}"
cp "${PLUGIN_PLIST}" "${PLUGIN_BUNDLE}/Contents/Info.plist"

echo "Offline build complete:"
echo "  Guard binary: ${GUARD_OUT}"
echo "  Fail-closed plugin bundle (uninstalled): ${PLUGIN_BUNDLE}"
