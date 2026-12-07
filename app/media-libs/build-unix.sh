#!/bin/sh
# Media libraries of the built-in player for Linux and macOS: FFmpeg (decoders only) and libmpv
# from pinned sources, both under the LGPL, with the hardware decoding APIs of the platform.
# Needs the packages listed in the media-libs job of .github/workflows/ci.yml. The Linux build runs on
# Debian 12, the oldest system the app supports, so the libraries load wherever the app does.
# Usage: build-unix.sh linux|macos OUTDIR   (libraries end up in OUTDIR/prefix/lib)
set -e
PLAT=$1
O=$2
PREFIX=$O/prefix
FFMPEG_TAG=n8.1.3
MPV_TAG=v0.41.0
NVHDR_TAG=n13.0.19.0
PLACEBO_TAG=v7.351.0
DISPLAY_INFO_TAG=0.2.0
J=$(getconf _NPROCESSORS_ONLN)
mkdir -p $O/src $PREFIX
cd $O/src
[ -d ffmpeg ] || git clone --depth 1 --branch $FFMPEG_TAG https://github.com/FFmpeg/FFmpeg.git ffmpeg
[ -d mpv ] || git clone --depth 1 --branch $MPV_TAG https://github.com/mpv-player/mpv.git mpv
export PKG_CONFIG_PATH=$PREFIX/lib/pkgconfig:$PKG_CONFIG_PATH
COMMON="--prefix=$PREFIX --enable-shared --disable-static --disable-doc --disable-programs --enable-ffmpeg \
	--disable-encoders --enable-encoder=png,mjpeg --disable-muxers --enable-muxer=image2,spdif --disable-devices --disable-indevs --disable-outdevs \
	--disable-protocols --enable-protocol=file --enable-libdav1d"
if [ "$PLAT" = linux ]; then
	[ -d nv-codec-headers ] || git clone --depth 1 --branch $NVHDR_TAG https://github.com/FFmpeg/nv-codec-headers.git nv-codec-headers
	# mpv needs a newer libplacebo than Debian 12 ships, so it is built here: OpenGL only, which is what
	# the app draws with.
	[ -d libplacebo ] || git clone --depth 1 --branch $PLACEBO_TAG --recurse-submodules --shallow-submodules https://code.videolan.org/videolan/libplacebo.git libplacebo
	# Debian 12 has no libdisplay-info at all, and mpv needs it for the DRM device VA-API decodes on.
	[ -d libdisplay-info ] || git clone --depth 1 --branch $DISPLAY_INFO_TAG https://gitlab.freedesktop.org/emersion/libdisplay-info.git libdisplay-info
	make -C nv-codec-headers PREFIX=$PREFIX install > $O/nvhdr.log 2>&1
	export PKG_CONFIG_PATH=$PKG_CONFIG_PATH:$PREFIX/lib/$(gcc -dumpmachine)/pkgconfig
	meson setup libplacebo/build libplacebo --prefix=$PREFIX --libdir=lib --buildtype=release -Dopengl=enabled -Dvulkan=disabled -Dshaderc=disabled -Dglslang=disabled \
		-Dlcms=disabled -Ddovi=disabled -Dlibdovi=disabled -Dunwind=disabled -Dxxhash=disabled -Ddemos=false -Dtests=false > $O/placebo-meson.log 2>&1 || { tail -40 $O/placebo-meson.log; exit 1; }
	ninja -C libplacebo/build install > $O/placebo-ninja.log 2>&1 || { tail -40 $O/placebo-ninja.log; exit 1; }
	meson setup libdisplay-info/build libdisplay-info --prefix=$PREFIX --libdir=lib --buildtype=release > $O/display-info-meson.log 2>&1 || { tail -40 $O/display-info-meson.log; exit 1; }
	ninja -C libdisplay-info/build install > $O/display-info-ninja.log 2>&1 || { tail -40 $O/display-info-ninja.log; exit 1; }
	# No Vulkan and no X11 in FFmpeg: the app decodes through VA-API or NVDEC and draws with OpenGL.
	HW="--enable-vaapi --disable-vulkan --disable-xlib --enable-ffnvcodec --enable-nvdec --enable-cuvid"
	# Sound goes out through ALSA or PulseAudio (which PipeWire also serves); without them mpv would have no audio output.
	# mpv draws into the app's own OpenGL context, so it needs no window system of its own (and its Wayland code
	# does not compile against Debian 12); VA-API reaches the graphics card through its DRM device.
	MPVHW="-Dplain-gl=enabled -Degl=enabled -Dvaapi=enabled -Dvulkan=disabled -Dx11=disabled -Dwayland=disabled -Ddrm=enabled -Dvaapi-drm=enabled -Dalsa=enabled -Dpulse=enabled"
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
