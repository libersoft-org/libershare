@echo off
setlocal
call :here
rem The .env and the bunfig.toml of the current directory belong to something else, and the second can name code to run.
bun --no-env-file --config=NUL run "%here%..\cli\makelish.ts" %*
exit /b %errorlevel%

rem The directory of this script. Outside of a called label it is the current one when the script was found through PATH by a name in quotes.
:here
set "here=%~dp0"
