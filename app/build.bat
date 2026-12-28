@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul 2>&1

set "SCRIPT_DIR=%~dp0"
set "ROOT_DIR=%SCRIPT_DIR%.."

rem ─── Help ─────────────────────────────────────────────────────────────────

if "%~1"=="/?" goto :show_help
if "%~1"=="--help" goto :show_help
if "%~1"=="-h" goto :show_help
goto :skip_help

:show_help
echo Usage: %~nx0 [--os OS...] [--target ARCH...] [--format FMT...] [--compress LEVEL] [--help]
echo.
echo Options:
echo   --os        Operating systems to build for (combinable):
echo                 linux, windows, macos, all
echo               Default: all
echo.
echo   --target    CPU architectures to build for (combinable):
echo                 x86_64, aarch64, universal (macOS only), all
echo               Default: all
echo               'all' on macOS = x86_64 + aarch64 + universal
echo               'all' on Linux/Windows = x86_64 + aarch64
echo.
echo   --format    Output package formats (combinable):
echo                 Linux:   deb, rpm, pacman, appimage, zip
echo                 Windows: nsis, msi, zip
echo                 macOS:   dmg, zip
echo                 all (= all valid formats for chosen OS)
echo               Default: all (= all valid formats for chosen OS)
echo.
echo   --compress  Compression level for packages (default: mid):
echo                 min  = xz -1e -T0  (fastest)
echo                 mid  = xz -6e -T0  (balanced)
echo                 max  = xz -9e -T0  (smallest - high RAM usage!)
echo               AppImage always uses squashfs xz with BCJ filter (not affected).
echo               RPM uses rpmbuild native xz (without -e).
echo.
echo   --docker-rebuild  Force rebuild of the Docker image (e.g. to refresh its system packages)
echo.
echo   --help      Show this help
echo.
echo Examples:
echo   %~nx0
echo   %~nx0 --os linux --target x86_64 --format deb rpm --compress min
echo   %~nx0 --os linux --target all --format all --compress mid
echo   %~nx0 --os linux windows --target x86_64 --format all --compress max
echo   %~nx0 --os windows --target x86_64 --format nsis zip
echo.
echo Notes:
echo   - Linux and Windows builds run inside Docker (requires Docker).
echo   - macOS builds require a macOS host (no Docker).
echo   - 'all' cannot be combined with other values in the same flag.
echo   - Cross-arch Linux builds use cross-linkers (no QEMU needed).
echo   - 'universal' target creates a fat binary (macOS only, via lipo).
exit /b 0

:skip_help

rem ─── Parse arguments ──────────────────────────────────────────────────────

set "OS_LIST="
set "TARGET_LIST="
set "FORMAT_LIST="
set "COMPRESS_LEVEL=mid"
set "DOCKER_REBUILD=0"
set "MODE="

:parse_args
if "%~1"=="" goto :args_done
if "%~1"=="--os" ( set "MODE=os" & shift & goto :parse_args )
if "%~1"=="--target" ( set "MODE=target" & shift & goto :parse_args )
if "%~1"=="--format" ( set "MODE=format" & shift & goto :parse_args )
if "%~1"=="--compress" ( set "MODE=compress" & shift & goto :parse_args )
if "%~1"=="--docker-rebuild" ( set "DOCKER_REBUILD=1" & set "MODE=" & shift & goto :parse_args )
if "%~1"=="--help" goto :show_help
if "%~1"=="-h" goto :show_help

if "!MODE!"=="os" (
    set "OS_LIST=!OS_LIST! %~1"
    shift & goto :parse_args
)
if "!MODE!"=="target" (
    set "TARGET_LIST=!TARGET_LIST! %~1"
    shift & goto :parse_args
)
if "!MODE!"=="format" (
    set "FORMAT_LIST=!FORMAT_LIST! %~1"
    shift & goto :parse_args
)
if "!MODE!"=="compress" (
    set "COMPRESS_LEVEL=%~1"
    set "MODE="
    shift & goto :parse_args
)
echo Error: Unknown argument '%~1'
echo Use --help for usage.
exit /b 1

:args_done

rem ─── Defaults ─────────────────────────────────────────────────────────────

if "!OS_LIST!"=="" set "OS_LIST=all"
if "!TARGET_LIST!"=="" set "TARGET_LIST=all"
if "!FORMAT_LIST!"=="" set "FORMAT_LIST=all"

rem ─── Resolve compression level ────────────────────────────────────────────

set "ZIP_PS_LEVEL="
if "!COMPRESS_LEVEL!"=="min" set "ZIP_PS_LEVEL=NoCompression"
if "!COMPRESS_LEVEL!"=="mid" set "ZIP_PS_LEVEL=Fastest"
if "!COMPRESS_LEVEL!"=="max" set "ZIP_PS_LEVEL=Optimal"
if "!ZIP_PS_LEVEL!"=="" (
    echo Error: Invalid --compress value '!COMPRESS_LEVEL!' ^(use: min, mid, max^)
    exit /b 1
)

rem ─── Validate inputs ─────────────────────────────────────────────────────

rem Validate OS values
for %%o in (!OS_LIST!) do (
    if not "%%o"=="linux" if not "%%o"=="windows" if not "%%o"=="macos" if not "%%o"=="all" (
        echo Error: Unknown OS '%%o'. Valid: linux, windows, macos, all
        exit /b 1
    )
)

rem Validate target values
for %%t in (!TARGET_LIST!) do (
    if not "%%t"=="x86_64" if not "%%t"=="aarch64" if not "%%t"=="universal" if not "%%t"=="all" (
        echo Error: Unknown target '%%t'. Valid: x86_64, aarch64, universal, all
        exit /b 1
    )
)

rem Validate format values
for %%f in (!FORMAT_LIST!) do (
    if not "%%f"=="deb" if not "%%f"=="rpm" if not "%%f"=="pacman" if not "%%f"=="appimage" if not "%%f"=="nsis" if not "%%f"=="msi" if not "%%f"=="dmg" if not "%%f"=="zip" if not "%%f"=="all" (
        echo Error: Unknown format '%%f'. Valid: deb, rpm, pacman, appimage, nsis, msi, dmg, zip, all
        exit /b 1
    )
)

rem Check 'all' not combined with other values
call :check_all_combined "os" !OS_LIST!
if not "!errorlevel!"=="0" exit /b 1
call :check_all_combined "target" !TARGET_LIST!
if not "!errorlevel!"=="0" exit /b 1
call :check_all_combined "format" !FORMAT_LIST!
if not "!errorlevel!"=="0" exit /b 1

rem ─── Expand 'all' ────────────────────────────────────────────────────────

rem Expand 'all' for OS (always includes all 3; macOS will be skipped on non-macOS hosts)
for %%o in (!OS_LIST!) do if "%%o"=="macos" (
    echo Error: macOS packages require a macOS host.
    exit /b 1
)
echo !OS_LIST! | findstr /i "all" >nul && set "OS_LIST=linux windows macos"

rem Note: target 'all' is expanded per-OS in the build loop
rem Note: FORMAT_LIST 'all' is expanded per-OS in the build loop

rem ─── Match formats with the requested OSes ───────────────────────────────

for %%f in (!FORMAT_LIST!) do (
    set "_fmt_ok=0"
    for %%o in (!OS_LIST!) do (
        call :resolve_formats_for_os "%%o" "%%f" _os_fmts
        if defined _os_fmts set "_fmt_ok=1"
    )
    if "!_fmt_ok!"=="0" (
        echo Error: Format '%%f' is not valid for any requested OS
        exit /b 1
    )
)
rem An OS that none of the requested formats belongs to has nothing to package, so do not compile it.
set "_os_with_formats="
for %%o in (!OS_LIST!) do (
    call :resolve_formats_for_os "%%o" "!FORMAT_LIST!" _os_fmts
    if defined _os_fmts (
        set "_os_with_formats=!_os_with_formats! %%o"
    ) else (
        echo Skipping %%o: no requested format is for this OS
    )
)
set "OS_LIST=!_os_with_formats!"

rem ─── Detect host ──────────────────────────────────────────────────────────

set "HOST_OS=windows"
rem Windows PowerShell started below PowerShell 7 inherits its module path and cannot load the signing cmdlets.
set "SIGN_POWERSHELL=powershell.exe"
where pwsh.exe >nul 2>&1 && set "SIGN_POWERSHELL=pwsh.exe"
if "%PROCESSOR_ARCHITECTURE%"=="AMD64" ( set "HOST_ARCH=x86_64" ) else (
    if "%PROCESSOR_ARCHITECTURE%"=="ARM64" ( set "HOST_ARCH=aarch64" ) else (
        set "HOST_ARCH=x86_64"
    )
)

rem ─── Check prerequisites ─────────────────────────────────────────────────

rem Check if Windows builds are requested
set "_NEEDS_WINDOWS=0"
for %%o in (!OS_LIST!) do if "%%o"=="windows" set "_NEEDS_WINDOWS=1"
if "!_NEEDS_WINDOWS!"=="1" (
    where cargo >nul 2>&1 || ( echo Error: cargo/Rust is required. Install from https://rustup.rs & exit /b 1 )
    where bun >nul 2>&1 || ( echo Error: bun is required. Install from https://bun.sh & exit /b 1 )
    where magick >nul 2>&1 || ( echo Error: ImageMagick is required. Install from https://imagemagick.org & exit /b 1 )
    cargo tauri --version >nul 2>&1 || ( echo Error: cargo-tauri is required. Run: cargo install tauri-cli & exit /b 1 )
    rem The installers are verified with 7-Zip after a long build. A portable ZIP does not need it.
    set "_NEEDS_7ZIP=0"
    for %%f in (!FORMAT_LIST!) do for %%i in (all nsis msi) do if "%%f"=="%%i" set "_NEEDS_7ZIP=1"
    if "!_NEEDS_7ZIP!"=="1" if not exist "%ProgramFiles%\7-Zip\7z.exe" (
        where 7z >nul 2>&1 || ( echo Error: 7-Zip is required for installers. Install from https://www.7-zip.org & exit /b 1 )
    )
)

rem Vite and SvelteKit must see the same path even when a checkout uses a junction.
if "!_NEEDS_WINDOWS!"=="1" (
    set "_real_app="
    for /f "delims=" %%d in ('bun -e "process.stdout.write(require('fs').realpathSync(process.argv[1]))" "!SCRIPT_DIR!."') do set "_real_app=%%d"
    if not defined _real_app exit /b 1
    set "SCRIPT_DIR=!_real_app!\"
    set "ROOT_DIR=!SCRIPT_DIR!.."
)

rem Check if Docker is needed (for Linux builds)
set "_NEEDS_DOCKER=0"
for %%o in (!OS_LIST!) do if "%%o"=="linux" set "_NEEDS_DOCKER=1"
if "!_NEEDS_DOCKER!"=="1" (
    where docker >nul 2>&1 || ( echo Error: Docker Desktop is required for Linux builds. Install from https://www.docker.com/products/docker-desktop & exit /b 1 )
)
if "!_NEEDS_DOCKER!"=="1" (
    docker info >nul 2>&1 || goto :start_docker
)
goto :docker_ready

:start_docker
echo === Docker daemon is not running, starting Docker Desktop... ===
docker desktop start --timeout 120
if not "!errorlevel!"=="0" (
    echo Error: Failed to start Docker Desktop within 120 seconds.
    exit /b 1
)
echo === Docker Desktop is ready ===

:docker_ready

rem ─── Build Docker image ──────────────────────────────────────────────────

set "DOCKER_IMAGE=libershare-builder"
rem The image is labelled with its Dockerfile's hash, so an edited Dockerfile (e.g. a new Bun pin)
rem is never silently served by an image built from an older one.
set "_dockerfile_sum="
set "_image_sum="
if "!_NEEDS_DOCKER!"=="1" (
    for /f "skip=1 delims=" %%h in ('certutil -hashfile "!SCRIPT_DIR!Dockerfile" SHA256') do if not defined _dockerfile_sum set "_dockerfile_sum=%%h"
    if not defined _dockerfile_sum (
        echo Error: Cannot hash the Dockerfile.
        exit /b 1
    )
    for /f "delims=" %%h in ('docker image inspect -f "{{index .Config.Labels `org.libershare.dockerfile-sha256`}}" "!DOCKER_IMAGE!" 2^>nul') do set "_image_sum=%%h"
)
if "!_NEEDS_DOCKER!"=="1" (
    if "!DOCKER_REBUILD!"=="1" (
        echo === Rebuilding Docker image ^(--docker-rebuild^) ===
        docker rmi "!DOCKER_IMAGE!" 2>nul
        docker build --network=host --no-cache --label "org.libershare.dockerfile-sha256=!_dockerfile_sum!" -t "!DOCKER_IMAGE!" "!SCRIPT_DIR!."
        if not "!errorlevel!"=="0" (
            echo Error: Docker image build failed. Cannot continue with Linux builds.
            set "_NEEDS_DOCKER=0"
        )
    ) else (
        if "!_image_sum!"=="!_dockerfile_sum!" (
            echo === Docker image !DOCKER_IMAGE! already exists ^(cached^) ===
        ) else (
            echo === Building Docker image ^(missing or its Dockerfile changed^) ===
            echo     ^(first build may take a long time^)
            docker build --network=host --label "org.libershare.dockerfile-sha256=!_dockerfile_sum!" -t "!DOCKER_IMAGE!" "!SCRIPT_DIR!."
            if not "!errorlevel!"=="0" (
                echo Error: Docker image build failed. Cannot continue with Linux builds.
                set "_NEEDS_DOCKER=0"
            )
        )
    )
)

rem ─── Clean old output ────────────────────────────────────────────────────

if exist "!SCRIPT_DIR!build\release\bundle" rmdir /s /q "!SCRIPT_DIR!build\release\bundle"
if exist "!SCRIPT_DIR!icons" rmdir /s /q "!SCRIPT_DIR!icons"
if exist "!ROOT_DIR!\frontend\build" rmdir /s /q "!ROOT_DIR!\frontend\build"
if exist "!ROOT_DIR!\frontend\build\index.html" (
    echo Error: Cannot delete the old frontend build.
    exit /b 1
)
mkdir "!SCRIPT_DIR!build\release\bundle" 2>nul

rem ─── Back up files that will be modified in-place ─────────────────────────

if exist "!SCRIPT_DIR!wix-fragment-debug.wxs" (
    copy /y "!SCRIPT_DIR!wix-fragment-debug.wxs" "!SCRIPT_DIR!wix-fragment-debug.wxs.orig" >nul 2>&1
)
if exist "!SCRIPT_DIR!desktop-entry-debug.desktop" (
    copy /y "!SCRIPT_DIR!desktop-entry-debug.desktop" "!SCRIPT_DIR!desktop-entry-debug.desktop.orig" >nul 2>&1
)
if exist "!SCRIPT_DIR!desktop-entry.desktop" (
    copy /y "!SCRIPT_DIR!desktop-entry.desktop" "!SCRIPT_DIR!desktop-entry.desktop.orig" >nul 2>&1
)

rem ─── Build tracking ──────────────────────────────────────────────────────

set "_build_ok="
set "_build_fail="
set "_build_skip="
set "_build_kept="
set "_build_count=0"
set "_fail_count=0"
set "_skip_count=0"
set "_total_start=0"
call :get_timestamp _total_start

rem ─── Iterate over OS x target combinations ───────────────────────────────

for %%o in (!OS_LIST!) do (
    set "_os=%%o"

    rem Expand target 'all' per-OS
    set "_eff_targets=!TARGET_LIST!"
    if "!_os!"=="macos" (
        echo !_eff_targets! | findstr /i "all" >nul && set "_eff_targets=x86_64 aarch64 universal"
    ) else (
        echo !_eff_targets! | findstr /i "all" >nul && set "_eff_targets=x86_64 aarch64"
    )

    rem Skip macOS on Windows host
    if "!_os!"=="macos" (
        for %%t in (!_eff_targets!) do (
            call :resolve_formats_for_os "!_os!" "!FORMAT_LIST!" _skip_fmts
            for %%f in (!_skip_fmts!) do (
                set /a _build_count+=1
                set /a _skip_count+=1
                set "_build_skip=!_build_skip! !_os!/%%t/%%f"
            )
            call :print_box "SKIPPED: OS=!_os!  ARCH=%%t  (requires macOS host)"
        )
    ) else (
        for %%t in (!_eff_targets!) do (
            set "_target=%%t"

            rem Skip 'universal' for non-macOS
            if "!_target!"=="universal" (
                echo Skipping: 'universal' target is only valid for macOS
            ) else (
                echo.
                call :print_box "Building: OS=!_os!  ARCH=!_target!"
                echo.

                set "_build_start=0"
                call :get_timestamp _build_start

                set "_docker_skipped=0"
                if "!_os!"=="linux" (
                    if "!_NEEDS_DOCKER!"=="0" (
                        set "_docker_skipped=1"
                        echo Skipping: Docker image not available
                        call :resolve_formats_for_os "!_os!" "!FORMAT_LIST!" _skip_fmts
                        for %%f in (!_skip_fmts!) do (
                            set /a _build_count+=1
                            set /a _fail_count+=1
                            set "_build_fail=!_build_fail! !_os!/!_target!/%%f"
                        )
                        call :print_box "FAILED: OS=!_os!  ARCH=!_target!  (Docker image build failed)"
                    ) else (
                        call :do_docker_build "!_os!" "!_target!"
                    )
                ) else (
                    call :do_build "!_os!" "!_target!"
                )

                if "!_docker_skipped!"=="0" (
                set "_rc=!errorlevel!"

                set "_elapsed=0"
                call :elapsed_since !_build_start! _elapsed

                echo.

                rem ── Read per-format results from inner build ──
                set "_results_file=!SCRIPT_DIR!build\release\bundle\.build-results-!_os!-!_target!"
                set "_got_results=0"
                set "_failed_before=!_fail_count!"
                if exist "!_results_file!" (
                    set "_got_results=1"
                    rem Read EXPECTED line
                    set "_expected="
                    for /f "tokens=1,*" %%a in ('findstr /b "EXPECTED" "!_results_file!"') do set "_expected=%%b"
                    rem Process each expected format
                    for %%f in (!_expected!) do (
                        set /a _build_count+=1
                        set "_fmt_status=fail"
                        findstr /b /c:"OK %%f" "!_results_file!" >nul 2>&1 && set "_fmt_status=ok"
                        rem A target is published only as a whole.
                        if "!_fmt_status!"=="ok" if not "!_rc!"=="0" set "_fmt_status=kept"
                        if "!_fmt_status!"=="ok" (
                            set "_build_ok=!_build_ok! !_os!/!_target!/%%f"
                        ) else if "!_fmt_status!"=="kept" (
                            set "_build_kept=!_build_kept! !_os!/!_target!/%%f"
                            set /a _fail_count+=1
                        ) else (
                            set "_build_fail=!_build_fail! !_os!/!_target!/%%f"
                            set /a _fail_count+=1
                        )
                    )
                    del "!_results_file!" 2>nul
                )

                if "!_got_results!"=="0" set "_rc=1"
                if "!_rc!"=="0" (
                    call :print_box "Done: OS=!_os!  ARCH=!_target!  ^(!_elapsed!^)"
                ) else (
                    call :print_box "FAILED: OS=!_os!  ARCH=!_target!  ^(!_elapsed!^)"
                    if "!_fail_count!"=="!_failed_before!" (
                        set /a _build_count+=1
                        set /a _fail_count+=1
                        set "_build_fail=!_build_fail! !_os!/!_target!"
                    )
                )
                )
            )
        )
    )
)

rem ─── Restore backed up files ──────────────────────────────────────────────

if exist "!SCRIPT_DIR!wix-fragment-debug.wxs.orig" (
    move /y "!SCRIPT_DIR!wix-fragment-debug.wxs.orig" "!SCRIPT_DIR!wix-fragment-debug.wxs" >nul 2>&1
)
if exist "!SCRIPT_DIR!desktop-entry-debug.desktop.orig" (
    move /y "!SCRIPT_DIR!desktop-entry-debug.desktop.orig" "!SCRIPT_DIR!desktop-entry-debug.desktop" >nul 2>&1
)
if exist "!SCRIPT_DIR!desktop-entry.desktop.orig" (
    move /y "!SCRIPT_DIR!desktop-entry.desktop.orig" "!SCRIPT_DIR!desktop-entry.desktop" >nul 2>&1
)

rem ─── Build Summary ───────────────────────────────────────────────────────

echo.
set /a _ok_count=_build_count - _fail_count - _skip_count

set "_summary=Build Summary: !_ok_count! passed, !_fail_count! failed"
if !_skip_count! gtr 0 set "_summary=!_summary!, !_skip_count! skipped"
set "_summary=!_summary! (!_build_count! total)"
call :print_box "!_summary!"
echo.

if not "!_build_ok!"=="" (
    echo   Succeeded:
    for %%s in (!_build_ok!) do echo     + %%s
)

if not "!_build_fail!"=="" (
    echo   Failed:
    for %%f in (!_build_fail!) do echo     - %%f
)

if not "!_build_kept!"=="" (
    echo   Built but not published, because another step of the same target failed ^(see .stage-* in the output^):
    for %%s in (!_build_kept!) do echo     - %%s
)

if not "!_build_skip!"=="" (
    echo   Skipped:
    for %%s in (!_build_skip!) do echo     ~ %%s
)

echo.
echo Output: !SCRIPT_DIR!build\release\bundle\
for /f "usebackq" %%f in (`dir /b "!SCRIPT_DIR!build\release\bundle\" 2^>nul`) do (
    for %%F in ("!SCRIPT_DIR!build\release\bundle\%%f") do (
        set "_fsize=%%~zF"
        set /a "_fmb=!_fsize! / 1048576"
        echo   %%f  ^(!_fmb! MB^)
    )
)

set "_total_elapsed=0"
call :elapsed_since !_total_start! _total_elapsed
echo.
echo Total time: !_total_elapsed!

if !_fail_count! gtr 0 exit /b 1
if not defined _build_ok exit /b 1
exit /b 0

rem ═══════════════════════════════════════════════════════════════════════════
rem  Functions
rem ═══════════════════════════════════════════════════════════════════════════

rem ─── resolve_formats_for_os <os> <format_list> <result_var> ───────────────
rem Expands 'all' into concrete format list for an OS, or filters to valid formats

:resolve_formats_for_os
setlocal EnableDelayedExpansion
set "_rffo_os=%~1"
set "_rffo_list=%~2"
set "_rffo_result="

rem Check if list contains 'all'
echo !_rffo_list! | findstr /i "all" >nul && (
    if "!_rffo_os!"=="linux" set "_rffo_result=deb rpm pacman appimage zip"
    if "!_rffo_os!"=="windows" set "_rffo_result=nsis msi zip"
    if "!_rffo_os!"=="macos" set "_rffo_result=dmg zip"
    goto :rffo_done
)

rem Filter to valid formats for this OS
set "_rffo_valid="
if "!_rffo_os!"=="linux" set "_rffo_valid=deb rpm pacman appimage zip"
if "!_rffo_os!"=="windows" set "_rffo_valid=nsis msi zip"
if "!_rffo_os!"=="macos" set "_rffo_valid=dmg zip"
for %%f in (!_rffo_list!) do (
    for %%v in (!_rffo_valid!) do (
        if "%%f"=="%%v" set "_rffo_result=!_rffo_result! %%f"
    )
)

:rffo_done
endlocal & set "%~3=%_rffo_result%"
exit /b 0

rem ─── do_docker_build <os> <arch> ─────────────────────────────────────────
rem Runs the build inside Docker (for Linux targets)

:do_docker_build
setlocal EnableDelayedExpansion
set "_os=%~1"
set "_arch=%~2"

rem Compose --format args for inner script
set "INNER_FORMAT_ARGS="
if not "!FORMAT_LIST!"=="" set "INNER_FORMAT_ARGS=--format !FORMAT_LIST!"

rem --init: tini as PID 1 forwards signals to the entire process group
rem exec: build script replaces sh, becoming tini's direct child
rem A checkout older than .gitattributes can still have shell scripts with CRLF, which sh cannot run.
set "LISH_EXPECTED_UPDATE_MODE=auto"
if defined LISH_UPDATE_MODE set "LISH_EXPECTED_UPDATE_MODE=!LISH_UPDATE_MODE!"
docker run --rm --init ^
    -e LISH_UPDATE_MODE -e LISH_EXPECTED_UPDATE_MODE ^
    --network=host ^
    -v "!ROOT_DIR!:/workspace" ^
    -v "%USERPROFILE%\.cargo\registry:/root/.cargo/registry" ^
    -v "%USERPROFILE%\.cargo\git:/root/.cargo/git" ^
    -v "%USERPROFILE%\.cache\cargo-xwin:/root/.cache/cargo-xwin" ^
    -v "%USERPROFILE%\.bun\install\cache:/root/.bun/install/cache" ^
    -e APPIMAGE_EXTRACT_AND_RUN=1 ^
    "!DOCKER_IMAGE!" ^
    sh -c "cd /workspace/app && perl -pi -e 's/\r$//' *.sh bundle-scripts/*.sh ../backend/build.sh ../frontend/build.sh && exec sh build.sh --docker-inner --inner-os !_os! --inner-arch !_arch! --compress !COMPRESS_LEVEL! !INNER_FORMAT_ARGS!"
set "_rc=!errorlevel!"
endlocal & exit /b %_rc%

rem ─── do_build <os> <arch> ─────────────────────────────────────────────────
rem Native Windows build

:do_build
setlocal EnableDelayedExpansion
set "_os=%~1"
set "_arch=%~2"

rem Determine Rust target and Bun target
if "!_os!_!_arch!"=="windows_x86_64" (
    set "RUST_TARGET=x86_64-pc-windows-msvc"
    set "BUN_TARGET=bun-windows-x64"
) else if "!_os!_!_arch!"=="windows_aarch64" (
    set "RUST_TARGET=aarch64-pc-windows-msvc"
    set "BUN_TARGET=bun-windows-arm64"
) else (
    echo Error: Unsupported OS/arch: !_os!/!_arch!
    exit /b 1
)

rem Ensure Rust target is installed
rustup target add !RUST_TARGET! >nul 2>&1

rem ── Determine formats to build ──
set "MAKE_NSIS=0"
set "MAKE_MSI=0"
set "MAKE_ZIP=0"
set "TAURI_BUNDLE_TARGETS="
for %%f in (!FORMAT_LIST!) do (
    if "%%f"=="all" (
        set "MAKE_NSIS=1"
        set "MAKE_MSI=1"
        set "MAKE_ZIP=1"
    ) else if "%%f"=="nsis" (
        set "MAKE_NSIS=1"
    ) else if "%%f"=="msi" (
        set "MAKE_MSI=1"
    ) else if "%%f"=="zip" (
        set "MAKE_ZIP=1"
    )
)
if "!MAKE_NSIS!"=="1" set "TAURI_BUNDLE_TARGETS=!TAURI_BUNDLE_TARGETS! nsis"
if "!MAKE_MSI!"=="1" set "TAURI_BUNDLE_TARGETS=!TAURI_BUNDLE_TARGETS! msi"

rem ── Compute all expected formats and write results file ──
set "_all_expected="
for %%f in (!TAURI_BUNDLE_TARGETS!) do set "_all_expected=!_all_expected! %%f"
if "!MAKE_ZIP!"=="1" set "_all_expected=!_all_expected! zip"

rem ── Output directories ──
set "BUILD_RELEASE_DIR=!SCRIPT_DIR!build\!RUST_TARGET!\release"
set "BUILD_OUTPUT_DIR=!BUILD_RELEASE_DIR!\bundle"
set "OUTPUT_DIR=!SCRIPT_DIR!build\release\bundle"
set "FINAL_DIR=!OUTPUT_DIR!\.stage-!_os!-!_arch!"
set "BUILD_RESULTS_FILE=!OUTPUT_DIR!\.build-results-!_os!-!_arch!"
echo EXPECTED!_all_expected!>"!BUILD_RESULTS_FILE!"
set "PACKAGES=!SCRIPT_DIR!scripts\package-output.ts"
call bun "!PACKAGES!" prepare "!_os!" "!_arch!" "!BUILD_OUTPUT_DIR!"
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
call :sync_product_info
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )

rem ── Build icons ──
call :build_icons
if not "!errorlevel!"=="0" (
    for %%f in (!_all_expected!) do echo FAIL %%f>>"!BUILD_RESULTS_FILE!"
    endlocal & exit /b 1
)

rem ── Build frontend ──
call :build_frontend
if not "!errorlevel!"=="0" (
    for %%f in (!_all_expected!) do echo FAIL %%f>>"!BUILD_RESULTS_FILE!"
    endlocal & exit /b 1
)

rem ── Build backend ──
call :build_backend "!BUN_TARGET!"
if not "!errorlevel!"=="0" (
    for %%f in (!_all_expected!) do echo FAIL %%f>>"!BUILD_RESULTS_FILE!"
    endlocal & exit /b 1
)

rem ── Build Tauri (binary + Tauri-native bundles) ──
set "BUNDLE_ARGS=--no-bundle"
if defined TAURI_BUNDLE_TARGETS set "BUNDLE_ARGS=--bundles!TAURI_BUNDLE_TARGETS!"
if defined WINDOWS_CERTIFICATE_THUMBPRINT set "BUNDLE_ARGS=!BUNDLE_ARGS! --config build\windows-sign.json"

set "_tauri_start=0"
call :get_timestamp _tauri_start
echo === Building Tauri app ^(target: !RUST_TARGET!^) ===
cd /d "!SCRIPT_DIR!"
set "CARGO_PROFILE_RELEASE_CODEGEN_UNITS=%NUMBER_OF_PROCESSORS%"
cargo tauri build --target !RUST_TARGET! --config tauri.windows.conf.json !BUNDLE_ARGS!
if not "!errorlevel!"=="0" (
    rem Tauri build failed - mark ALL expected formats as FAIL
    for %%f in (!_all_expected!) do echo FAIL %%f>>"!BUILD_RESULTS_FILE!"
    endlocal & exit /b 1
)
set "_tauri_elapsed=0"
call :elapsed_since !_tauri_start! _tauri_elapsed
echo === Tauri done ^(!_tauri_elapsed!^) ===

call bun "!SCRIPT_DIR!scripts\package-type.ts" windows "!_arch!" "!BUILD_RELEASE_DIR!\!PRODUCT_NAME!.exe"
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
if defined TAURI_BUNDLE_TARGETS (
    call bun "!PACKAGES!" collect "!_os!" "!_arch!" "!BUILD_OUTPUT_DIR!" !TAURI_BUNDLE_TARGETS!
    if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
    call bun "!SCRIPT_DIR!scripts\windows-package.ts" "!_arch!" "!BUILD_RELEASE_DIR!" "!FINAL_DIR!" !TAURI_BUNDLE_TARGETS!
    if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
    for %%f in (!TAURI_BUNDLE_TARGETS!) do echo OK %%f>>"!BUILD_RESULTS_FILE!"
)

rem ── Create ZIP ──
if "!MAKE_ZIP!"=="1" (
    call :build_zip
    if not "!errorlevel!"=="0" (
        echo FAIL zip>>"!BUILD_RESULTS_FILE!"
        endlocal & exit /b 1
    )
    echo OK zip>>"!BUILD_RESULTS_FILE!"
)

call bun "!PACKAGES!" finish "!_os!" "!_arch!" !_all_expected!
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
echo === Build complete: OS=!_os! ARCH=!_arch! ===
echo Output: !OUTPUT_DIR!\
endlocal
exit /b 0

rem ─── build_icons ──────────────────────────────────────────────────────────

:build_icons
if exist "!SCRIPT_DIR!icons\icon.png" (
    echo === Icons already built ^(cached^) ===
    exit /b 0
)
set "_icons_start=0"
call :get_timestamp _icons_start
echo === Generating icons ===
set "SVG=!ROOT_DIR!\frontend\static\favicon.svg"
if not exist "!SCRIPT_DIR!icons" mkdir "!SCRIPT_DIR!icons"
magick -background none -size 32x32 "!SVG!" "!SCRIPT_DIR!icons\32x32.png"
magick -background none -size 128x128 "!SVG!" "!SCRIPT_DIR!icons\128x128.png"
magick -background none -size 256x256 "!SVG!" "!SCRIPT_DIR!icons\128x128@2x.png"
magick -background none -size 256x256 "!SVG!" "!SCRIPT_DIR!icons\icon.png"
magick -background none -size 256x256 "!SVG!" "!SCRIPT_DIR!icons\icon.ico"
if not "!errorlevel!"=="0" exit /b 1
set "_icons_elapsed=0"
call :elapsed_since !_icons_start! _icons_elapsed
echo === Icons done ^(!_icons_elapsed!^) ===
exit /b 0

rem ─── build_frontend ──────────────────────────────────────────────────────

:build_frontend
if exist "!ROOT_DIR!\frontend\build\index.html" (
    echo === Frontend already built ^(cached^) ===
    exit /b 0
)
set "_fe_start=0"
call :get_timestamp _fe_start
echo === Building frontend ===
cd /d "!ROOT_DIR!\frontend"
call build.bat
if not "!errorlevel!"=="0" exit /b 1
set "_fe_elapsed=0"
call :elapsed_since !_fe_start! _fe_elapsed
echo === Frontend done ^(!_fe_elapsed!^) ===
exit /b 0

rem ─── build_backend <bun_target> ──────────────────────────────────────────

:build_backend
setlocal EnableDelayedExpansion
set "BUN_TGT=%~1"
set "_be_start=0"
call :get_timestamp _be_start
echo === Building backend ^(target: !BUN_TGT!^) ===
cd /d "!ROOT_DIR!\backend"
call bun scripts\check-native-runtime.ts "!BUN_TGT!"
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
if exist build rmdir /s /q build
call bun i --frozen-lockfile
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
mkdir build
call bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --no-compile-autoload-package-json --no-compile-autoload-tsconfig --target !BUN_TGT! src/network-helper.ts src/native/worker-runtime.ts src/system-network-corewlan-worker.js --define LISH_NATIVE_WORKER_ENTRY=\"./native/worker-runtime.ts\" --define LISH_COREWLAN_WORKER_ENTRY=\"./system-network-corewlan-worker.js\" --outfile build\lish-network-helper.exe
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
call bun scripts\set-windows-gui-subsystem.ts build\lish-network-helper.exe
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
if defined WINDOWS_CERTIFICATE_THUMBPRINT (
    "!SIGN_POWERSHELL!" -NoProfile -NonInteractive -File scripts\sign-windows-binary.ps1 -Path build\lish-network-helper.exe -Thumbprint "!WINDOWS_CERTIFICATE_THUMBPRINT!"
    if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
) else echo WARNING: network helper is unsigned and will remain read-only
for /f "tokens=*" %%h in ('bun -e "const fs=require('fs'),c=require('crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "!ROOT_DIR!\backend\build\lish-network-helper.exe"') do set "HELPER_HASH=%%h"
if not defined HELPER_HASH ( endlocal & exit /b 1 )
call bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --no-compile-autoload-package-json --no-compile-autoload-tsconfig --target !BUN_TGT! src/network-helper-windows-launcher.ts --outfile build\lish-network-launcher.exe --define LISH_NETWORK_HELPER_SHA256=\"!HELPER_HASH!\"
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
call bun scripts\set-windows-gui-subsystem.ts build\lish-network-launcher.exe
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
if defined WINDOWS_CERTIFICATE_THUMBPRINT (
    "!SIGN_POWERSHELL!" -NoProfile -NonInteractive -File scripts\sign-windows-binary.ps1 -Path build\lish-network-launcher.exe -Thumbprint "!WINDOWS_CERTIFICATE_THUMBPRINT!"
    if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
)
call bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-package-json --no-compile-autoload-tsconfig --target !BUN_TGT! src/app.ts src/native/worker-runtime.ts src/system-network-corewlan-worker.js --define LISH_NATIVE_WORKER_ENTRY=\"./native/worker-runtime.ts\" --define LISH_COREWLAN_WORKER_ENTRY=\"./system-network-corewlan-worker.js\" --outfile build\lish-backend.exe --define LISH_NETWORK_HELPER_SHA256=\"!HELPER_HASH!\"
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
call bun scripts\set-windows-gui-subsystem.ts build\lish-backend.exe
if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
if defined WINDOWS_CERTIFICATE_THUMBPRINT (
    "!SIGN_POWERSHELL!" -NoProfile -NonInteractive -File scripts\sign-windows-binary.ps1 -Path build\lish-backend.exe -Thumbprint "!WINDOWS_CERTIFICATE_THUMBPRINT!"
    if not "!errorlevel!"=="0" ( endlocal & exit /b 1 )
)
set "_be_elapsed=0"
call :elapsed_since !_be_start! _be_elapsed
echo === Backend done ^(!_be_elapsed!^) ===
endlocal
exit /b 0

rem ─── sync_product_info ───────────────────────────────────────────────────

:sync_product_info
set "PRODUCT_JSON=!ROOT_DIR!\shared\src\product.json"
for /f "tokens=*" %%v in ('bun -e "process.stdout.write(require(process.argv[1]).version)" "!PRODUCT_JSON!"') do set "PRODUCT_VERSION=%%v"
for /f "tokens=*" %%n in ('bun -e "process.stdout.write(require(process.argv[1]).name)" "!PRODUCT_JSON!"') do set "PRODUCT_NAME=%%n"
for /f "tokens=*" %%d in ('bun -e "process.stdout.write(require(process.argv[1]).identifier)" "!PRODUCT_JSON!"') do set "PRODUCT_IDENTIFIER=%%d"
echo Product: !PRODUCT_NAME! v!PRODUCT_VERSION! (!PRODUCT_IDENTIFIER!)

rem Generate tauri.conf.json + tauri.linux.conf.json from their *.template files
call bun "!SCRIPT_DIR!sync-config.ts"
if not "!errorlevel!"=="0" exit /b 1

rem Sync wix-fragment-debug.wxs
call bun -e "var f=require('fs'),n=process.argv[1],s=f.readFileSync(process.argv[2],'utf8').replace(/\{\{product_name\}\}/g,n);f.writeFileSync(process.argv[2],s)" "!PRODUCT_NAME!" "!SCRIPT_DIR!wix-fragment-debug.wxs"
if not "!errorlevel!"=="0" exit /b 1
exit /b 0

rem ─── build_zip ────────────────────────────────────────────────────────────

:build_zip
echo === Creating ZIP bundle ===
set "ZIP_STAGING=!FINAL_DIR!\zip_staging"
if exist "!ZIP_STAGING!" rmdir /s /q "!ZIP_STAGING!"
mkdir "!ZIP_STAGING!" || exit /b 1
copy /y "!BUILD_RELEASE_DIR!\!PRODUCT_NAME!.exe" "!ZIP_STAGING!\!PRODUCT_NAME!.exe" >nul || exit /b 1
if defined WINDOWS_CERTIFICATE_THUMBPRINT (
    "!SIGN_POWERSHELL!" -NoProfile -NonInteractive -File "!ROOT_DIR!\backend\scripts\sign-windows-binary.ps1" -Path "!ZIP_STAGING!\!PRODUCT_NAME!.exe" -Thumbprint "!WINDOWS_CERTIFICATE_THUMBPRINT!"
    if not "!errorlevel!"=="0" exit /b 1
)
copy /y "!ROOT_DIR!\backend\build\lish-backend.exe" "!ZIP_STAGING!\lish-backend.exe" >nul || exit /b 1
rem No network helper here on purpose: it may only elevate from an administrator-
rem owned directory (Program Files), and a portable ZIP runs from wherever it was
rem extracted. Host network settings are read-only in this bundle.
rem Create Debug.bat from template
powershell -NoProfile -Command "$ErrorActionPreference='Stop'; (Get-Content '!SCRIPT_DIR!bundle-scripts\Debug.bat' -Raw) -replace '\{\{product_name\}\}','!PRODUCT_NAME!' | Set-Content '!ZIP_STAGING!\Debug.bat' -NoNewline"
if not "!errorlevel!"=="0" exit /b 1
set "ZIP_ARCHIVE=!FINAL_DIR!\!PRODUCT_NAME!_!PRODUCT_VERSION!_windows_!_arch!.zip"
powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:ZIP_STAGING, $env:ZIP_ARCHIVE, [System.IO.Compression.CompressionLevel]::!ZIP_PS_LEVEL!, $false)"
if not "!errorlevel!"=="0" exit /b 1
call bun "!SCRIPT_DIR!scripts\windows-package.ts" "!_arch!" "!BUILD_RELEASE_DIR!" "!FINAL_DIR!" zip
if not "!errorlevel!"=="0" exit /b 1
rmdir /s /q "!ZIP_STAGING!"
echo === ZIP done ===
exit /b 0

rem ─── check_all_combined <flag_name> <values...> ────────────────────────

:check_all_combined
setlocal EnableDelayedExpansion
set "_flag=%~1"
shift
set "_has_all=0"
set "_count=0"
:cac_loop
if "%~1"=="" goto :cac_done
set /a _count+=1
if "%~1"=="all" set "_has_all=1"
shift
goto :cac_loop
:cac_done
if "!_has_all!"=="1" if !_count! gtr 1 (
    echo Error: --!_flag! 'all' cannot be combined with other values
    endlocal & exit /b 1
)
endlocal
exit /b 0

rem ─── print_box <message> ──────────────────────────────────────────────────

:print_box
setlocal EnableDelayedExpansion
set "_msg=%~1"
call :strlen _msg _len
set "_border="
for /l %%i in (1,1,!_len!) do set "_border=!_border!="
echo +==!_border!==+
echo ^|  !_msg!  ^|
echo +==!_border!==+
endlocal
exit /b 0

rem ─── strlen <var_name> <result_var> ───────────────────────────────────────

:strlen
setlocal EnableDelayedExpansion
set "_str=!%~1!"
set "_l=0"
:strlen_loop
if not "!_str:~%_l%,1!"=="" ( set /a _l+=1 & goto :strlen_loop )
endlocal & set "%~2=%_l%"
exit /b 0

rem ─── get_timestamp <result_var> ───────────────────────────────────────────
rem Returns seconds since midnight (good enough for elapsed time)

:get_timestamp
setlocal EnableDelayedExpansion
for /f "tokens=1-3 delims=:.," %%a in ("!TIME: =0!") do (
    set /a "_h=1%%a %% 100"
    set /a "_m=1%%b %% 100"
    set /a "_s=1%%c %% 100"
    set /a "_ts=_h * 3600 + _m * 60 + _s"
)
endlocal & set "%~1=%_ts%"
exit /b 0

rem ─── elapsed_since <start_ts> <result_var> ────────────────────────────────

:elapsed_since
setlocal EnableDelayedExpansion
set "_start=%~1"
set "_now=0"
call :get_timestamp _now
set /a "_el=_now - _start"
if !_el! lss 0 set /a "_el+=86400"
if !_el! geq 60 (
    set /a "_m=_el / 60"
    set /a "_s=_el %% 60"
    set "_result=!_m!m !_s!s"
) else (
    set "_result=!_el!s"
)
endlocal & set "%~2=%_result%"
exit /b 0
