@echo off
cd /d "%~dp0"
if not exist "data" mkdir "data"
node server.mjs >> "data\server.log" 2>&1
