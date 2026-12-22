@echo off
REM Build SpellChecked on Windows with MinGW-w64 (gcc must be on your PATH).
REM Usage:  build.bat        -> creates spellcheck.exe
REM         build.bat run    -> builds and starts the website

gcc -O2 -std=gnu11 -Wall -Wextra -o spellcheck.exe main.c spell_checker.c dictionary.c suggestion.c -lws2_32
if errorlevel 1 (
    echo.
    echo Build failed. Install MinGW-w64 ^(or MSYS2^) and make sure gcc is on your PATH.
    exit /b 1
)
echo Build OK: spellcheck.exe
if /I "%1"=="run" spellcheck.exe
