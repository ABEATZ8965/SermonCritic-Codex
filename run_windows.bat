@echo off
setlocal
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
set PYTHONDONTWRITEBYTECODE=1
cd /d "%~dp0"
echo Starting Reformed Sermon Ollama Local AI Critic V6.4.9...
where ollama >nul 2>nul
if errorlevel 1 goto NO_OLLAMA
where py >nul 2>nul
if not errorlevel 1 goto RUN_PY
where python >nul 2>nul
if not errorlevel 1 goto RUN_PYTHON
goto NO_PYTHON
:RUN_PY
py -3 launcher.py --port 8797
goto END
:RUN_PYTHON
python launcher.py --port 8797
goto END
:NO_OLLAMA
echo.
echo Ollama is not installed or not found in PATH.
echo Please install Ollama for Windows first:
echo https://ollama.com/download/windows
start "" "https://ollama.com/download/windows"
pause
exit /b 1
:NO_PYTHON
echo.
echo Python 3 is required to run the local web server.
echo Install Python from Microsoft Store or python.org, then run this file again.
pause
exit /b 1
:END
endlocal
