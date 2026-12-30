#!/bin/sh

# Git Bash on Windows rewrites an argument that starts with a slash into a path of its own. Peer
# addresses are kept from that here; MSYS_NO_PATHCONV=1 keeps every argument from it.
export MSYS2_ARG_CONV_EXCL="/ip4;/ip6;/dns${MSYS2_ARG_CONV_EXCL:+;$MSYS2_ARG_CONV_EXCL}"
# The rest is as in makelish.sh.
program="$(dirname "$(readlink -f "$0")")/../cli/makenet.ts"
nothing=/dev/null
command -v cygpath >/dev/null && program="$(cygpath -m "$program")" && nothing=NUL
exec bun --no-env-file --config=$nothing run "$program" "$@"
