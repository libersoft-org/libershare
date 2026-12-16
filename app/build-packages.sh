_build_deb() {
	mkdir -p "$WORK/control"
	cat >"$WORK/control/control" <<CTRL_EOF
Package: ${PRODUCT_NAME_LOWER}
Version: ${PRODUCT_VERSION}
Architecture: ${PKG_DEB_ARCH}
Maintainer: LiberSoft <info@libersoft.org>
Installed-Size: ${PKG_INSTALLED_SIZE}
Depends: libwebkit2gtk-4.1-0, libgtk-3-0, pkexec, libsystemd0, libasound2t64 | libasound2, libglib2.0-0t64 | libglib2.0-0${PKG_MEDIA_DEB}
Recommends: libpulse0
Section: net
Priority: optional
Homepage: ${PRODUCT_WEBSITE}
Description: ${PRODUCT_NAME} - peer-to-peer file sharing
CTRL_EOF
	tar -cf - -C "$WORK/control" . | xz $XZ_FLAGS >"$WORK/control.tar.xz"
	tar --owner=0 --group=0 -cf - -C "$PKG_STAGING" . | xz $XZ_FLAGS >"$WORK/data.tar.xz"
	echo "2.0" >"$WORK/debian-binary"
	ar rcs "$FINAL_DIR/${PRODUCT_NAME_LOWER}_${PRODUCT_VERSION}_${PKG_DEB_ARCH}.deb" \
		"$WORK/debian-binary" \
		"$WORK/control.tar.xz" \
		"$WORK/data.tar.xz"
}

_build_rpm() {
	mkdir -p "$WORK/BUILD" "$WORK/RPMS" "$WORK/SOURCES" "$WORK/SPECS" "$WORK/BUILDROOT"
	cp -a "$PKG_STAGING"/* "$WORK/BUILDROOT/"
	cat >"$WORK/SPECS/${PRODUCT_NAME_LOWER}.spec" <<SPEC_EOF
Name: ${PRODUCT_NAME_LOWER}
Version: ${PRODUCT_VERSION}
Release: 1
Summary: ${PRODUCT_NAME} - peer-to-peer file sharing
License: MIT
URL: ${PRODUCT_WEBSITE}
AutoReqProv: no
Requires: webkit2gtk4.1, gtk3, polkit, systemd-libs, alsa-lib, glib2${PKG_MEDIA_RPM}
Recommends: pulseaudio-libs

# Nothing may rewrite a binary on its way into the package. The helper's SHA-256
# is pinned inside the backend, so a stripped or compressed copy would fail its
# own trust check and leave network settings read-only on an RPM install.
%define __os_install_post %{nil}

%description
${PRODUCT_NAME} - peer-to-peer file sharing application

%files
/usr/bin/${PRODUCT_NAME_LOWER}
/usr/bin/lish-backend
/usr/libexec/libershare/lish-network-helper
/usr/share/applications/${PRODUCT_NAME_LOWER}.desktop
/usr/share/applications/${PRODUCT_NAME_LOWER}-debug.desktop
/usr/share/icons/hicolor/256x256/apps/${PRODUCT_NAME_LOWER}.png
/usr/share/polkit-1/actions/org.libersoft.libershare.network.policy
${PKG_MEDIA_RPM_FILES}
SPEC_EOF
	XZ_DEFAULTS="-T0" rpmbuild -bb --quiet \
		--define "_topdir $WORK" \
		--define "_binary_payload $RPM_PAYLOAD" \
		--define "_buildhost build.local" \
		--buildroot "$WORK/BUILDROOT" \
		--target "$PKG_RPM_ARCH" \
		"$WORK/SPECS/${PRODUCT_NAME_LOWER}.spec"
	RPM_BUILT=$(find "$WORK/RPMS" -name "*.rpm" | head -1)
	# Proof rather than trust: compare what the package carries with what was built.
	for _rpm_file in /usr/bin/lish-backend /usr/libexec/libershare/lish-network-helper; do
		_rpm_packed=$(rpm -qp --dump "$RPM_BUILT" | awk -v p="$_rpm_file" '$1 == p { print $4 }')
		_rpm_staged=$(sha256sum "$PKG_STAGING$_rpm_file" | cut -d' ' -f1)
		if [ "$_rpm_packed" != "$_rpm_staged" ]; then
			echo "RPM changed $_rpm_file ($_rpm_staged -> $_rpm_packed)" >&2
			exit 1
		fi
	done
	mv "$RPM_BUILT" "$FINAL_DIR/${PRODUCT_NAME_LOWER}-${PRODUCT_VERSION}-1.${PKG_RPM_ARCH}.rpm"
}

_build_pacman() {
	PAC_BUILDDATE=$(date +%s)
	PAC_SIZE=$(du -sb "$PKG_STAGING" | cut -f1)
	cat >"$WORK/.PKGINFO" <<PKGINFO_EOF
pkgname = ${PRODUCT_NAME_LOWER}
pkgver = ${PRODUCT_VERSION}-1
pkgdesc = ${PRODUCT_NAME} - peer-to-peer file sharing
url = ${PRODUCT_WEBSITE}
builddate = ${PAC_BUILDDATE}
packager = LiberSoft <info@libersoft.org>
size = ${PAC_SIZE}
arch = ${PKG_PACMAN_ARCH}
license = MIT
depend = webkit2gtk-4.1
depend = gtk3
depend = polkit
depend = systemd-libs
depend = alsa-lib
depend = glib2
${PKG_MEDIA_PACMAN}optdepend = libpulse: PulseAudio or PipeWire volume control
PKGINFO_EOF
	cd "$PKG_STAGING"
	bsdtar -czf "$WORK/.MTREE" \
		--format=mtree \
		--options='!all,use-set,type,uid,gid,mode,time,size,md5,sha256,link' \
		.
	bsdtar --uid 0 --gid 0 -cf - -C "$WORK" .PKGINFO .MTREE -C "$PKG_STAGING" usr |
		xz $XZ_FLAGS >"$FINAL_DIR/${PRODUCT_NAME_LOWER}-${PRODUCT_VERSION}-1-${PKG_PACMAN_ARCH}.pkg.tar.xz"
}

_build_appimage() {
	AI_APPDIR="$WORK/AppDir"
	mkdir -p "$AI_APPDIR"
	cp -a "$PKG_STAGING"/* "$AI_APPDIR/"
	rm -f "$AI_APPDIR/usr/libexec/libershare/lish-network-helper"
	rm -f "$AI_APPDIR/usr/share/polkit-1/actions/org.libersoft.libershare.network.policy"
	rmdir "$AI_APPDIR/usr/libexec/libershare" "$AI_APPDIR/usr/libexec" "$AI_APPDIR/usr/share/polkit-1/actions" "$AI_APPDIR/usr/share/polkit-1" 2>/dev/null || true

	cat >"$AI_APPDIR/AppRun" <<APPRUN_EOF
#!/bin/sh
SELF=\$(readlink -f "\$0")
HERE=\${SELF%/*}
exec "\$HERE/usr/bin/${PRODUCT_NAME_LOWER}" "\$@"
APPRUN_EOF
	chmod +x "$AI_APPDIR/AppRun"

	cp "$AI_APPDIR/usr/share/applications/${PRODUCT_NAME_LOWER}.desktop" "$AI_APPDIR/${PRODUCT_NAME_LOWER}.desktop"
	cp "$AI_APPDIR/usr/share/icons/hicolor/256x256/apps/${PRODUCT_NAME_LOWER}.png" "$AI_APPDIR/${PRODUCT_NAME_LOWER}.png"
	ln -sf "${PRODUCT_NAME_LOWER}.png" "$AI_APPDIR/.DirIcon"

	# zstd, not xz: the AppImage runtime opens only zlib and zstd images and refuses to start on xz.
	mksquashfs "$AI_APPDIR" "$WORK/app.squashfs" \
		-root-owned -noappend \
		-comp zstd -Xcompression-level 19 \
		-processors $(nproc)

	# The runtime is the first code every AppImage runs, so it comes from a fixed release and
	# must match the digest recorded here. Bump the release and both digests together.
	AI_RUNTIME_RELEASE="20251108"
	case "$BUILD_ARCH" in
	x86_64) AI_RUNTIME_SHA256="2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d" ;;
	aarch64) AI_RUNTIME_SHA256="00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444" ;;
	*)
		echo "No pinned AppImage runtime for $BUILD_ARCH" >&2
		return 1
		;;
	esac
	AI_RUNTIME_CACHE="/tmp/appimage-runtime-${AI_RUNTIME_RELEASE}-${BUILD_ARCH}"
	if [ ! -f "$AI_RUNTIME_CACHE" ]; then
		echo "Downloading AppImage runtime $AI_RUNTIME_RELEASE for $BUILD_ARCH..."
		curl -fsSL -o "$AI_RUNTIME_CACHE" \
			"https://github.com/AppImage/type2-runtime/releases/download/${AI_RUNTIME_RELEASE}/runtime-${BUILD_ARCH}"
	fi
	# Checked on every build: a cached file is trusted no more than a fresh download. What is
	# checked and then used is a copy private to this build, because a file in /tmp that
	# another account can write could be swapped between the check and the build.
	AI_RUNTIME="$WORK/appimage-runtime"
	if ! cp "$AI_RUNTIME_CACHE" "$AI_RUNTIME" || ! echo "${AI_RUNTIME_SHA256}  ${AI_RUNTIME}" | sha256sum -c - >/dev/null; then
		echo "AppImage runtime $AI_RUNTIME_CACHE does not match its pinned SHA-256" >&2
		rm -f "$AI_RUNTIME_CACHE"
		return 1
	fi

	AI_OUTPUT="$FINAL_DIR/${PRODUCT_NAME}_${VERSION}_${OS_LABEL}_${ARCH}.AppImage"
	cat "$AI_RUNTIME" "$WORK/app.squashfs" >"$AI_OUTPUT"
	chmod +x "$AI_OUTPUT"
}

# The player's libraries go beside the app, the first place it looks for them.
_stage_media_libs() {
	[ -f "$SCRIPT_DIR/media-libs/dist/$BUILD_OS-$BUILD_ARCH/LICENSES.txt" ] || return 0
	mkdir -p "$ZIP_STAGING/media-libs"
	cp "$SCRIPT_DIR/media-libs/dist/$BUILD_OS-$BUILD_ARCH"/* "$ZIP_STAGING/media-libs/"
}

_stage_zip_linux() {
	cp "$BUILD_RELEASE_DIR/$PRODUCT_NAME_LOWER" "$ZIP_STAGING/"
	cp "$ROOT_DIR/backend/build/lish-backend" "$ZIP_STAGING/lish-backend"
	_stage_media_libs
	_copy_debug_script
	chmod +x "$ZIP_STAGING/$PRODUCT_NAME_LOWER" "$ZIP_STAGING/lish-backend"
}

_stage_zip_windows() {
	cp "$BUILD_RELEASE_DIR/${PRODUCT_NAME}.exe" "$ZIP_STAGING/"
	cp "$ROOT_DIR/backend/build/lish-backend.exe" "$ZIP_STAGING/lish-backend.exe"
	_stage_media_libs
	# No network helper here on purpose: it may only elevate from an administrator-
	# owned directory (Program Files), and a portable ZIP runs from wherever it was
	# extracted. Host network settings are read-only in this bundle.
	PRODUCT_NAME="$PRODUCT_NAME" perl -pe 's/\{\{product_name\}\}/$ENV{PRODUCT_NAME}/g' \
		"$SCRIPT_DIR/bundle-scripts/Debug.bat" >"$ZIP_STAGING/Debug.bat"
}

_stage_zip_macos() {
	APP_BUNDLE="$BUILD_RELEASE_DIR/bundle/macos/${PRODUCT_NAME}.app"
	echo "Building .app bundle for macOS ZIP..."
	cargo tauri build --target "$RUST_TARGET" $PLATFORM_CONFIG --config '{"bundle":{"targets":["app"]}}'
	cp -r "$APP_BUNDLE" "$ZIP_STAGING/"
	_copy_debug_script
}

build_linux_packages() {
	case "$BUILD_ARCH" in
	x86_64)
		PKG_DEB_ARCH="amd64"
		PKG_RPM_ARCH="x86_64"
		PKG_PACMAN_ARCH="x86_64"
		;;
	aarch64)
		PKG_DEB_ARCH="arm64"
		PKG_RPM_ARCH="aarch64"
		PKG_PACMAN_ARCH="aarch64"
		;;
	esac

	PKG_STAGING=$(mktemp -d)
	mkdir -p "$PKG_STAGING/usr/bin"
	mkdir -p "$PKG_STAGING/usr/libexec/libershare"
	mkdir -p "$PKG_STAGING/usr/share/applications"
	mkdir -p "$PKG_STAGING/usr/share/icons/hicolor/256x256/apps"
	mkdir -p "$PKG_STAGING/usr/share/polkit-1/actions"

	cp "$BUILD_RELEASE_DIR/$PRODUCT_NAME_LOWER" "$PKG_STAGING/usr/bin/"
	chmod +x "$PKG_STAGING/usr/bin/$PRODUCT_NAME_LOWER"
	cp "$ROOT_DIR/backend/build/lish-backend" "$PKG_STAGING/usr/bin/"
	chmod +x "$PKG_STAGING/usr/bin/lish-backend"
	cp "$ROOT_DIR/backend/build/lish-network-helper" "$PKG_STAGING/usr/libexec/libershare/"
	chmod 0755 "$PKG_STAGING/usr/libexec/libershare/lish-network-helper"
	cp "$SCRIPT_DIR/polkit/org.libersoft.libershare.network.policy" "$PKG_STAGING/usr/share/polkit-1/actions/"
	chmod 0644 "$PKG_STAGING/usr/share/polkit-1/actions/org.libersoft.libershare.network.policy"

	# The player's libraries (see build.sh) lie beside each other in the app's resource folder. What they
	# need from the system is asked of the package manager, so the player works after a plain install.
	PKG_MEDIA_DEB=""
	PKG_MEDIA_RPM=""
	PKG_MEDIA_RPM_FILES=""
	PKG_MEDIA_PACMAN=""
	if [ -f "$SCRIPT_DIR/media-libs/dist/linux-$BUILD_ARCH/LICENSES.txt" ]; then
		mkdir -p "$PKG_STAGING/usr/lib/$PRODUCT_NAME_LOWER/media-libs"
		cp "$SCRIPT_DIR/media-libs/dist/linux-$BUILD_ARCH"/* "$PKG_STAGING/usr/lib/$PRODUCT_NAME_LOWER/media-libs/"
		chmod 0644 "$PKG_STAGING/usr/lib/$PRODUCT_NAME_LOWER/media-libs"/*
		PKG_MEDIA_DEB=", libva2, libva-drm2, libdrm2, libegl1, libgbm1, libpulse0, libfontconfig1, libfreetype6, libharfbuzz0b, libfribidi0"
		PKG_MEDIA_RPM=", libva, libdrm, libglvnd-egl, mesa-libgbm, pulseaudio-libs, fontconfig, freetype, harfbuzz, fribidi"
		PKG_MEDIA_RPM_FILES="/usr/lib/$PRODUCT_NAME_LOWER/media-libs"
		PKG_MEDIA_PACMAN=$(printf 'depend = %s
' libva libdrm libglvnd mesa libpulse fontconfig freetype2 harfbuzz fribidi)
		PKG_MEDIA_PACMAN="$PKG_MEDIA_PACMAN
"
	fi

	generate_desktop_entry "$PKG_STAGING/usr/share/applications/${PRODUCT_NAME_LOWER}.desktop"
	generate_desktop_entry "$PKG_STAGING/usr/share/applications/${PRODUCT_NAME_LOWER}-debug.desktop" --debug
	cp "$SCRIPT_DIR/icons/icon.png" "$PKG_STAGING/usr/share/icons/hicolor/256x256/apps/${PRODUCT_NAME_LOWER}.png"

	PKG_INSTALLED_SIZE=$(du -sk "$PKG_STAGING" | cut -f1)
	PKG_JOBS=""
	[ "$MAKE_DEB" = "1" ] && run_pkg_job "DEB package (xz $XZ_FLAGS)" _build_deb deb
	[ "$MAKE_RPM" = "1" ] && run_pkg_job "RPM package (xz, $RPM_PAYLOAD)" _build_rpm rpm
	[ "$MAKE_PACMAN" = "1" ] && run_pkg_job "Pacman package (xz $XZ_FLAGS)" _build_pacman pacman
	[ "$MAKE_APPIMAGE" = "1" ] && run_pkg_job "AppImage (zstd, $(nproc) cores)" _build_appimage appimage

	for _job in $PKG_JOBS; do
		_fmt="${_job%%:*}"
		_pid="${_job##*:}"
		if wait "$_pid"; then
			echo "OK $_fmt" >>"$BUILD_RESULTS_FILE"
		else
			echo "FAIL $_fmt" >>"$BUILD_RESULTS_FILE"
			_inner_fail=1
		fi
	done
	rm -r "$PKG_STAGING"
	echo "=== All Linux packages complete ==="
}
