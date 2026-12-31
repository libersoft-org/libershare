@echo off
rem See makelish.bat.
setlocal
call :here
rem Neither the .env nor the bunfig.toml of the current directory reaches the tool; see cli\build.bat.
bun --no-env-file --config=NUL run "%here%..\cli\libershare-cli.ts" %*
exit /b %errorlevel%

:here
set "here=%~dp0"
