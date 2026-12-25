#!/usr/bin/env bash
set -euo pipefail
git clone --branch v0.1.0 https://github.com/mike-north-org/container-pods.git container-pods
cd container-pods
npm ci
npm run build
LXD_SOCKET="$LXD_EXAMPLE_SOCKET" lxc --force-local --project default image copy ubuntu-minimal:24.04 local: --alias "$LXD_EXAMPLE_IMAGE"
node --experimental-strip-types examples/lxd.ts
