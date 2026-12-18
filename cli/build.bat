@echo off
cd /d "%~dp0"
if errorlevel 1 exit /b 1
if exist build rmdir /s /q build
mkdir build
for /f "tokens=*" %%n in ('bun -p "require('../shared/src/product.json').name"') do set "PRODUCT_NAME=%%n"
for /f "tokens=*" %%v in ('bun -p "require('../shared/src/product.json').version"') do set "PRODUCT_VERSION=%%v"
if not defined PRODUCT_NAME exit /b 1
if not defined PRODUCT_VERSION exit /b 1
rem The tool takes its settings from the command line and the LISH_* variables only. A .env,
rem bunfig.toml, package.json or tsconfig.json of the directory it is started in must not reach
rem it: the first would send a token kept for something else, the second can name code to run.
call bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --no-compile-autoload-package-json --no-compile-autoload-tsconfig --windows-title "%PRODUCT_NAME%" --windows-publisher "LiberSoft" --windows-version "%PRODUCT_VERSION%.0" --windows-description "%PRODUCT_NAME% command-line client" libershare-cli.ts --outfile build\libershare-cli.exe
if errorlevel 1 exit /b 1
rem Started once, so a build that cannot run fails here.
build\libershare-cli.exe --version
if errorlevel 1 exit /b 1
