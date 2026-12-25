#!/usr/bin/env bash
set -euo pipefail

: "${PYTHON:?Export PYTHON as the absolute path to Python 3.12 or newer}"
version="${1:?Provide the exact release version}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$script_dir/.."
"$PYTHON" --version
directory="$(mktemp -d "${TMPDIR:-/tmp}/container-pods-release.XXXXXXXX")"
printf 'Release verification directory: %s\n' "$directory"
cd "$directory"
npm init -y
npm install "container-pods@$version"
