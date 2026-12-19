# 891flash — Quick Start

**Leave the radio disconnected while you prepare files.** The browser app
and `ft891patch` can both work on local files. Only connect when you're
ready to test communication. A successful handshake doesn't verify the
file. Writing the wrong board or interrupting a write can leave the radio
inoperable.

## Prepare the files

These instructions cover `rwjblue/combined-fixes`. [Build the branch](https://github.com/rwjblue/891flash/tree/rwjblue/combined-fixes#build-from-source)
and use the executables under `dist/` with the `patches/` folder from the
same checkout. For the CLI examples, run from the repo root and replace
`./ft891` with `./dist/ft891` in the executable paths. If using an upstream
release instead, verify it as below and follow the included guide; the
release may lack these checks.

1. **Upstream releases only:** Download the ZIP for your OS and processor and `SHA256SUMS.txt` from the
   [same release](https://github.com/fventuri/891flash/releases). Hash the one
   archive you downloaded. Compare the full digest with its row **before**
   extracting it. Stop on a mismatch.

   ```sh
   sha256sum 891flash-*.zip          # Linux
   shasum -a 256 891flash-*.zip     # macOS
   ```

   On Windows use `Get-FileHash .\891flash-*.zip -Algorithm SHA256` in PowerShell.
   This checks the tool download, not your radio or firmware.
2. Keep `patches/` beside the extracted tools or in the repo root. Get Yaesu's
   **FT-891 update and matching upgrade manual** separately. Unzip that update
   to a clean private folder. Don't mix versions or leave old patched files
   there. Store outputs elsewhere.
3. Pick the board(s) deliberately. No patch is required for stock firmware.
   For a mod, check [the catalog](https://github.com/rwjblue/891flash/blob/rwjblue/combined-fixes/patches/README.md)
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

### Check installed versions before flashing DSP

Late-production FT-891 radios can ship with factory DSP firmware newer than
Yaesu's latest public December 2022 download (`AH065_V0205.dat`, `V02-05`) —
for example, factory **DSP `V02-08`** alongside `MAIN V01-10` and `LCD V01-01`.
**Never flash `DSP V02-05` onto a radio with factory DSP newer than `V02-05`:**
the radio will boot to the operating screen with front-panel buttons, VFO dial,
S-meter, and RX/TX locked (and re-flashing Yaesu's December 2022 package
reproduces the same lockup because it also writes `V02-05`; recovery requires
obtaining the matching newer DSP file from Yaesu Technical Support).

Standard MAIN and PANEL mods never touch DSP. Check Menu `18-01` (MAIN),
`18-02` (DSP), and `18-03` (LCD) on the radio — or run the normal-mode CAT
version check in the browser UI or `ft891flash --check-versions PORT` — before
entering programming mode.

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
4. Choose the board under **Flash** and use **Check image offline**. This
   builds the image and checks the selected patches without a serial port.
   Review the applied list. If using Quick Dial, [check its order](#patch-order).
5. To test communication, follow the [connection checklist](#connecting-a-radio).
   Choose **Select port…**, and while the radio is still powered on in normal
   mode, optionally click **Check installed versions (normal CAT)** to read
   `MAIN`, `PANEL`, and `DSP` versions before entering programming mode. Any
   board reporting a version newer than Yaesu's December 2022 package (such as
   factory `DSP V02-08`) is hard-blocked from live writes. Live DSP writes also
   require either that CAT check or explicitly confirming Menu
   `18-02 [DSP VERSION]` is `V02-05` or older. Then enter programming mode,
   confirm the target and leave **Dry run** checked before clicking
   **Connect & Flash**. The browser checks the image again and performs a
   handshake without erasing or writing.

Launcher options: `-port 9000` changes the port, `-no-open` suppresses automatic
browser launch, and `-patches DIR` specifies the local patch directory.

## Option B — command line

Set `FW` to your private input directory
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

For patching, use a full 393,216-byte MAIN/PANEL BIN or an SFL. Both
patchers require region offsets in `0x`-prefixed hex, as generated by
`ft891patch make`. An unprefixed offset could select different bytes in
the CLI and browser.

### Patch order

In this branch Quick Dial v1.4 must come first on MAIN. Its reset hook
has no `expect` bytes. The browser applies patches in list order, not click
order. If another MAIN patch is listed first, use the CLI with Quick Dial
as the first `-patch`. Rerun preflight after any change.

### Check the final image

MAIN and PANEL checks reject a reset vector that doesn't match the selected
board. DSP checks cover the boot-table length, checksum and entry point.
These checks can't tell which board you put into programming mode.

To pin the exact image, get the SHA-256 of the final patched BIN (or the
unpadded DSP DAT) from an independent trusted source. Use `main:`, `panel:`
or `dsp:` followed by the 64 hex digits. Enter it under **Flash** or set
`DIGEST` to the hex digits alone for these CLI examples:

```sh
./ft891flash --main --preflight --expect-sha256 "main:$DIGEST" "$OUT/main-bandupdown.bin"
./ft891flash --main --dry-run --expect-sha256 "main:$DIGEST" PORT "$OUT/main-bandupdown.bin"
```

The first command stays offline. The second also needs a port and the
correct programming mode. A CLI dry run without a file checks only the
handshake. Supply the same digest again when writing.

## PANEL is inquiry-only in the CLI and bundled app

Do not start a multi-board installation requiring PANEL. Both writers block
PANEL before connecting, including for stock images and even with readback
requested. Offline preflight still works. A fresh PANEL dry run checks all
four inquiries and stops before selection. A pass is **not** permission to
write. A short map is a stop, not a reason to substitute known geometry.

A native inquiry received only 32 of 117 map bytes. That does not prove a
fixed limit. A one-KiB memory read needs a still longer 1,030-byte reply,
and entering programming mode to try one would already risk erase. The
host's two stop bits don't pace replies from PANEL through MAIN. Don't
retry in the same loader session, change target to MAIN, or use an older
writer to bypass the stop.

The [hosted study](https://github.com/rwjblue/ft-891-firmware-study/issues/215)
uses separate experimental browser entries for short inquiries and writes.
It checks the exact product, unit and one 384 KiB User MAT on both dry and
live runs, without requesting the erase map. A write requires the pinned
PANEL digest, every ACK and the exact PC total below, not byte readback.
A checksum can miss compensating errors. This path is not bench-qualified
and is never a fallback. Use fresh physical entry for each attempt.

The hosted live writer, `flashPanelVerified`, accepts only an explicit
compatibility-or-full or full-required contract. There is **no production
recognizer or qualified profile**. Absent means no evidence, not detected
stock. Only deliberate compatibility can proceed. A full job stops before
selection. In synthetic tests a current, qualified relay and loader instead
require a fresh map, the exact total and every byte in one open session,
even for stock PANEL. A failed check never changes the contract. Run
`node --test cmd/891flash/*.test.mjs` offline; these ports are simulated.

The separate hosted `inspectPanelMap` diagnostic takes no image. Like
`ft891inspect`, it sends only sync, product, unit, User MAT and map inquiries.
It requires exactly 117 bytes (two length bytes), a valid checksum and all
14 expected ranges. Save the counts and first/last host read times, then
stop. It cannot identify MAIN, read firmware or qualify a later write.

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
./ft891flash --check-versions /dev/ttyUSB0                                      # normal mode (read-only CAT)
./ft891flash --main --dry-run --report main-inquiries.json /dev/ttyUSB0         # programming mode handshake
```

For an inquiry-only binary, build `go build ./cmd/ft891inspect` and use
`./ft891inspect PORT` in a fresh MAIN or PANEL boot session. It accepts no
firmware, can't select a device or clock, and has no memory-read, erase or
programming path. Stop on an unexpected result. Do not try alternate commands.

**Before a real write**, confirm the dry run succeeded, recheck the board,
file and port, and repeat the correct entry procedure.
Unchecking **Dry run** and clicking **Connect & Flash** authorizes a real
write. The CLI equivalent for the example is
`./ft891flash --main --readback /dev/ttyUSB0 "$OUT/main-bandupdown.bin"`.
For a live DSP write, pass `--installed-version` with the value read from Menu
`18-02` or `--check-versions` — for example
`./ft891flash --dsp --installed-version 02-05 PORT firmware.dat`. Passing
`--installed-version` on `--main` or `--panel` also blocks board downgrades.
Only if Yaesu Technical Support supplied a newer recovery `.dat` for a factory
`V02-08` (or other `> V02-05`) radio, also pass `--image-version VV-RR`. Never
interrupt power or USB during a write.

### Erase and verification

The MAIN writers wait up to 15 seconds for erase acknowledgement.
**Keep power on if the acknowledgement is missing.** The radio may still be
erasing. Neither writer retries or sends the image without an acknowledgement.
Don't start another operation. Once the radio is idle, follow Yaesu's
recovery instructions for the affected board.

**Experimental — one hosted MAIN write matched the expected total and all readback bytes.** See
[study #190](https://github.com/rwjblue/ft-891-firmware-study/issues/190).
In the CLI and bundled app the MCU handshake requires product
`4C03R5F61653R`, a 128-byte programming unit, one User MAT area from 0
through 0x05FFFF, and the documented 14 erase blocks. Dry runs stop before
selection. These checks identify compatible silicon, **not** a particular
radio, the MAIN vs PANEL board, or checksum coverage. Check the actual
radio and Enhanced interface and disconnect unrelated radios first.

Both MAIN writers require `--readback` (automatic in the browser) and the
December 2022 YFSW023 PC total: sum the 393,216 unsigned image bytes,
then add 0x01FE0000. The updater takes this path for MAIN and PANEL.
No extra bytes are sent or read. This is not a measured PANEL reply:
its sum and readback through MAIN's relay still need bench qualification.
At 19,200 baud the PANEL readback alone takes at least 3½ minutes.
Missing ACKs and invalid completion packets stop verification. A valid but
unexpected total still allows all 384 one-KiB comparisons in the
same session. A different total, a failed read or any differing byte is a
stop, not a retry or permission to advance boards. DSP uses neither check.

For a separate local report use `--report NEWFILE.json` before PORT or
**Download last MCU diagnostics** after an attempt. The JSON retains
validated geometry, candidate digest, timing, ACKs, totals, comparison
progress and stop phase as available. At the erase-map phase, `mapReply`
counts bytes consumed (including header and checksum), expected frame bytes
once the length is known, and elapsed milliseconds after sending the query.
First/last times describe host reads, not wire or USB timing; ignore them
when zero bytes arrived. The single 500 ms deadline never resets for a
fragment. The report excludes paths, port identity,
firmware, raw replies and exception text. Review before sharing. If an erase
was attempted, a missing ACK cannot establish that nothing was erased.

Readback cannot back up existing firmware. Programming erases flash first.

On a timeout or unexpected response after a write starts, assume the board
state is unknown. Don't retry blindly or proceed to the next board. Preserve
the log privately and consult the applicable recovery/service guidance.
After a successful pass follow the board's shutdown procedure, then recheck
entry and port for the next board. Return PGM to normal with power removed
and verify normal startup and versions when finished.
