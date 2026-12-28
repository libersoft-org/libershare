#!/bin/sh

# Git Bash on Windows gives Bun a path it can read even when its own conversion is turned off.
program="$(dirname "$0")/../cli/makelish.ts"
command -v cygpath >/dev/null && program="$(cygpath -m "$program")"
bun run "$program" "$@"
