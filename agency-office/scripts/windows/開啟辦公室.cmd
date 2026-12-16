@echo off
rem 一鍵開啟 AI Agency Office：後端沒開會自動在背景啟動，並用瀏覽器打開辦公室。
cd /d "%~dp0..\.."
node integrations\claude\office-cli.mjs open
pause
