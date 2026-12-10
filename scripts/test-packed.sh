#!/usr/bin/env bash
# Test the packed SDK or run a local benchmark. The selected revision defaults to the current commit.
set -euo pipefail

benchmark=()
live=(tests/live/run.js)
packed_benchmark=false
if [[ ${1:-} == --benchmark ]]; then
  benchmark=(tests/performance/run.js)
  shift
  if [[ ${1:-} == --startup ]]; then
    benchmark=(tests/performance/startup.js)
    shift
  elif [[ ${1:-} == --permission ]]; then
    benchmark=(tests/performance/startup.js --permission)
    shift
  elif [[ ${1:-} == --upload-profile ]]; then
    benchmark+=(--upload-profile)
    shift
  elif [[ ${1:-} == --desktop ]]; then
    benchmark+=(--desktop)
    shift
  elif [[ ${1:-} == --responsiveness ]]; then
    benchmark=(tests/performance/responsiveness.js)
    packed_benchmark=true
    shift
  fi
elif [[ ${1:-} == --shell-update || ${1:-} == --upgrade || ${1:-} == --task-scale || ${1:-} == --mobile-browser || ${1:-} == --mobile-renewal || ${1:-} == --mobile-outage ]]; then
  live+=("$1")
  shift
fi
if (( $# > 1 )); then
  echo 'Usage: test-packed.sh [--shell-update | --upgrade | --task-scale | --mobile-browser | --mobile-renewal | --mobile-outage | --benchmark [--startup | --permission | --upload-profile | --desktop | --responsiveness]] [commit-or-tag]' >&2
  exit 2
fi
root=$(git rev-parse --show-toplevel)
revision=$(git -C "$root" rev-parse --verify "${1:-HEAD}^{commit}")
node -e 'if (Number(process.versions.node.split(".")[0]) < 24) { console.error("Use Node 24 or later for the local pilot tests."); process.exit(1) }'
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
# Keep existing test installations usable. A fresh machine only needs the public binaries.
auth_bin=${EDITFERRY_AUTH_BIN:-$(command -v auth || true)}
rest_bin=${EDITFERRY_POSTGREST_BIN:-$(command -v postgrest || true)}
if [[ -n "${benchmark[0]:-}" && -z "$rest_bin" ]]; then
  bash "$root/tests/live/mobile/install-tools.sh" --postgrest-only "$scratch/backend" >&2
elif [[ -z "${benchmark[0]:-}" && ( -z "$auth_bin" || -z "$rest_bin" ) ]]; then
  bash "$root/tests/live/mobile/install-tools.sh" --backend-only "$scratch/backend" >&2
fi
export EDITFERRY_AUTH_BIN=${auth_bin:-$scratch/backend/auth}
export EDITFERRY_POSTGREST_BIN=${rest_bin:-$scratch/backend/postgrest}
git clone --quiet --no-checkout --local "$root" "$scratch/checkout"
cd "$scratch/checkout"
git -c advice.detachedHead=false checkout --quiet --detach "$revision"
npm ci --no-audit --no-fund >&2
npm ci --prefix tests/live --no-audit --no-fund >&2
if [[ ${benchmark[1]:-} == --desktop ]]; then
  npm ci --prefix examples/desktop --no-audit --no-fund >&2
elif [[ -z "${EDITFERRY_CHROMIUM:-}" ]]; then
  # A disposable checkout must never prune another project's installed browsers.
  export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/editferry/browsers}"
  PLAYWRIGHT_SKIP_BROWSER_GC=1 ./node_modules/.bin/playwright-core install --only-shell chromium >&2
fi

if [[ -n "${benchmark[0]:-}" && "$packed_benchmark" == false ]]; then
  node "${benchmark[@]}"
  exit
fi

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
if [[ "$packed_benchmark" == true ]]; then
  node "${benchmark[@]}"
  exit
fi
if [[ ${live[1]:-} == --shell-update || ${live[1]:-} == --task-scale ]]; then
  node "${live[@]}"
  exit
fi
npm test
node --test tests/persistence/run.js
if [[ "${EDITFERRY_TEST_DESKTOP:-}" == 1 ]]; then
  npm ci --prefix examples/desktop --no-audit --no-fund
fi
node "${live[@]}"
