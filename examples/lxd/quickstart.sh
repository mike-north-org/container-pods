#!/usr/bin/env bash
set -euo pipefail
LXD_SOCKET="$LXD_EXAMPLE_SOCKET" lxc --force-local --project default image copy ubuntu-minimal:24.04 local: --alias "$LXD_EXAMPLE_IMAGE"
node --experimental-strip-types examples/lxd.ts
