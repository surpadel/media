@echo off
cd /d "%~dp0"
echo Instalando pez-casa...
call npm install --no-fund --no-audit
if errorlevel 1 ( echo Fallo npm install. & pause & exit /b 1 )
echo.
echo Listo. Arrancando pez-casa (dejá esta ventana abierta o minimizada)...
node pez-casa.mjs
pause
