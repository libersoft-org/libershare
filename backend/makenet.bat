@echo off
rem See makelish.bat.
setlocal
call :here
bun --no-env-file --config=NUL run "%here%..\cli\makenet.ts" %*
exit /b %errorlevel%

:here
set "here=%~dp0"
