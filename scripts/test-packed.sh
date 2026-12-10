#!/usr/bin/env bash
# Test the files an adopter receives. The selected revision defaults to the current commit.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
revision=$(git -C "$root" rev-parse --verify "${1:-HEAD}^{commit}")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
git clone --quiet --no-checkout --local "$root" "$scratch/checkout"
cd "$scratch/checkout"
git -c advice.detachedHead=false checkout --quiet --detach "$revision"
npm ci --no-audit --no-fund
npm ci --prefix tests/live --no-audit --no-fund

archive=$(npm pack --silent --workspace editferry --pack-destination "$scratch")
# Keep the locked dependency tree. Replace its workspace link with the packed files.
test -L node_modules/editferry
unlink node_modules/editferry
mkdir node_modules/editferry
tar -xzf "$scratch/$archive" --strip-components=1 -C node_modules/editferry
mv packages/editferry "$scratch/workspace-source"
node --input-type=module -e "
  import assert from 'node:assert/strict'
  for (const name of ['editferry', 'editferry/testing']) {
    assert.ok(import.meta.resolve(name).includes('/node_modules/editferry/'))
    await import(name)
  }
"
npm test
node --test tests/persistence/run.js
if [[ "${EDITFERRY_TEST_DESKTOP:-}" == 1 ]]; then
  npm ci --prefix examples/desktop --no-audit --no-fund
fi
node tests/live/run.js
