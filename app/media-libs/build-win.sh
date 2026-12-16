#!/bin/sh
# Media libraries of the built-in player for Windows x64 (MSYS2 UCRT64): the same pinned FFmpeg and
# libmpv sources and FFmpeg options as build-unix.sh, hardware decoding through D3D11VA, DXVA2,
# D3D12VA, NVDEC (ffnvcodec headers, MIT) and Vulkan. libmpv loads vulkan-1.dll at run time only,
# so it starts without the Khronos loader; the Vulkan paths need it beside the library.
# Usage: build-win.sh OUTDIR   (libraries end up in OUTDIR/prefix/bin)
set -e
O=$1
PREFIX=$O/prefix
FFMPEG_TAG=n8.1.3
MPV_TAG=v0.41.0
J=$(nproc)
mkdir -p $O/src $PREFIX
cd $O/src
[ -d ffmpeg ] || git clone --depth 1 --branch $FFMPEG_TAG https://github.com/FFmpeg/FFmpeg.git ffmpeg
[ -d mpv ] || git clone --depth 1 --branch $MPV_TAG https://github.com/mpv-player/mpv.git mpv
export PKG_CONFIG_PATH=$PREFIX/lib/pkgconfig:$PKG_CONFIG_PATH
cd ffmpeg
# No --enable-gpl / --enable-nonfree: FFmpeg stays LGPL 2.1+.
./configure --prefix=$PREFIX --enable-shared --disable-static --disable-doc --disable-programs --enable-ffmpeg \
	--disable-encoders --enable-encoder=png,mjpeg --disable-muxers --enable-muxer=image2,spdif --disable-devices --disable-indevs --disable-outdevs \
	--disable-protocols --enable-protocol=file --enable-libdav1d \
	--enable-d3d11va --enable-dxva2 --enable-d3d12va --enable-ffnvcodec --enable-nvdec --enable-cuvid --enable-vulkan \
	> $O/ffmpeg-configure.log 2>&1 || { tail -40 $O/ffmpeg-configure.log; tail -60 ffbuild/config.log; exit 1; }
make -j$J > $O/ffmpeg-make.log 2>&1 || { tail -60 $O/ffmpeg-make.log; exit 1; }
make install > $O/ffmpeg-install.log 2>&1
cd ../mpv
meson setup build --prefix=$PREFIX --libdir=lib -Dgpl=false -Dlibmpv=true -Dcplayer=false \
	-Dlua=disabled -Djavascript=disabled -Drubberband=disabled -Duchardet=disabled -Dlibarchive=disabled -Dlibbluray=disabled -Dvapoursynth=disabled \
	-Dd3d11=enabled -Dd3d-hwaccel=enabled -Dvulkan=enabled -Dshaderc=enabled -Dspirv-cross=enabled \
	> $O/mpv-meson.log 2>&1 || { tail -60 $O/mpv-meson.log; exit 1; }
ninja -C build -j$J > $O/mpv-ninja.log 2>&1 || { tail -60 $O/mpv-ninja.log; exit 1; }
ninja -C build install > $O/mpv-install.log 2>&1
echo BUILD_DONE
