#!/bin/sh
# Puts libmpv and every library it needs that macOS does not have into OUTDIR/bundle: the folder the
# package takes the player's libraries from. All of them come from the build (build-unix.sh macos); a
# library from anywhere else stops the script. Each one looks for the others beside itself, so the folder
# works wherever it is installed, and is signed ad hoc again: changing a library breaks its signature and
# Apple silicon loads no unsigned code. LICENSES.txt names the licence of each bundled library.
# Usage: bundle-macos.sh OUTDIR [OUTDIR of the other architecture]
set -e
O=$1
P=$O/prefix/lib
B=$O/bundle
mkdir -p "$B"
: > "$B/LICENSES.txt"
ffmpeg_licence=$(grep -m1 '^License:' "$O/ffmpeg-configure.log" | cut -d' ' -f2-)
# The libraries still to take, one name a line; the loop below adds what each of them needs.
list=$O/bundle.list
echo libmpv.2.dylib > "$list"
taken=0
while [ "$taken" -lt "$(wc -l < "$list")" ]; do
	taken=$((taken + 1))
	name=$(head -n "$taken" "$list" | tail -1)
	case "$name" in
	libmpv.*) licence="mpv, built with -Dgpl=false (LGPL-2.1-or-later)" ;;
	libavcodec.* | libavdevice.* | libavfilter.* | libavformat.* | libavutil.* | libswresample.* | libswscale.*) licence="FFmpeg ($ffmpeg_licence)" ;;
	libplacebo.*) licence="libplacebo (LGPL-2.1-or-later)" ;;
	libass.*) licence="libass (ISC)" ;;
	libdav1d.*) licence="dav1d (BSD-2-Clause)" ;;
	libfreetype.*) licence="FreeType (FTL; the library offers FTL OR GPL-2.0-or-later)" ;;
	libharfbuzz.*) licence="HarfBuzz (MIT-Modern-Variant)" ;;
	libfribidi.*) licence="GNU FriBidi (LGPL-2.1-or-later)" ;;
	*)
		echo "$name is needed, but its licence is not listed here"
		exit 1
		;;
	esac
	[ -f "$P/$name" ] || { echo "$name is needed, but the build did not make it"; exit 1; }
	cp -L "$P/$name" "$B/$name"
	chmod u+w "$B/$name"
	install_name_tool -id "@loader_path/$name" "$B/$name"
	for needed in $(otool -L "$P/$name" | tail -n +2 | cut -f2 | cut -d' ' -f1 | grep -v -E '^(/usr/lib/|/System/)'); do
		install_name_tool -change "$needed" "@loader_path/$(basename "$needed")" "$B/$name"
		grep -q -x -F "$(basename "$needed")" "$list" || basename "$needed" >> "$list"
	done
	# The build leaves search paths into its own folders and the compiler's.
	for path in $(otool -l "$B/$name" | grep -A2 'cmd LC_RPATH' | grep ' path ' | tr -s ' ' | cut -d' ' -f3 | grep -v -E '^(/usr/lib/|/System/)'); do
		install_name_tool -delete_rpath "$path" "$B/$name"
	done
	codesign --force -s - "$B/$name" 2> /dev/null || { echo "$name could not be signed"; exit 1; }
	echo "$name: $licence" >> "$B/LICENSES.txt"
done
# Nothing in the bundle may point outside it and the system.
if otool -L "$B"/*.dylib | grep -v ':$' | grep -v -E '^[[:space:]]+(/usr/lib/|/System/|@loader_path/)'; then
	echo "a bundled library still needs one from outside the bundle"
	exit 1
fi
oldest=$(for lib in "$B"/*.dylib; do otool -l "$lib" | grep -A4 'cmd LC_BUILD_VERSION' | grep ' minos ' | tr -s ' ' | cut -d' ' -f3; done | sort -t. -k1,1n -k2,2n | tail -1)
echo "bundle: $(ls "$B"/*.dylib | wc -l | tr -d ' ') libraries, $(du -sh "$B" | cut -f1 | tr -d ' '), for macOS $oldest and newer"
# With the build of the other architecture, bundled by this script before, the two are joined into
# OUTDIR/universal: the libraries of the app that runs on Intel and on Apple silicon.
if [ -n "$2" ]; then
	U=$O/universal
	mkdir -p "$U"
	for lib in "$B"/*.dylib; do
		name=$(basename "$lib")
		lipo -create "$lib" "$2/bundle/$name" -output "$U/$name"
		codesign --force -s - "$U/$name" 2> /dev/null || { echo "$name could not be signed"; exit 1; }
	done
	cp "$B/LICENSES.txt" "$U/"
	echo "universal: $(ls "$U"/*.dylib | wc -l | tr -d ' ') libraries, $(du -sh "$U" | cut -f1 | tr -d ' '), $(lipo -archs "$U/libmpv.2.dylib")"
fi
echo BUNDLE_DONE
