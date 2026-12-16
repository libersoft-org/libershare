#!/bin/sh
# Media libraries of the built-in player for RK3588 boards (Linux ARM64): Rockchip MPP and RGA, the
# ffmpeg-rockchip fork with the rkmpp decoders and rkrga filters, and libmpv. Same FFmpeg options as
# build-unix.sh plus the Rockchip pieces; runs on Ubuntu 24.04, the system of the boards, and needs
# cmake and libplacebo-dev on top of that script's packages.
# rkmpp/rkrga are in configure's EXTERNAL_LIBRARY_VERSION3_LIST (MPP/RGA are Apache-2.0), so
# --enable-version3 is required: FFmpeg becomes LGPL version 3 or later (still no --enable-gpl).
# Usage: build-rk.sh OUTDIR   (then bundle-linux.sh OUTDIR)
set -e
O=$1
PREFIX=$O/prefix
MPP_SHA=a9380ef333102ac318628f83b5f7a460d377749e   # gitee nyanmisaka/mpp jellyfin-mpp
RGA_SHA=1d330cc28551943bed3380261a5a9c6fbd58ff53   # gitee nyanmisaka/rga jellyfin-rga
# master d90e3a1c (8.1.2) puts rkmpp decoders and rkrga filters on an AV_HWDEVICE_TYPE_RKMPP device
# (frames stay DRM_PRIME). Mainline mpv's drmprime interop only offers a DRM device, so mpv is built with
# mpv-drmprime-rkmpp.patch, which also registers an "rkmpp" device. (69dcc2b4 had DRM decoders but
# already-RKMPP rkrga: 10-bit through RGA crashed.) The same patch lets mpv take the format from an rkmpp
# decoder that asks for it when it is opened: mpv wanted frame parameters no full decoder can give, so every
# stream whose pixel format the demuxer knew beforehand (MPEG-TS, MPEG-PS, AVI) was decoded by the processor.
FFR_SHA=${FFR_SHA:-d90e3a1c18d7929383cf88c1b3da2e2d1c966cbf}
HERE=$(cd "$(dirname "$0")" && pwd)
MPV_TAG=v0.41.0
VKHDR_TAG=v1.4.364
J=$(getconf _NPROCESSORS_ONLN)
mkdir -p $O/src $PREFIX
cd $O/src
fetch() { # dir url sha
	[ -d $1 ] && return 0
	git init -q $1 && git -C $1 remote add origin $2 && git -C $1 fetch -q --depth 1 origin $3 && git -C $1 checkout -q FETCH_HEAD
}
fetch mpp https://gitee.com/nyanmisaka/mpp.git $MPP_SHA
fetch rga https://gitee.com/nyanmisaka/rga.git $RGA_SHA
fetch ffmpeg https://github.com/nyanmisaka/ffmpeg-rockchip.git $FFR_SHA
[ -d mpv ] || git clone -q --depth 1 --branch $MPV_TAG https://github.com/mpv-player/mpv.git mpv
[ -d Vulkan-Headers ] || git clone -q --depth 1 --branch $VKHDR_TAG https://github.com/KhronosGroup/Vulkan-Headers.git Vulkan-Headers
export PKG_CONFIG_PATH=$PREFIX/lib/pkgconfig:$PKG_CONFIG_PATH
cmake -S mpp -B mpp/b -DCMAKE_INSTALL_PREFIX=$PREFIX -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=ON -DBUILD_TEST=OFF > $O/mpp-cmake.log 2>&1
make -C mpp/b -j$J install > $O/mpp-make.log 2>&1 || { tail -40 $O/mpp-make.log; exit 1; }
meson setup rga rga/b --prefix=$PREFIX --libdir=lib --buildtype=release --default-library=shared -Dcpp_args=-fpermissive -Dlibdrm=false -Dlibrga_demo=false > $O/rga-meson.log 2>&1 || { tail -40 $O/rga-meson.log; exit 1; }
ninja -C rga/b install > $O/rga-ninja.log 2>&1 || { tail -40 $O/rga-ninja.log; exit 1; }
cd ffmpeg
# No --enable-gpl / --enable-nonfree. --enable-version3 is forced by rkmpp/rkrga (see header).
./configure --prefix=$PREFIX --enable-shared --disable-static --disable-doc --disable-programs --enable-ffmpeg \
	--disable-encoders --enable-encoder=png,mjpeg --disable-muxers --enable-muxer=image2,spdif --disable-devices --disable-indevs --disable-outdevs \
	--disable-protocols --enable-protocol=file --enable-libdav1d \
	--extra-cflags=-I$O/src/Vulkan-Headers/include --enable-version3 --enable-libdrm --enable-rkmpp --enable-rkrga \
	--enable-vaapi --enable-vulkan > $O/ffmpeg-configure.log 2>&1 || { tail -40 $O/ffmpeg-configure.log; tail -60 ffbuild/config.log; exit 1; }
make -j$J > $O/ffmpeg-make.log 2>&1 || { tail -60 $O/ffmpeg-make.log; exit 1; }
make install > $O/ffmpeg-install.log 2>&1
cd ../mpv
# Applied once; a patch that no longer applies stops the build instead of leaving mpv unpatched.
git apply --check --reverse "$HERE/mpv-drmprime-rkmpp.patch" 2>/dev/null || git apply "$HERE/mpv-drmprime-rkmpp.patch"
git diff --stat > $O/mpv-patch.txt
meson setup build --prefix=$PREFIX --libdir=lib -Dgpl=false -Dlibmpv=true -Dcplayer=false \
	-Dlua=disabled -Djavascript=disabled -Drubberband=disabled -Duchardet=disabled -Dlibarchive=disabled -Dlibbluray=disabled -Dvapoursynth=disabled \
	-Dplain-gl=enabled -Degl=enabled -Degl-drm=enabled -Degl-wayland=enabled -Dwayland=enabled -Ddrm=enabled -Dvaapi=enabled -Dvaapi-drm=enabled -Dvulkan=enabled -Dalsa=enabled -Dpulse=enabled \
	> $O/mpv-meson.log 2>&1 || { tail -60 $O/mpv-meson.log; exit 1; }
ninja -C build -j$J > $O/mpv-ninja.log 2>&1 || { tail -60 $O/mpv-ninja.log; exit 1; }
ninja -C build install > $O/mpv-install.log 2>&1
echo BUILD_DONE
