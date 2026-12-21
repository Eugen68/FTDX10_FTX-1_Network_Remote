Firmware for the ESP32-S3 (N16R8), built from `main` by the Release workflow (`.github/workflows/release.yml`).

## Files

| File | Use |
| --- | --- |
| `network_remote-merged.bin` | A **new board**: the whole image, written at `0x0`. **It erases the settings** (Wi-Fi, passwords). |
| `network_remote_ota.bin` + `ota_data_initial.bin` | **Update** a board that is already set up: the app at `0x20000` and `ota_data_initial.bin` at `0xf000`. The settings are kept. |
| `scrie_firmware.bat` | Windows script, with Romanian prompts. It installs esptool if needed, lists the COM ports and writes either the update (option 1, settings kept) or the whole image. Put it in the same folder as the `.bin` files. |
| `SHA256SUMS` | Checksums. |

A board that already runs the firmware can also be updated over the network (OTA) with `network_remote_ota.bin`; see "OTA update" in the README.

For a new board: after writing the image, set Wi-Fi and the passwords from the serial menu over the USB-UART port. See "First-time setup and flashing" and "Interactive setup" in the README.

