@echo off
setlocal
rem ============================================================
rem  FTDX10 / FTX-1 Network Remote - write the firmware to the ESP32-S3 (COM port)
rem  Put this file in the same folder as:
rem    network_remote_ota.bin, ota_data_initial.bin
rem    (and network_remote-merged.bin for a new board)
rem ============================================================
cd /d "%~dp0"

echo.
echo  FTDX10 / FTX-1 Network Remote - firmware writer
echo  ----------------------------------
echo  Before: close Tera Term and unplug the cable to the radio from the USB port.
echo  Connect the board to the PC on its COM port only.
echo.

rem --- Python and esptool -------------------------------------------------
set "PY=python"
where python >nul 2>nul || set "PY=py"
%PY% --version >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Python is not installed. Install it from https://www.python.org/downloads/
    echo          and tick "Add python.exe to PATH" during the install.
    goto :end
)
%PY% -m esptool version >nul 2>nul
if errorlevel 1 (
    echo esptool is missing, installing it...
    %PY% -m pip install --upgrade esptool
    if errorlevel 1 (
        echo [ERROR] Could not install esptool.
        goto :end
    )
)

rem --- The port: found automatically by the board's USB-serial chip (WCH CH343 / CH340, VID 1A86) ----------
rem Silicon Labs ports (VID 10C4) belong to the radio (CAT) and are never picked automatically:
rem the esptool reset toggles DTR/RTS, which on the radio's Standard port can key the transmitter.
set "PORT="
set "NFOUND=0"
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPDeviceID -match 'VID_1A86' -and $_.Name -match '\((COM\d+)\)' } | ForEach-Object { if ($_.Name -match '\((COM\d+)\)') { $Matches[1] } }"`) do (
    set /a NFOUND+=1
    set "PORT=%%P"
)

if "%NFOUND%"=="1" (
    echo Board found on %PORT% ^(WCH CH343/CH340 chip^).
    goto :port_ok
)

echo Serial ports found:
powershell -NoProfile -Command "Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match '\(COM\d+\)' } | ForEach-Object { '   ' + $_.Name }"
echo.
if "%NFOUND%"=="0" (
    echo The board was not found automatically ^(no WCH CH343/CH340 port^).
) else (
    echo Found %NFOUND% WCH ports: choose the board's one.
)
echo Do NOT choose a "Silicon Labs CP210x" port: that one belongs to the radio.
set "PORT="
set /p "PORT=Type the board port (for example COM30): "
if "%PORT%"=="" (
    echo [ERROR] No port was chosen.
    goto :end
)

:port_ok
rem --- What to write -------------------------------------------------------------
echo.
echo  1 = Update, KEEPS the Wi-Fi and passwords (recommended)
echo  2 = New board / full reset (ERASES the settings, then use the serial menu)
echo  3 = New partitions (once, when moving to the 4 MB slots), KEEPS the settings
set "MODE=1"
set /p "MODE=Choose 1, 2 or 3 (Enter = 1): "

if "%MODE%"=="2" goto :full
if "%MODE%"=="3" goto :parts

if not exist "network_remote_ota.bin" (
    echo [ERROR] network_remote_ota.bin is missing from this folder.
    goto :end
)
if not exist "ota_data_initial.bin" (
    echo [ERROR] ota_data_initial.bin is missing from this folder.
    goto :end
)
echo.
echo Writing the app to %PORT% (settings kept)...
%PY% -m esptool --chip esp32s3 -p %PORT% -b 460800 write-flash 0xf000 ota_data_initial.bin 0x20000 network_remote_ota.bin
goto :result

:parts
for %%F in (bootloader.bin partition-table.bin ota_data_initial.bin network_remote_ota.bin) do (
    if not exist "%%F" (
        echo [ERROR] %%F is missing from this folder.
        goto :end
    )
)
echo.
echo Writing the bootloader, partition table, otadata and app to %PORT% (NVS settings kept)...
%PY% -m esptool --chip esp32s3 -p %PORT% -b 460800 write-flash 0x0 bootloader.bin 0x8000 partition-table.bin 0xf000 ota_data_initial.bin 0x20000 network_remote_ota.bin
goto :result

:full
if not exist "network_remote-merged.bin" (
    echo [ERROR] network_remote-merged.bin is missing from this folder.
    goto :end
)
echo.
echo WARNING: the Wi-Fi settings and passwords will be erased.
set "OK=n"
set /p "OK=Continue? (y/n): "
if /i not "%OK%"=="y" goto :end
echo Writing the full firmware to %PORT%...
%PY% -m esptool --chip esp32s3 -p %PORT% -b 460800 write-flash 0x0 network_remote-merged.bin

:result
if errorlevel 1 (
    echo.
    echo [ERROR] The write failed.
    echo  - Check the COM port and that Tera Term is closed.
    echo  - If it says "Failed to connect": hold BOOT, press RST briefly,
    echo    release BOOT and run this file again.
) else (
    echo.
    echo [OK] Done. Press RST on the board, plug the cable to the radio back in
    echo      and reload the page in the browser with Ctrl+F5.
)

:end
echo.
pause
endlocal
