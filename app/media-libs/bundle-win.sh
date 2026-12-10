#!/bin/sh
# Puts libmpv, FFmpeg and every DLL they need that Windows does not ship into OUTDIR/bundle: the folder the
# installer takes the player's libraries from. LICENSES.txt beside them names the licence of each, and the
# script fails when one of them is under the GPL without a linking exception. Run in MSYS2 UCRT64, on the
# output of build-win.sh. Usage: bundle-win.sh OUTDIR
O=$1
P=$O/prefix/bin
B=$O/bundle
mkdir -p "$B"
export PATH="$P:$PATH"
cp "$P"/*.dll "$B/"
: > "$B/LICENSES.txt"
# libmpv itself first: ldd lists only what it needs.
{ echo "$P/libmpv-2.dll"; ldd "$P/libmpv-2.dll" | grep '=>' | grep -viE '/c/windows/' | cut -d' ' -f3; } | sort -u | while read -r lib; do
	name=$(basename "$lib")
	case "$lib" in
	"$P"/*)
		case "$name" in
		libmpv*) from="mpv, built with -Dgpl=false (LGPL-2.1-or-later)" ;;
		*) from="FFmpeg ($(grep -m1 '^License:' "$O/ffmpeg-configure.log" | cut -d' ' -f2-))" ;;
		esac
		;;
	*)
		cp -n "$lib" "$B/"
		pkg=$(pacman -Qqo "$lib" 2>/dev/null | head -1)
		# A package's licence field covers its tools and documents too. For these the library itself
		# was looked up by hand; any other package is taken by its whole field.
		case "$pkg" in
		*-freetype) licence="FTL (the package offers GPL-2.0-or-later OR FTL)" ;;
		*-libiconv) licence="LGPL-2.1-or-later (the library; GPL covers the documentation)" ;;
		*-gettext-runtime) licence="LGPL-2.1-or-later (libintl; GPL covers the tools)" ;;
		*-lcms2) licence="MIT (the library; its GPL plug-ins are separate files and are not taken)" ;;
		*-xz) licence="0BSD (liblzma; GPL covers the scripts)" ;;
		*) licence=$(pacman -Qi "$pkg" 2>/dev/null | grep '^Licenses' | cut -d: -f2- | perl -pe 's/^\s+//') ;;
		esac
		from="$pkg ($licence)"
		;;
	esac
	echo "$name: $from" >> "$B/LICENSES.txt"
done
echo "bundle: $(ls "$B"/*.dll | wc -l) libraries, $(du -sh "$B" | cut -f1)"
if grep -v -E "^[^:]+: [^ ]+-(freetype|libiconv|gettext-runtime|lcms2|xz) " "$B/LICENSES.txt" | grep -E "(^|[^L])GPL" | grep -v -i exception; then
	echo "a GPL library without a linking exception is in the bundle"
	exit 1
fi
echo BUNDLE_DONE
