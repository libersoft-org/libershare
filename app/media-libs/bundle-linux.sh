#!/bin/sh
# Puts libmpv, FFmpeg and the libraries they need that a Linux desktop does not have for sure into
# OUTDIR/bundle: the folder the packages take the player's libraries from. Each library looks for the
# others beside itself, so the folder works wherever it is installed. What stays outside (the C library,
# OpenGL, VA-API, ALSA, PulseAudio, the font and text libraries GTK brings) comes from the system.
# LICENSES.txt names the licence of each bundled library. Needs patchelf. Run where build-unix.sh or
# build-rk.sh ran. Usage: bundle-linux.sh OUTDIR
set -e
O=$1
P=$O/prefix/lib
B=$O/bundle
mkdir -p "$B"
: > "$B/LICENSES.txt"
export LD_LIBRARY_PATH=$P
ffmpeg_licence=$(grep -m1 '^License:' "$O/ffmpeg-configure.log" | cut -d' ' -f2-)
{ echo "$P/libmpv.so.2"; ldd "$P/libmpv.so.2" | grep '=>' | cut -d' ' -f3; } | sort -u | while read -r lib; do
	name=$(basename "$lib")
	# The licence of every library that may be bundled was looked up by hand; a library that is not
	# listed here is left to the system.
	case "$name" in
	libmpv.so.*) licence="mpv, built with -Dgpl=false (LGPL-2.1-or-later)" ;;
	libavcodec.so.* | libavdevice.so.* | libavfilter.so.* | libavformat.so.* | libavutil.so.* | libswresample.so.* | libswscale.so.*) licence="FFmpeg ($ffmpeg_licence)" ;;
	libplacebo.so.*) licence="libplacebo (LGPL-2.1-or-later)" ;;
	libass.so.*) licence="libass (ISC)" ;;
	libunibreak.so.*) licence="libunibreak (Zlib)" ;;
	libdav1d.so.*) licence="dav1d (BSD-2-Clause)" ;;
	liblcms2.so.*) licence="Little CMS (MIT)" ;;
	libdisplay-info.so.*) licence="libdisplay-info (MIT)" ;;
	librockchip_mpp.so.*) licence="Rockchip MPP (Apache-2.0 OR MIT)" ;;
	librga.so.*) licence="Rockchip RGA (Apache-2.0)" ;;
	*) continue ;;
	esac
	cp "$(readlink -f "$lib")" "$B/$name"
	patchelf --set-rpath '$ORIGIN' "$B/$name"
	echo "$name: $licence" >> "$B/LICENSES.txt"
done
# Nothing in the bundle may still point into the build folder.
if LD_LIBRARY_PATH= ldd "$B/libmpv.so.2" | grep -F "$P/"; then
	echo "a bundled library is still found in the build folder"
	exit 1
fi
echo "bundle: $(ls "$B"/*.so.* | wc -l) libraries, $(du -sh "$B" | cut -f1)"
echo "from the system: $(LD_LIBRARY_PATH= ldd "$B/libmpv.so.2" | grep '=>' | grep -v -F "$B/" | cut -d' ' -f1 | tr -d '\t' | tr '\n' ' ')"
echo BUNDLE_DONE
