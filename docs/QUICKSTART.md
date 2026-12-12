# 891flash — Quick Start

**Leave the radio disconnected while you prepare files.** The browser app
and `ft891patch` can both work on local files. Only connect when you're
ready to test communication. A successful handshake doesn't verify the
file. Writing the wrong board or interrupting a write can leave the radio
inoperable.

## Prepare the files

1. Download the ZIP for your OS and processor and `SHA256SUMS.txt` from the
   [same release](https://github.com/fventuri/891flash/releases). Hash the one
   archive you downloaded. Compare the full digest with its row **before**
   extracting it. Stop on a mismatch.

   ```sh
   sha256sum 891flash-*.zip          # Linux
   shasum -a 256 891flash-*.zip     # macOS
   ```

   On Windows use `Get-FileHash .\891flash-*.zip -Algorithm SHA256` in PowerShell.
   This checks the tool download, not your radio or firmware.
2. Extract the tools, keeping `patches/` beside the executables. Get Yaesu's
   **FT-891 update and matching upgrade manual** separately. Unzip that update
   to a clean private folder. Don't mix versions or leave old patched files
   there. Store outputs elsewhere.
3. Pick the board(s) deliberately. No patch is required for stock firmware.
   For a mod, check [the catalog](https://github.com/fventuri/891flash/blob/main/patches/README.md)
   or the included `patches/README.md` for **all** required boards. For example,
   the voltmeter needs both MAIN and PANEL. Each is a separate operation.

| Board | Example official file | What the CLI writer takes |
| --- | --- | --- |
| MAIN | `AH065_M_V0110.SFL` | decoded MAIN `.bin` (393,216 bytes) |
| PANEL (LCD) | `AH065_P_V0101.SFL` | decoded PANEL `.bin` (393,216 bytes) |
| DSP | `AH065_V0205.dat` | the boot table `.dat`, not a decoded memory dump |

**MAIN and PANEL have the same size.** Identify each file by its source
and hash. Keep the originals and record the versions. Back up settings
separately because reinstalling firmware won’t restore them. Check [open issues](https://github.com/fventuri/891flash/issues)
for your version, including target checks, erase timeouts and readback.

## Option A — browser

1. Run `891flash.exe` on Windows or `./891flash` on macOS/Linux. The launcher
   serves the app at `http://localhost:8891/`. Keep it running. For serial
   access use a desktop browser with Web Serial, such as Chrome or Edge.
2. **Firmware folder** → **Choose folder…** Select the clean Yaesu folder and
   check each filename shown. A `.bin` takes precedence over a matching
   `.SFL`. The app can decode SFL on demand or download a BIN for later.
3. **Patches** is optional. Bundled patches load automatically. **Add a
   folder…** adds other JSON files; previously loaded filenames win. Tick
   the desired set together and review the targets. If a patch doesn't
   target a board it won't modify that board. Check the patch count for
   your selected target; zero means stock only if you started with stock.
4. Stop here to explore offline. To test communication, follow the
   [connection checklist](#connecting-a-radio). Choose **Select port…**, select
   the matching **Flash** target and leave **Dry run** checked before clicking
   **Connect & Flash**. This skips image construction and the erase/write;
   it does **not** test the selected patches.

Launcher options: `-port 9000` changes the port, `-no-open` suppresses automatic
browser launch, and `-patches DIR` specifies the local patch directory.

## Option B — command line

From the extracted tool directory, set `FW` to your private input directory
and `OUT` to a **different**, empty private directory. This example prepares
one MAIN-only mod. For stock, stop after decode. For DSP, skip decode entirely.

```sh
./ft891patch decode -in "$FW/AH065_M_V0110.SFL" -out "$OUT/main.bin"
./ft891patch patch -in "$OUT/main.bin" -patch patches/ft891_bandupdown.patch.json \
  -out "$OUT/main-bandupdown.bin"
```

For a stack, repeat `-patch` in **one invocation per board**, with a patch
for that board first. Don't chain output files. Patching an SFL directly
produces another SFL even if you name it `.bin`. Decode before using the CLI
writer. Review the input, applied/skipped patches and output hash each time.

## Connecting a radio

Follow the applicable Yaesu instructions for stable power, cabling, switch
changes and resets. Close other CAT software. Identify the **Enhanced**
CP210x USB serial port. It may not be the first port listed. Remove power
before setting the switch. Check that the entry indication, the selected
file and the target in the app all match the board you intend to update.

| Board | Programming entry |
| --- | --- |
| MAIN | Rear PGM switch LEFT; apply DC without pressing POWER. Display stays blank. |
| PANEL | PGM RIGHT; hold [PWR/LOCK]+[BAND]+[FAST] at power-on. TX/BUSY LED orange. |
| DSP | PGM RIGHT; hold [PWR/LOCK]+[F]+[C] at power-on. Look for DSP WRITE MODE. |

For a CLI handshake only, replace the example port and use the flag for the
board in programming mode. Listing ports and probing the radio are separate
commands. The CLI does **not** default to a dry run.

```sh
./ft891flash --list
./ft891flash --main --dry-run /dev/ttyUSB0
```

**Before a real write**, confirm the dry run succeeded, recheck the board,
file and port, and repeat the correct entry procedure.
Unchecking **Dry run** and clicking **Connect & Flash** authorizes a real
write. The CLI equivalent for the example is
`./ft891flash --main /dev/ttyUSB0 "$OUT/main-bandupdown.bin"`.
For other boards use `--panel PORT panel.bin` or `--dsp PORT firmware.dat`
with the matching files. Never interrupt power or USB during a write.

On a timeout or unexpected response after a write starts, assume the board
state is unknown. Don't retry blindly or proceed to the next board. Preserve
the log privately and consult the applicable recovery/service guidance.
After a successful pass follow the board's shutdown procedure, then recheck
entry and port for the next board. Return PGM to normal with power removed
and verify normal startup and versions when finished.
