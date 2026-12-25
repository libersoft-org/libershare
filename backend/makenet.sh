#!/bin/sh

# Git Bash on Windows rewrites an argument that starts with a slash into a path of its own. Peer
# addresses are kept from that here; the path of the program still needs it.
unset MSYS_NO_PATHCONV
export MSYS2_ARG_CONV_EXCL='/ip4;/ip6;/dns'
bun run "$(dirname "$0")/../cli/makenet.ts" "$@"
