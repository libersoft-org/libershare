# syntax=docker/dockerfile:1
# Cross-compilation build environment
# Runs natively on the host architecture (amd64 or arm64).
# Can cross-compile to the other Linux arch via cross-linker + multiarch libs.
# Can cross-compile to Windows via cargo-xwin.
# No QEMU emulation needed.

# Use NSIS 3.11 for Tauri's current installer template; Bookworm ships 3.08.
FROM debian:bookworm AS nsis
RUN apt-get update && apt-get install -y --no-install-recommends \
	build-essential ca-certificates curl python3 scons unzip zlib1g-dev
RUN curl -fL https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.11/nsis-3.11.zip -o /tmp/nsis.zip \
	&& echo 'c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1  /tmp/nsis.zip' | sha256sum -c - \
	&& curl -fL https://github.com/kichik/nsis/archive/refs/tags/v311.tar.gz -o /tmp/nsis.tar.gz \
	&& echo '6ba0e34576f95282e4c7ab4347c016eaaa929fb5f20c90c6a28fb84ca1e2724e  /tmp/nsis.tar.gz' | sha256sum -c - \
	&& unzip -q /tmp/nsis.zip -d /opt \
	&& tar -xzf /tmp/nsis.tar.gz -C /tmp \
	&& cd /tmp/nsis-311 \
	&& scons -j2 VERSION=3.11 SKIPSTUBS=all SKIPPLUGINS=all SKIPUTILS=all SKIPMISC=all \
		PREFIX=/usr/local PREFIX_DATA=/opt/nsis-3.11 PREFIX_CONF=/opt/nsis-3.11 install-compiler \
	&& test "$(makensis -VERSION)" = v3.11

# Debian 12 is the oldest supported glibc baseline.
FROM debian:bookworm

ARG DEBIAN_FRONTEND=noninteractive

# Detect host arch, add the foreign architecture, and install all dependencies.
# CROSS_ARCH is persisted to /etc/cross-arch so later RUN steps can reuse it.
RUN --mount=type=cache,target=/var/cache/apt \
	--mount=type=cache,target=/var/lib/apt/lists \
	rm -rf /var/lib/apt/lists/* && \
	NATIVE=$(dpkg --print-architecture) && \
	if [ "$NATIVE" = "amd64" ]; then \
		CROSS_ARCH=arm64; \
		CROSS_GCC="gcc-aarch64-linux-gnu g++-aarch64-linux-gnu"; \
		dpkg --add-architecture arm64; \
	else \
		CROSS_ARCH=amd64; \
		CROSS_GCC="gcc-x86-64-linux-gnu g++-x86-64-linux-gnu"; \
		dpkg --add-architecture amd64; \
	fi && \
	echo "$CROSS_ARCH" > /etc/cross-arch && \
	apt-get update && apt-get install -y --no-install-recommends \
		# Build essentials & tools
		build-essential \
		curl \
		ca-certificates \
		pkg-config \
		file \
		imagemagick \
		librsvg2-bin \
		jq \
		osslsigncode \
		zip \
		unzip \
		squashfs-tools \
		rpm \
		libarchive-tools \
		git \
		python3 \
		llvm \
		clang \
		lld \
		# Cross-compiler for the other architecture
		$CROSS_GCC \
		# Native-arch Tauri/WebKitGTK development libraries
		libwebkit2gtk-4.1-dev \
		libgtk-3-dev \
		libayatana-appindicator3-dev \
		librsvg2-dev \
		libssl-dev \
		# Cross-arch libraries (non-conflicting -dev packages)
		libgtk-3-dev:${CROSS_ARCH} \
		librsvg2-dev:${CROSS_ARCH} \
		libssl-dev:${CROSS_ARCH} \
		# Cross-arch transitive deps
		libatk1.0-dev:${CROSS_ARCH} \
		libatk-bridge2.0-dev:${CROSS_ARCH} \
		libcairo2-dev:${CROSS_ARCH} \
		libgdk-pixbuf-2.0-dev:${CROSS_ARCH} \
		libglib2.0-dev:${CROSS_ARCH} \
		libpango1.0-dev:${CROSS_ARCH} \
		libjavascriptcoregtk-4.1-dev:${CROSS_ARCH} \
		# Cross-arch runtime lib (doesn't conflict)
		libwebkit2gtk-4.1-0:${CROSS_ARCH} && \
	# Extract conflicting cross-arch packages manually.
	# These packages (or their transitive deps) have Conflicts: on cross-arch,
	# so apt can't co-install both architectures. We download and extract them
	# (headers, .pc files, .so symlinks) without dpkg registration.
	cd /tmp && \
	apt-get download \
		libwebkit2gtk-4.1-dev:${CROSS_ARCH} \
		libayatana-appindicator3-dev:${CROSS_ARCH} \
		libayatana-appindicator3-1:${CROSS_ARCH} \
		libsoup-3.0-dev:${CROSS_ARCH} && \
	for deb in *.deb; do dpkg-deb -x "$deb" /; done && \
	rm -f /tmp/*.deb && \
	# Strip Requires.private from cross-arch .pc files.
	# pkgconf validates private deps even for dynamic linking; those transitive
	# -dev packages (sqlite3, libpsl, krb5, nghttp2, …) are not installed for
	# the cross arch. Private deps are only needed for static linking (--static).
	if [ "$CROSS_ARCH" = "arm64" ]; then CROSS_MULTIARCH="aarch64-linux-gnu"; \
	else CROSS_MULTIARCH="x86_64-linux-gnu"; fi && \
	sed -i 's/^Requires\.private:.*$/Requires.private:/' \
		/usr/lib/${CROSS_MULTIARCH}/pkgconfig/*.pc 2>/dev/null || true

# The build tools below are fetched at fixed versions and checked against the digests recorded
# here, so the image does not depend on what a download URL serves on the day it is built.
# To update a tool, bump its version and both of its digests together.
ARG RUST_VERSION=1.100.1
ARG RUSTUP_VERSION=1.29.3
ARG RUSTUP_SHA256_AMD64=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55
ARG RUSTUP_SHA256_ARM64=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282
ARG BINSTALL_VERSION=1.29.0
ARG BINSTALL_SHA256_AMD64=c8e8f2b51819b8b58603d38419898a610b9e571182a3344afe5e728004c62609
ARG BINSTALL_SHA256_ARM64=0c68315ba8b896fdcade22d1b570466a5c0f042bf16f7ca7f45a1cec6b47157f
ARG TAURI_CLI_VERSION=2.13.0
ARG CARGO_XWIN_VERSION=0.24.2
# Same release as .bun-version; scripts/bump-bun.ts moves the version and both checksums.
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256_AMD64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
ARG BUN_SHA256_ARM64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84

# Install Rust with both Linux targets
RUN if [ "$(dpkg --print-architecture)" = "arm64" ]; then TRIPLE=aarch64-unknown-linux-gnu; SUM="$RUSTUP_SHA256_ARM64"; \
	else TRIPLE=x86_64-unknown-linux-gnu; SUM="$RUSTUP_SHA256_AMD64"; fi \
	&& curl --proto '=https' --tlsv1.2 -fsSL "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${TRIPLE}/rustup-init" -o /tmp/rustup-init \
	&& echo "${SUM}  /tmp/rustup-init" | sha256sum -c - \
	&& chmod +x /tmp/rustup-init \
	&& /tmp/rustup-init -y --default-toolchain "$RUST_VERSION" \
	&& rm /tmp/rustup-init
ENV PATH="/root/.cargo/bin:${PATH}"
RUN rustup target add aarch64-unknown-linux-gnu x86_64-unknown-linux-gnu

# Configure cross-linkers for Cargo
RUN printf '[target.aarch64-unknown-linux-gnu]\nlinker = "aarch64-linux-gnu-gcc"\n\n[target.x86_64-unknown-linux-gnu]\nlinker = "x86_64-linux-gnu-gcc"\n' \
	>> /root/.cargo/config.toml

# Install cargo-binstall (downloads pre-built binaries, avoids compiling from source)
RUN if [ "$(dpkg --print-architecture)" = "arm64" ]; then TRIPLE=aarch64-unknown-linux-musl; SUM="$BINSTALL_SHA256_ARM64"; \
	else TRIPLE=x86_64-unknown-linux-musl; SUM="$BINSTALL_SHA256_AMD64"; fi \
	&& curl -fsSL "https://github.com/cargo-bins/cargo-binstall/releases/download/v${BINSTALL_VERSION}/cargo-binstall-${TRIPLE}.tgz" -o /tmp/binstall.tgz \
	&& echo "${SUM}  /tmp/binstall.tgz" | sha256sum -c - \
	&& tar -xzf /tmp/binstall.tgz -C /root/.cargo/bin cargo-binstall \
	&& rm /tmp/binstall.tgz

# Install Tauri CLI (pre-built binary via binstall)
RUN cargo binstall "tauri-cli@${TAURI_CLI_VERSION}" --no-confirm

# Install cargo-xwin for Windows cross-compilation
RUN cargo binstall "cargo-xwin@${CARGO_XWIN_VERSION}" --no-confirm
RUN rustup target add x86_64-pc-windows-msvc

# Install Bun
RUN if [ "$(dpkg --print-architecture)" = "arm64" ]; then BUN_ARCH=aarch64; SUM="$BUN_SHA256_ARM64"; \
	else BUN_ARCH=x64; SUM="$BUN_SHA256_AMD64"; fi \
	&& curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip" -o /tmp/bun.zip \
	&& echo "${SUM}  /tmp/bun.zip" | sha256sum -c - \
	&& unzip -q /tmp/bun.zip -d /tmp/bun \
	&& install -D -m 0755 "/tmp/bun/bun-linux-${BUN_ARCH}/bun" /root/.bun/bin/bun \
	&& ln -s bun /root/.bun/bin/bunx \
	&& rm -r /tmp/bun /tmp/bun.zip
ENV PATH="/root/.bun/bin:${PATH}"

# AppImage: disable FUSE requirement (not available in Docker)
ENV APPIMAGE_EXTRACT_AND_RUN=1

COPY --from=nsis /usr/local/bin/makensis /usr/local/bin/makensis
COPY --from=nsis /opt/nsis-3.11 /opt/nsis-3.11

# Working directory will be mounted at runtime
WORKDIR /workspace
