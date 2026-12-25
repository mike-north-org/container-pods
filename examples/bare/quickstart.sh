#!/usr/bin/env bash
set -euo pipefail
git clone --branch v0.1.0 https://github.com/mike-north-org/container-pods.git container-pods
cd container-pods
npm ci
npm run build
node --experimental-strip-types examples/bare.ts
