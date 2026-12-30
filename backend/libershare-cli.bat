@echo off
rem Neither the .env nor the bunfig.toml of the current directory reaches the tool; see cli\build.bat.
bun --no-env-file --config=NUL run "%~dp0..\cli\libershare-cli.ts" %*
