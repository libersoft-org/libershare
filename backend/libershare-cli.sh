#!/bin/sh

# Peer addresses are kept from the path conversion of Git Bash on Windows; see makenet.sh.
unset MSYS_NO_PATHCONV
export MSYS2_ARG_CONV_EXCL='/ip4;/ip6;/dns'
bun run "$(dirname "$0")/../cli/libershare-cli.ts" "$@"
