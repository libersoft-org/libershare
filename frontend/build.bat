@echo off
if exist build rmdir /s /q build
call bun i --frozen-lockfile
if not "%errorlevel%"=="0" exit /b 1
call bun --bun run build
if not "%errorlevel%"=="0" exit /b 1
