@echo off
rem The .env and the bunfig.toml of the current directory belong to something else, and the second can name code to run.
bun --no-env-file --config=NUL run "%~dp0..\cli\makelish.ts" %*
