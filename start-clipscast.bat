@echo off
:: Clips-Cast-YT Startup - Double-click to start all services and open the app
:: Requires Docker Desktop to be running

cd /d "%~dp0"
powershell -ExecutionPolicy Bypass -File ".\start-clipscast.ps1"
pause
