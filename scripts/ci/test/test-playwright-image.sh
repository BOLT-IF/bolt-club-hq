#!/usr/bin/env bash
# The container supplies the browser revisions required by the locked Playwright CLI.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
ROOT="$HERE/../../.."
version="$(jq -er '.packages["node_modules/playwright"].version' "$ROOT/package-lock.json")"
image="mcr.microsoft.com/playwright:v${version}-noble"

echo "Playwright browser image"
expect_status "CI uses the locked browser version ($version)" 0 -- \
  grep -Fxq "    container: $image" "$ROOT/.github/workflows/ci.yml"
finish
