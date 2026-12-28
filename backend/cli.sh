#!/bin/sh

# See makelish.sh.
program="$(dirname "$0")/../cli/cli.ts"
command -v cygpath >/dev/null && program="$(cygpath -m "$program")"
bun run "$program" "$@"
