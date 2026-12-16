@echo off
setlocal
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
set PYTHONDONTWRITEBYTECODE=1
cd /d "%~dp0"
echo Installing/updating local AI model: qwen3:8b
where ollama >nul 2>nul
if errorlevel 1 goto NO_OLLAMA
ollama pull qwen3:8b
echo.
echo Done. You can now run run_windows.bat
pause
exit /b 0
:NO_OLLAMA
echo.
echo Ollama is not installed or not found in PATH.
echo Please install Ollama for Windows first:
echo https://ollama.com/download/windows
start "" "https://ollama.com/download/windows"
pause
exit /b 1
