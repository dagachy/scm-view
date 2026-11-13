@echo off
rem Start the SCM View local server and open it in the browser.
cd /d "%~dp0"
start "" http://localhost:5103
python server.py --port 5103
