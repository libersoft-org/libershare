@echo off
rem See makelish.bat.
bun --no-env-file --config=NUL run "%~dp0..\cli\makenet.ts" %*
