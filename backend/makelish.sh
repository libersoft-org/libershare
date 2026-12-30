#!/bin/sh

# Git Bash on Windows gives Bun a path it can read even when its own conversion is turned off.
program="$(dirname "$(readlink -f "$0")")/../cli/makelish.ts"
nothing=/dev/null
command -v cygpath >/dev/null && program="$(cygpath -m "$program")" && nothing=NUL
# The .env and the bunfig.toml of the current directory belong to something else, and the second can name code to run.
# Bun takes the place of this shell, which would otherwise end with a code of its own after Ctrl+C.
exec bun --no-env-file --config=$nothing run "$program" "$@"
