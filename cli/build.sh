#!/bin/sh
set -e
cd "$(dirname "$0")"

# Parse arguments
BUN_TARGET=""
MODE=""
for arg in "$@"; do
	case "$arg" in
	--target) MODE="target" ;;
	*)
		case "$MODE" in
		target)
			BUN_TARGET="$arg"
			MODE=""
			;;
		*)
			echo "Unknown argument: $arg"
			exit 1
			;;
		esac
		;;
	esac
done
if [ -n "$MODE" ]; then
	echo "--$MODE needs a value"
	exit 1
fi

OUTPUT=build/libershare-cli
case "$BUN_TARGET" in
*windows*) OUTPUT=build/libershare-cli.exe ;;
esac

[ -d "./build/" ] && rm -r build
mkdir -p build

# The tool takes its settings from the command line and the LISH_* variables only. A .env,
# bunfig.toml, package.json or tsconfig.json of the directory it is started in must not reach
# it: the first would send a token kept for something else, the second can name code to run.
set -- --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --no-compile-autoload-package-json --no-compile-autoload-tsconfig
[ -n "$BUN_TARGET" ] && set -- "$@" --target "$BUN_TARGET"
bun build "$@" libershare-cli.ts --outfile "$OUTPUT"

# A binary built for this machine is started once, so a build that cannot run fails here.
[ -n "$BUN_TARGET" ] || "./$OUTPUT" --version
