#!/bin/sh

# Peer addresses are kept from the path conversion of Git Bash on Windows; see makenet.sh.
export MSYS2_ARG_CONV_EXCL="/ip4;/ip6;/dns${MSYS2_ARG_CONV_EXCL:+;$MSYS2_ARG_CONV_EXCL}"
program="$(dirname "$(readlink -f "$0")")/../cli/libershare-cli.ts"
nothing=/dev/null
command -v cygpath >/dev/null && program="$(cygpath -m "$program")" && nothing=NUL
# Neither the .env nor the bunfig.toml of the current directory reaches the tool; see cli/build.sh.
exec bun --no-env-file --config=$nothing run "$program" "$@"
