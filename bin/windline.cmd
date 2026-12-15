@echo off
setlocal
if not defined WINDLINE_HOME set "WINDLINE_HOME=%USERPROFILE%\.windline"
bun "%WINDLINE_HOME%\core\bin\windline.ts" %*
exit /b %ERRORLEVEL%
