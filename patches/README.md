# FT-891 patch catalog

Start with the [Quick Start](https://github.com/rwjblue/891flash/blob/rwjblue/combined-fixes/docs/QUICKSTART.md)
(`README.md` in the extracted release). Use the catalog shipped with your
build. The **stock inputs** below are the files each patch targets **after**
decoding MAIN and PANEL. DSP uses the original `.dat` container. A patch that
lists two files needs both boards; applying it to one does not update the other.

## Choose by feature

| File | Stock inputs | Change and limitations |
| --- | --- | --- |
| `ft891_bandupdown.patch.json` | `AH065_M_V0110.bin` | Tap BAND to step up, or hold FAST and tap BAND to step down. Hold BAND alone for MODE SELECT. Band steps are inhibited during TX. [Version 1.1](../patch-src/bandupdown/) is simulator-tested only. |
| `ft891_ifshift_preserve.patch.json` | `AH065_M_V0110.bin` | Retain IF SHIFT and WIDTH across band recall, including CAT band changes. This is **not** a change to how filters are recalled on mode changes. |
| `ft891_modekeys.patch.json` | `AH065_M_V0110.bin` | Store separate A/B/C assignments for SSB, CW, DATA/RTTY and FM/AM. The first run seeds the four sets from the current assignments. Uses persistent settings space. |
| `ft891_quickdial_fine.patch.json` | `AH065_M_V0110.bin` | Add 1, 5 and 10 kHz choices to QUICK DIAL (14-01) alongside 50, 100 and 500 kHz. v1.4 [resets all three bits](https://github.com/fventuri/891flash/pull/14) and bounds the label index. Apply first on MAIN. |
| `ft891_scope.patch.json` | `AH065_M_V0110.bin` + `AH065_V0205.dat` | Read a 512-bin receive spectrum via CAT `ZS` (roughly ±24 kHz). Requires DSP patch support (v1.1.0 or later) on a radio with **Menu `18-02 [DSP VERSION]` at `V02-05` or older** — do **not** flash onto late-production radios with factory DSP newer than `V02-05` (such as `V02-08`). v1.1 [relocates the MAIN buffers](https://github.com/fventuri/891flash/pull/13). See [protocol](../docs/ZS_SCOPE_PROTOCOL.md) and [example client](../examples/README.md). |
| `ft891_voltmeter.patch.json` | `AH065_M_V0110.bin` + `AH065_P_V0101.bin` | Show the supply voltage on the operating screen (v1.1 [yields to the top-right `PLAY`/`REC`/`TOT`/`APO` status box](https://github.com/fventuri/891flash/pull/25)). Query decivolts with `RM8;`. |
| `ft891_waitdefer.patch.json` | `AH065_M_V0110.bin` | Intended to hide WAIT during FC-50 scanning. v1.3 [tracks the VFO encoder](https://github.com/fventuri/891flash/pull/12) instead of a timer. The hardware report covers an earlier version. Don't rely on the overlay to decide when to transmit. |

## Stacking

In the web app tick all desired patches together. **Quick Dial must be
first on MAIN.** The app uses list order. If another selected MAIN patch
comes earlier, use the CLI to specify the order. On the CLI start with
stock, repeat `-patch` in **one command** and choose a new output path. For
example, with the tools on PATH, from the directory containing `patches/`:

```sh
ft891patch patch -in main.bin -patch patches/ft891_bandupdown.patch.json \
  -patch patches/ft891_ifshift_preserve.patch.json -out main-bands.bin
```

The first patch must match the input for automatic target selection. Later
patches with no such target are skipped. Separate commands lose the shared
collision and dependency checks. Check the [rules](../docs/CREATING_A_PATCH.md#stacking)
and [allocation ledgers](../docs/CAVE_ALLOCATION.md): non-overlapping file
edits do not guarantee compatible runtime behavior. Older releases, including
v1.1.0, predate enforcement of `requires` and `conflicts`.

## Verify or contribute

See the [source folders](https://github.com/rwjblue/891flash/tree/rwjblue/combined-fixes/patch-src)
for per-patch build instructions and historical hardware reports. Rebuilding a
cave verifies the specified bytes, not unrelated edits, the stock input or
operation on a radio. When adding a JSON file, list it above with its target
`base_name` values in board order (MAIN, PANEL, DSP). Run `go test ./...`
from the source root to check the catalog.
