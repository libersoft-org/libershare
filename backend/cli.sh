#!/bin/sh

# See makelish.sh.
program="$(dirname "$(readlink -f "$0")")/../cli/cli.ts"
nothing=/dev/null
command -v cygpath >/dev/null && program="$(cygpath -m "$program")" && nothing=NUL
exec bun --no-env-file --config=$nothing run "$program" "$@"
