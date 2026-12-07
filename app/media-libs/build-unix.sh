#!/bin/sh
# Media libraries of the built-in player for Linux and macOS: FFmpeg (decoders only) and libmpv
# from pinned sources, both under the LGPL, with the hardware decoding APIs of the platform.
# Needs the packages listed in the media-libs job of .github/workflows/ci.yml.
# Usage: build-unix.sh linux|macos OUTDIR   (libraries end up in OUTDIR/prefix/lib)
set -e
PLAT=$1
O=$2
PREFIX=$O/prefix
FFMPEG_TAG=n8.1.3
MPV_TAG=v0.41.0
NVHDR_TAG=n13.0.19.0
VKHDR_TAG=v1.4.364
J=$(getconf _NPROCESSORS_ONLN)
mkdir -p $O/src $PREFIX
cd $O/src
[ -d ffmpeg ] || git clone --depth 1 --branch $FFMPEG_TAG https://github.com/FFmpeg/FFmpeg.git ffmpeg
[ -d mpv ] || git clone --depth 1 --branch $MPV_TAG https://github.com/mpv-player/mpv.git mpv
export PKG_CONFIG_PATH=$PREFIX/lib/pkgconfig:$PKG_CONFIG_PATH
COMMON="--prefix=$PREFIX --enable-shared --disable-static --disable-doc --disable-programs --enable-ffmpeg \
	--disable-encoders --enable-encoder=png,mjpeg --disable-muxers --enable-muxer=image2 --disable-devices --disable-indevs --disable-outdevs \
	--disable-protocols --enable-protocol=file --enable-libdav1d"
if [ "$PLAT" = linux ]; then
	[ -d nv-codec-headers ] || git clone --depth 1 --branch $NVHDR_TAG https://github.com/FFmpeg/nv-codec-headers.git nv-codec-headers
	# Ubuntu 24.04 ships Vulkan headers 1.3.275, FFmpeg 8.1 needs >= 1.3.277.
	[ -d Vulkan-Headers ] || git clone --depth 1 --branch $VKHDR_TAG https://github.com/KhronosGroup/Vulkan-Headers.git Vulkan-Headers
	make -C nv-codec-headers PREFIX=$PREFIX install > $O/nvhdr.log 2>&1
	export PKG_CONFIG_PATH=$PKG_CONFIG_PATH:$PREFIX/lib/$(gcc -dumpmachine)/pkgconfig
	HW="--extra-cflags=-I$O/src/Vulkan-Headers/include --enable-vaapi --enable-vulkan --enable-ffnvcodec --enable-nvdec --enable-cuvid"
	MPVHW="-Dplain-gl=enabled -Degl=enabled -Dvaapi=enabled -Dvulkan=enabled -Ddrm=enabled -Dvaapi-drm=enabled"
else
	# macOS: VideoToolbox/AudioToolbox only; MoltenVK has no Vulkan Video, so no Vulkan.
	HW="--enable-videotoolbox --enable-audiotoolbox --disable-vulkan"
	MPVHW="-Dplain-gl=enabled -Dgl=enabled -Dvideotoolbox-gl=enabled -Dvulkan=disabled -Dcocoa=enabled -Dgl-cocoa=enabled -Dswift-build=enabled"
fi
cd ffmpeg
# No --enable-gpl / --enable-nonfree: FFmpeg stays LGPL 2.1+.
./configure $COMMON $HW > $O/ffmpeg-configure.log 2>&1 || { tail -40 $O/ffmpeg-configure.log; tail -60 ffbuild/config.log; exit 1; }
make -j$J > $O/ffmpeg-make.log 2>&1 || { tail -60 $O/ffmpeg-make.log; exit 1; }
make install > $O/ffmpeg-install.log 2>&1
cd ../mpv
# Optional features that are GPL or not needed for libmpv embedding stay off explicitly.
meson setup build --prefix=$PREFIX --libdir=lib -Dgpl=false -Dlibmpv=true -Dcplayer=false \
	-Dlua=disabled -Djavascript=disabled -Drubberband=disabled -Duchardet=disabled -Dlibarchive=disabled -Dlibbluray=disabled -Dvapoursynth=disabled \
	$MPVHW > $O/mpv-meson.log 2>&1 || { tail -60 $O/mpv-meson.log; exit 1; }
ninja -C build -j$J > $O/mpv-ninja.log 2>&1 || { tail -60 $O/mpv-ninja.log; exit 1; }
ninja -C build install > $O/mpv-install.log 2>&1
echo BUILD_DONE
