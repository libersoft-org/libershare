# LiberShare - installation

## 1. Download the latest version of this software and install required tools

**On Linux (Debian / Ubuntu):**

Log in as **root** and then run in terminal:

```sh
apt update
apt -y upgrade
apt -y install git curl
curl -fsSL https://bun.sh/install | bash
source ~/.bashrc
git clone https://github.com/libersoft-org/libershare.git
cd libershare
```

**On macOS:**

```sh
brew install git
curl -fsSL https://bun.sh/install | bash
git clone https://github.com/libersoft-org/libershare.git
cd libershare
```

**On Windows:**

Download and install [**Git**](https://git-scm.com/download/win) and [**Bun**](https://bun.sh/), then in a command line:

```bat
git clone https://github.com/libersoft-org/libershare.git
cd libershare
```

CI and the Docker images use the Bun release named in `.bun-version`, and so do the Linux packages, which are always built in Docker. A native Windows or macOS build and a run from source use the Bun on your `PATH`. Install the same release there before you build a package for others, from the repository folder:

```sh
curl -fsSL https://bun.sh/install | bash -s "bun-v$(cat .bun-version)"
```

```powershell
iex "& {$(irm https://bun.sh/install.ps1)} -Version $(Get-Content .bun-version)"
```

`bun scripts/bump-bun.ts [version]` moves every pin in the repository to a newer release (the latest one without an argument).

## 2. Build and use the app

### a) Native application

The native application bundles the frontend and backend into a single installable application. The build system uses Docker for Linux/Windows cross-compilation and can target multiple OS/architecture combinations from a single host. macOS builds require a macOS host (Docker cannot be used due to Apple SDK licensing).

Windows ARM64 vyžaduje Bun 1.4.0 nebo novější. Starší verze na této platformě nemají podporu `bun:ffi`. Toto minimum platí i při sestavení Windows ARM64 na Linuxu nebo Windows x64.

#### Běhové knihovny na Linuxu

Balíčky DEB, RPM a Pacman instalují knihovny systemd, ALSA a GLib/GIO. Zachovávají také závislost na `pkexec` nebo `polkit` pro správu sítě. DEB používá alternativy `libasound2t64 | libasound2` a `libglib2.0-0t64 | libglib2.0-0`, takže podporuje Debian 12 i Ubuntu 24.04.

Pro hlasitost přes PulseAudio nebo PipeWire je doporučený `libpulse0` (DEB), `pulseaudio-libs` (RPM) nebo `libpulse` (Pacman). Bez použitelného Pulse výstupu aplikace zkusí ALSA `default` / `Master`. Otevírání místních souborů vyžaduje grafické přihlášení a výchozí aplikaci pro daný typ souboru.

#### Prerequisites

**On Linux (Debian / Ubuntu):**

```sh
apt -y install docker.io
systemctl enable --now docker
cd app
```

**On macOS:**

```sh
brew install colima docker docker-buildx
mkdir -p ~/.docker && echo '{"cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]}' > ~/.docker/config.json
colima start
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
curl -fsSL https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash
cargo binstall tauri-cli@2.13.0 --no-confirm
curl -fsSL https://bun.sh/install | bash -s "bun-v$(cat .bun-version)"
brew install librsvg imagemagick jq
cd app
```

**On Windows:**

Download and install:

- [**Docker Desktop**](https://www.docker.com/products/docker-desktop/) (needed only for Linux builds)
- [**Rust**](https://rustup.rs/) (includes cargo and MSVC build tools)
- [**ImageMagick**](https://imagemagick.org/script/download.php#windows) (add to PATH)
- [**7-Zip**](https://www.7-zip.org/) to verify the contents of the MSI and NSIS installers. Put `7z.exe` on `PATH` or keep the default installation folder.
- [**Microsoft Visual Studio C++ Build Tools**](https://visualstudio.microsoft.com/visual-cpp-build-tools/)

Then install Tauri CLI:

```bat
curl -fsSL https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash
cargo binstall tauri-cli@2.13.0 --no-confirm
cd app
```

#### Building

The build script handles everything: generating icons, building the frontend, compiling the backend, building the Tauri app, and packaging.

Run `./build.sh --help` or `build.bat --help` for full usage details.

**On Linux / macOS:**

```sh
./build.sh [--os OS...] [--target ARCH...] [--format FMT...] [--compress LEVEL]
```

> **IMPORTANT NOTE:** macOS Gatekeeper blocks unsigned/non-notarized apps downloaded from the internet with a **"is damaged and can't be opened"** error. After downloading the DMG or ZIP, run this command in Terminal before opening the app:
>
> ```sh
> xattr -cr /path/to/LiberShare.app
> ```
>
> For example, after installing from DMG: `xattr -cr /Applications/LiberShare.app`
>
> Or after extracting the ZIP: `xattr -cr ~/Downloads/LiberShare.app`
>
> This removes the quarantine attribute and you can run the app.

**On Windows:**

```bat
build.bat [--os OS...] [--target ARCH...] [--format FMT...] [--compress LEVEL]
```

The NSIS installer (.exe) includes a language selector dialog, license agreement, and installation directory selection. The MSI installer provides standard Windows Installer experience. The .zip contains portable binaries (no installation needed).

Changing the host's network settings from the app needs the signed network helper, which only elevates from an administrator-owned directory. The installers therefore install for all users under Program Files, and the portable .zip keeps network settings read-only. Signed installers are produced by `build.bat` with `WINDOWS_CERTIFICATE_THUMBPRINT` set, or by `build.sh` with `WINDOWS_CERTIFICATE_PFX` and `WINDOWS_CERTIFICATE_PASSWORD` set (the file is mounted into the build container).

#### Checking for updates

A released build asks GitHub for the latest version once its settings are loaded and remembers the answer for 24 hours. You can turn this off in the system settings. The **Check now** button on the About screen works either way. A check never downloads an installer.

- In an official Windows installation (NSIS or MSI), a macOS app in the Applications folder, and the supported Linux packages (DEB, RPM and a writable AppImage), confirm the download and installation in the app. Finish important transfers first. The app verifies the signature, file name and version of the package, stops the backend and hands the installation over to the system. After the restart it also checks the backend version. If the installation fails or you decline the permission, the app says why, as far as the system reports it, and keeps running the old version. An MSI installation stays closed after you decline the permission prompt, so start the app yourself. A macOS app started from a disk image or straight from Downloads cannot update itself until you move it to Applications. DEB and RPM updates need a running polkit agent that asks for the password. Full desktop environments start one, but a bare window manager may not. Without it, install the new package yourself. For a DEB package, use `sudo apt install ./<file>.deb`, because `dpkg -i` refuses the package when a library is missing. On an image-based system with a read-only `/usr`, such as Fedora Silverblue, the app only announces new versions and `rpm-ostree` installs them. You can close the app while it stops the transfers, on Linux and macOS also while it waits for the system. It then stays closed after the installation.
- For the portable Windows or Linux version, quit the app and extract the new ZIP into a different folder. Update pacman and other managed installations through the package manager. If something else manages the installation, start the app with `--no-self-update`. The kiosk setup already uses this switch.
- The web interface and the interactive CLI read the result from the server they are connected to. The manual command is `update.check`. The `system.updateCheck` setting applies to the whole server. The [Docker procedure](docker/README.md#updating) keeps data and settings.

#### Building and releasing from a tag

Every push to `main` builds temporary packages in CI. Update checks are off in development builds, which include every build from a Git clone or tag. The first stable release must be tagged `v0.0.1`. Later releases use a higher version in the form `vX.Y.Z`. Always create the tag on a commit from `main` whose latest CI run passed. Write each number without leading zeros. The highest allowed version is `255.255.65535`. The workflow rejects version `0.0.0`, pre-release versions and a return to an older release. It writes the version number into a clean checkout before the build. To build a release yourself, use the `LiberShare_X.Y.Z_source.tar.gz` attachment, which also records the SHA of the original commit. Such a build only notifies about new releases.

Before the first release, a maintainer adds a tag ruleset for `v*` that lets only maintainers create, change and delete these tags. A tag starts the workflow of its own commit with access to the signing keys, so whoever may create one can sign an update. The maintainer then creates the following environments in GitHub Actions and limits the production ones to the tag pattern `v*` under **Selected branches and tags**. Private keys belong only in the secrets of their environment.

| Environment | Setup |
| --- | --- |
| `windows-signing` | `WINDOWS_PFX_BASE64`, `WINDOWS_PFX_PASSWORD` for Windows code signing |
| `macos-signing` | `APPLE_P12_BASE64`, `APPLE_P12_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` for signing and notarization |
| `updater-signing`, `updater-test` | A separate Tauri key pair in each. Secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The matching public keys go into the repository variables `UPDATER_PUBLIC_KEY` and `UPDATER_TEST_PUBLIC_KEY`. |
| `release-draft`, `release-approval` | Require a reviewer for the second one. Check the draft ID and the digest of all attachments printed by the `upload` job. When approving, paste the displayed `ID-digest` exactly into the review comment. |

A manual run of `Release` from the `main` branch prepares two test versions from the given SHAs. The default pair is `v0.0.1` and `v0.0.2`. It needs a separate HTTPS address in the repository variable `UPDATER_TEST_FEED` that ends with `/latest.json`, and it publishes nothing. To test, install A on an isolated system and put the contents of the `files` folder of set B at the test address. Confirm the installation in A, then check the restart, the app and backend versions and that the data was kept. Repeat with a modified package and check that the installer does not start.

If an upload fails, re-run only the failed jobs of the original run. The workflow checks the files that are already uploaded and adds the missing ones. On a mismatch, an unfinished attachment or lost build outputs, a maintainer has to inspect the draft. GitHub waits 30 days for the approval. After that, delete the draft and release a higher tag. To give up a draft sooner, reject its approval or cancel its run before you delete it: a newer tag waits until that run ends. The first release has to be `v0.0.1`, so in that case a maintainer deletes the tag and pushes it again. Fix a published version by releasing a higher tag.

#### Build compatibility matrix

| Target                  | Host: Linux | Host: Windows | Host: macOS |
| ----------------------- | :---------: | :-----------: | :---------: |
| **Linux x86_64**        |  ✅ Docker  |   ✅ Docker   |  ✅ Docker  |
| **Linux aarch64**       |  ✅ Docker  |   ✅ Docker   |  ✅ Docker  |
| **Windows x86_64**      | ✅ Docker¹  |   ✅ Native   | ✅ Docker¹  |
| **Windows aarch64**     | ✅ Docker¹  |   ✅ Native   | ✅ Docker¹  |
| **macOS x86_64**        |     ❌      |      ❌       |  ✅ Native  |
| **macOS aarch64**       |     ❌      |      ❌       |  ✅ Native  |
| **macOS universal**     |     ❌      |      ❌       |  ✅ Native  |
| **Format: deb**         |     ✅      |      ✅       |     ✅      |
| **Format: rpm**         |     ✅      |      ✅       |     ✅      |
| **Format: pacman**      |     ✅      |      ✅       |     ✅      |
| **Format: appimage**    |     ✅      |      ✅       |     ✅      |
| **Format: nsis** (Win)  |     ✅      |      ✅       |     ✅      |
| **Format: msi** (Win)   |     ❌²     |      ✅       |     ❌²     |
| **Format: dmg** (macOS) |     ❌      |      ❌       |     ✅      |
| **Format: zip**         |     ✅      |      ✅       |     ✅      |

- ¹ Windows cross-compilation via `cargo-xwin` inside Docker
- ² MSI requires WiX toolset (Windows-only)

#### Running the native app

Síť, Wi-Fi, čas, hlasitost a otevírání souborů používají knihovny operačního systému. Backend už kvůli těmto funkcím nespouští `nmcli`, `ip`, `systemsetup`, PowerShell ani další systémové nástroje. Zůstávají jen tyto výjimky:

- Vlastní Windows launcher a pomocník pro získání oprávnění přes UAC.
- `pkexec` s vlastním pomocníkem na Linuxu.
- `osascript` s ověřovacím skriptem a vlastním pomocníkem na macOS. Skript používá `sh`, `mktemp`, `cp`, `codesign`, `shasum`, `awk`, `rm` a `rmdir` pro ověření a úklid privilegované kopie.
- Vlastní program v režimu `--access-probe`, který na Linuxu ověřuje přístup účtu časové služby.

Převod času na macOS čte soubor časového pásma přímo, takže kvůli proměnné `TZ` žádný další proces nespouští. Na macOS se Wi-Fi obsluhuje v procesu desktopové aplikace, která má povolenou Polohu. Výchozí aplikaci při otevření souboru spouští operační systém. Pokud se výsledek změny sítě nebo času nedá potvrdit, další zápisy zůstanou zablokované i po restartu backendu. Čtení zůstává dostupné; nepotvrzený stav se označí v rozhraní.

- **Normal mode:** Just launch the application. The backend runs silently in the background.
- **Debug mode:** Opens a built-in debug console window that shows backend log messages. Also enables the developer console in the webview (F12). Useful for troubleshooting issues.

The native app starts its backend with a private IPC connection: the main window uses Tauri commands, and the native process owns the backend's stdin/stdout pipes. It does not open an administrative HTTP/WebSocket port or put an API token in the window. The separate libp2p ports used to share files still exist.

Closing the main window waits for accepted backend work, uploads and settings writes to finish. The backend has a 30-second shutdown limit; the native parent allows up to 35 seconds before forcing an unsuccessful exit. A remaining debug window does not keep the backend running. If the backend crashes, pending requests fail; close and relaunch the application to start a new backend. Mutating requests are not automatically replayed.

The debug console receives logs only. It cannot open the private API session or receive its replies. Reloading the main window creates a new session and renews its event subscriptions; uploads belonging to the previous session are cleaned up.

The bundled backend cannot be administered by attaching a web browser or CLI to a local API port. For headless, browser or CLI operation, use the standalone mode below with its required token. Do not run a standalone backend against a data directory that the native app is currently using. `--ipc` is an internal mode for the native parent, not an unauthenticated network mode.

**How to launch debug mode:**

| Platform    | Bundle               | How to launch                                                |
| ----------- | -------------------- | ------------------------------------------------------------ |
| **Windows** | NSIS / MSI installer | Start Menu → "LiberShare - debug" shortcut (also on desktop) |
| **Windows** | ZIP                  | Run `Debug.bat`                                              |
| **Windows** | Command line         | `LiberShare.exe /debug`                                      |
| **Linux**   | DEB / RPM / AppImage | App menu → "LiberShare - debug"                              |
| **Linux**   | ZIP                  | Run `./debug.sh`                                             |
| **Linux**   | Terminal             | `./libershare --debug`                                       |
| **macOS**   | ZIP                  | Run `./debug.sh`                                             |
| **macOS**   | Terminal             | `open LiberShare.app --args --debug`                         |

### b) Run backend and frontend only (not bundled together in a native app):

#### Backend:

**On Linux / macOS:**

```sh
cd backend
./start.sh
```

**On Windows:**

```bat
cd backend
start.bat
```

By default backend starts on a random network port (ws://localhost:XXXXX) and accepts connections from localhost only. If you'd like to start it publicly, you can use parameter **--host** (0.0.0.0 means to make it public on all networks). You can also change port by **--port** and if you need secure connection (wss://), add **--secure** parameter following with **--privkey** and **--pubkey** paths for private and public key of your domain certificate. The API token is **required**: the backend refuses to start without **--token** or `LISH_TOKEN` (exit code 78) and never logs it. Use a random value, for example 32 random bytes in hex. The token travels in the URL, so any access from another machine must go over `wss://`/`https://` (**--secure**, a TLS reverse proxy or another encrypted channel).

**For example:**

```sh
export LISH_TOKEN=$(openssl rand -hex 32)
./start.sh --datadir ./data --host 0.0.0.0 --port 1158 --secure --privkey /etc/letsencrypt/live/example.com/privkey.pem --pubkey /etc/letsencrypt/live/example.com/fullchain.pem
```

##### Token environment variables

You can also provide the API token through environment variables instead of command-line arguments.

| Variable          | Used by              | Description                                                       |
| ----------------- | -------------------- | ----------------------------------------------------------------- |
| `LISH_TOKEN`      | Backend, CLI         | The API token. Required by the backend; the CLI adds it to its connection URL. |
| `VITE_LISH_TOKEN` | Frontend development | Optional, local development only: pre-fills the token in a dev build. Never set it for a build that others can load. |

##### Running from source with the login form

The frontend asks for the token in its login form, so it does not need to be put in any variable or URL.

**On Linux / macOS:**

```sh
export LISH_TOKEN=$(openssl rand -hex 32)
echo "$LISH_TOKEN"            # copy it for the login form
bun run backend/src/app.ts --port 1158   # from the repository root

# second terminal, without VITE_LISH_TOKEN / VITE_BACKEND_URL in the environment or a local .env
cd frontend
bun --bun run dev --host 127.0.0.1 --port 6003
```

**On Windows (PowerShell):**

```powershell
$env:LISH_TOKEN = bun -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
Set-Clipboard -Value $env:LISH_TOKEN
bun run backend/src/app.ts --port 1158   # from the repository root

# second terminal, without VITE_LISH_TOKEN / VITE_BACKEND_URL
cd frontend
bun --bun run dev --host 127.0.0.1 --port 6003
```

Open `http://localhost:6003`, paste the token into the login form and clear the clipboard. The development server forwards `/ws` and `/status` to the backend on port 1158. After a backend restart with a new token, enter the new value in the same form; no page reload is needed.

The CLI reads the token from `LISH_TOKEN` and never prints it:

```sh
LISH_TOKEN=... bun run cli/cli.ts --url ws://localhost:1158
```

##### Debug logging (environment variables)

If you are not a developer, please skip this.

The backend respects a few environment variables for verbose diagnostic output. None of them are required for normal operation - they exist only for development and troubleshooting.

| Variable                          | Source                                  | Description                                                                                                                |
| --------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `DEBUG`                           | External (`libp2p` / `weald` / `debug`) | Enables namespace-based debug logs from the libp2p stack. Standard `debug`-style pattern syntax (wildcards, `-` excludes). |
| `LOG_PREFIX`                      | LiberShare-specific                     | Adds a prefix to backend log lines, useful when comparing logs from multiple backend instances.                            |
| `P2PFS_SCORE_DEBUG`               | LiberShare-specific                     | Set to `1` to print a full per-peer breakdown of the gossipsub peer-scoring algorithm on each score-dump cycle. Off by default. |
| `P2PFS_TRACE_PX`                  | LiberShare-specific                     | Set to `1` to trace Peer-Exchange (PX) trust-score decisions for a small bounded set of peers (max 20). Off by default.         |
| `MEMTRACE`             | LiberShare-specific                     | Set to `0` to disable periodic memory trace logging.                                                                       |
| `MEMTRACE_INTERVAL_MS` | LiberShare-specific                     | Memory trace interval in milliseconds. Defaults to `30000`.                                                                |
| `MEMTRACE_FILE`        | LiberShare-specific                     | Memory trace output file. Defaults to `memory-trace.jsonl` in the data directory.                                          |
| `HEAP_TRIGGER`         | LiberShare-specific                     | Set to `0` to disable heap snapshot trigger support.                                                                       |

`DEBUG` is **not** a LiberShare-defined variable — it comes from the [`debug`](https://www.npmjs.com/package/debug) convention used by libp2p (via the `weald` library). Common patterns:

- `DEBUG='libp2p:*'` — all libp2p namespaces (verbose).
- `DEBUG='libp2p:gossipsub*'` — only gossipsub.
- `DEBUG='libp2p:*,-libp2p:noise*'` — everything except noise.

**On Linux / macOS:**

```sh
DEBUG='libp2p:*' ./start.sh
```

**On Windows (PowerShell):**

```powershell
$env:DEBUG='libp2p:*'; .\start.bat
```

#### Frontend:

If you'd like to **run this software in developer mode**, you need HTTPS certificate keys.

You can either use your own certificate (e.g. from Let's Encrypt) with `--privkey` and `--pubkey` parameters, or generate a self-signed certificate:

**On Linux:**

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days $(expr '(' $(date -d 2999/01/01 +%s) - $(date +%s) + 86399 ')' / 86400) -subj "/" -keyout server.key -out server.crt
```

**On macOS:**

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days $(( ( $(date -j -f "%Y/%m/%d" "2999/01/01" +%s) - $(date +%s) + 86399 ) / 86400 )) -subj "/" -keyout server.key -out server.crt
```

**On Windows (PowerShell):**

```powershell
$days = [math]::Floor(([datetime]"2999-01-01" - (Get-Date)).TotalDays)
openssl req -x509 -newkey rsa:2048 -nodes -days $days -subj "/" -keyout server.key -out server.crt
```

... then run frontend in developer mode that connects to a specified port on backend:

**On Linux / macOS:**

With self-signed certificates in the frontend directory:

```sh
cd ../frontend
./start-dev.sh wss://localhost:1158/
```

With custom certificate paths:

```sh
cd ../frontend
./start-dev.sh wss://localhost:1158/ --privkey /etc/letsencrypt/live/example.com/privkey.pem --pubkey /etc/letsencrypt/live/example.com/fullchain.pem
```

**On Windows:**

With self-signed certificates in the frontend directory:

```bat
cd ..\frontend
start-dev.bat wss://localhost:1158/
```

With custom certificate paths:

```bat
cd ..\frontend
start-dev.bat wss://localhost:1158/ --privkey C:\certs\privkey.pem --pubkey C:\certs\fullchain.pem
```

##### Frontend development environment variables

The frontend development server can also be configured through Vite environment variables. The `start-dev` scripts set these for you when you use command-line arguments.

| Variable           | Description                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `VITE_BACKEND_URL` | Backend WebSocket URL used by the frontend, e.g. `wss://host:1158`. |
| `VITE_SSL_KEY`     | Private key path for the HTTPS development server.                  |
| `VITE_SSL_CERT`    | Certificate path for the HTTPS development server.                  |

Open your browser with parameter that allows playing sounds without user's interaction, for example in Chrome:

```sh
chrome --autoplay-policy=no-user-gesture-required
```

Navigate to: https://127.0.0.1:6003/

Browser will show the certificate error, just skip it.

## 3. Kiosk mode (Linux)

The `install-kiosk.sh` script turns a clean minimal Debian installation (netinst) into a dedicated LiberShare kiosk — the app starts automatically in fullscreen after boot with no desktop environment, login screen, or visible OS interface. This is intended for standalone devices such as TV boxes.

**Important note**: Do not run this on a machine with an existing desktop environment or other services!

**Usage:**

```sh
sudo ./install-kiosk.sh
```

After the script finishes, reboot the machine. It will boot directly into LiberShare in kiosk mode.
