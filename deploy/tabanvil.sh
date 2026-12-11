#!/bin/sh
set -eu

# Resolve each link relative to its own directory, including Homebrew's bin link.
launcher=$0
while [ -L "$launcher" ]; do
  target=$(readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$(dirname "$launcher")/$target ;;
  esac
done
base=$(CDPATH= cd -P "$(dirname "$launcher")/.." && pwd)
exec "$base/lib/node" "$base/app/cli.cjs" "$@"
