#!/usr/bin/env bash
set -euo pipefail

: "${PYTHON:?Export PYTHON as the absolute path to Python 3.12 or newer}"
version="${1:?Provide the exact release version}"
"$PYTHON" --version
mkdir release-check
cd release-check
npm init -y
npm install "container-pods@$version"
