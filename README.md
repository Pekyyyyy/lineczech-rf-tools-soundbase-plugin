# lineczech RF Tools plugin for SoundBase

Puts lineczech RF Tools (RTL-SDR + tinySA Ultra, an app of the lineczech PDA)
into SoundBase
Desktop as a live-scan analyzer. Two kinds of device:

- **RF Tools (this computer)**: the plugin runs the RF Tools' engine itself,
  with the RTL-SDR and tinySA on this computer's USB. No PDA app needed.
  Offered while an RTL-SDR or tinySA is plugged in (or with Simulated devices on).
- **RF Tools (address)**: an RF Tools instance on the network, in the PDA app on a Mac
  or headless on a Pi (`rftool --web log`), through its web page's HTTP API
  (port 53340).

## Requires

- **macOS on Apple silicon, 13.3 or newer**, for RF Tools (this computer):
  the release zip carries the engine (`runtime/darwin-arm64/bin/rftool`) and
  `rtl_tcp` with libusb linked in (`Helpers/rtl_tcp`), so nothing to install,
  no Homebrew, no drivers. Only the plugin manifest's `darwin-arm64` is
  declared: Intel Macs and Windows have never run it.
- The RTL-SDR and the tinySA on USB. Only one program can have the dongle:
  quit the PDA app's RF Tools (or turn **RF Tools on this computer** off in the
  plugin settings and use the PDA app over the network instead).
- An RF Tools instance on the network needs nothing but its address.
- A working tree has no `runtime/` until `scripts/build-runtime.sh` builds it
  from a lineczech PDA checkout (cmake, Xcode command line tools); without it the plugin looks for
  `rftool` on PATH and in Homebrew, or the **rftool program** setting.

## How RF Tools (this computer) runs (docs/native-runtimes.md)

The engine owns USB devices that can hang mid-call when a cable comes out, so
it never runs in the plugin's process: `rftool serve` is a worker child
process (`driver/rftool-worker.js`) on loopback, port 53341 when free (open
http://localhost:53341 for the RF Tools' own page, e.g. to Calibrate), talked
to with the same client as an RF Tools instance on the network. Its stdin is a pipe of
its own (SoundBase's lifeline stays the plugin's), it stays in the plugin's
process group, and when it exits or stops answering for 15 s the device fails
and the worker and its rtl_tcp are SIGKILLed; SoundBase's next request starts
a new one. Close stops it with SIGTERM (it closes its devices), SIGKILL after
3 s.

Which rftool: the **rftool program** setting (or `SB_RFTOOL_PATH`), else the
bundled `runtime/<platform>-<arch>/`, else PATH and Homebrew. Its settings
file lives in SoundBase's data folder for the plugin (started from the PDA
app's RF Tools settings the first time); the database is the PDA app's, so
calibrations made in either are used by both. **Simulated devices** in the
plugin settings (or `SB_RFTOOL_MOCK=1`) runs it with the RF Tools' mock
RTL-SDR and tinySA.

## Why not RF Venue

The RF Tools already emulates an RF Venue Spectrum Recorder (cog menu >
General > SoundBase live scan), which SoundBase reads with no plugin. That API
only reads sweeps and sets the frequency range. The plugin uses the RF Tools'
own API instead so SoundBase can also:

| SoundBase control | RF Tools |
|---|---|
| start / stop / centre / span | its scan range (`/api/range`), snapped to the 25 kHz grid |
| Live on / off | starts / stops its continuous log (only a log SoundBase started is stopped) |
| **Scan with**: merged / RTL-SDR only / tinySA only | `scan.source` |
| **Ghost check** | `sdr.two_gain` (second SDR pass at lower gain) |
| **Skip TV channels** | `tv.skip` |
| **RTL-SDR gain** | `sdr.gain_db` (calibrate again after changing it) |
| **Start and stop**: from SoundBase / on the RF Tools only | listen-only mode leaves the RF Tools' buttons in charge |
| **Range**: set from SoundBase / the RF Tools' own | follow the range set on the PDA instead |
| **Points**: every 25 kHz bin / SoundBase's point count | all bins (8960 for 470-694 MHz), or the strongest bin per point |

Each finished pass is one sweep in SoundBase (the merged trace, dBm when
calibrated). Bins with no data and ghosts the tinySA did not confirm are
interpolated from their neighbours, as the RF Tools' exports leave them out.
SoundBase does max-hold and average itself. Settings changed on the RF Tools
(range, source, options) show up in SoundBase. Warnings in SoundBase: a missing
device, the fallback offer when one disappears, no calibration (levels in dBFS),
SDR clipping, a scan stopped on the RF Tools.

Made from the SoundBase plugin template 1.0.22
(github.com/soundbase-lab/soundbase-plugin-template) as its README says:
`npm run rename lineczech-rftool`, the products and config fields in
`soundbase-plugin.json`, `adapter.js` replaced, `main.js` and the scripts
and docs kept as they were (`docs/`, `CLAUDE.md`: the template's guide).

## Trying it

```sh
npm install
npm run doctor         # is the plugin well-formed?
npm test               # the adapter through the real shell, against a fake RF Tools
npm run manifest       # the manifest SoundBase validates
npm run smoke          # boots main.js as SoundBase does (see below)
PDA_REPO=<PDA checkout> bash scripts/build-runtime.sh   # the bundled engine, runtime/darwin-arm64
npm run pack:release   # the zip users install, runtime/ included
```

`npm test` drives the worker logic against a scripted fake rftool
(`driver/fake-rftool-bin.mjs`: crashing, exiting, wedged) and, once
`runtime/` is built, the real engine in mock mode from a read-only copy; it
says loudly when it skips that. For the smoke check with the bundled engine
and no hardware: `SB_RFTOOL_MOCK=1 SB_RFTOOL_DATA=<scratch folder> npm run
smoke`, with `scan.source = "tinysa"` in `<scratch folder>/rftool.conf` (the
smoke check waits 15 s for a trace; a merged two-gain pass takes longer).

Quit SoundBase Desktop, then start it with the plugin's parent folder:

```sh
SB_PLUGIN_DIRS="$PWD/.." open -a "SoundBase Desktop"
```

Settings > Plugins > lineczech RF Tools: **RF Tools on this computer** (on by
default), and the RF Tools addresses on the network (`localhost` for the PDA
app on the same Mac; `host:port` for another port). In Coord's plot: the live scan gear > Select a device > RF Tools, then
Live. The RF Tools' web page must be on (cog menu > General > Web page).

SoundBase's own tinySA plugins probe serial ports: turn them off in Settings >
Plugins if they get in the way of the RF Tools' tinySA on the same Mac.

## Publishing

The SoundBase Lab installs plugins from this repository's GitHub Releases.
CI (`.github/workflows/ci.yml`, the template's, macOS and Linux) runs doctor,
manifest, the tests and the smoke check on every push. A release is cut on a
Mac, because the zip carries `runtime/` built from the PDA repository, which
CI can't reach: `npm run bump <x.y.z>`, `PDA_REPO=... bash
scripts/build-runtime.sh`, `npm run pack:release`, then attach
`dist/lineczech-rftool-<x.y.z>.zip` to the GitHub Release `v<x.y.z>`.

## Files

- `adapter.js`: the device (discovery, controls, range, start/stop, traces, warnings)
- `driver/rftool-client.js`: the RF Tools' HTTP API; `driver/fake-rftool.js`: a fake for the tests
- `driver/rftool-worker.js`: RF Tools (this computer)'s worker; `driver/fake-rftool-bin.mjs`: a fake rftool program
- `scripts/build-runtime.sh`: builds `runtime/` (rftool from this repo, rtl_tcp via port/mac/build-rtl-tcp.sh, runtime.json with the commit and sha256s)
- `main.js`: the SoundBase plugin shell's bootstrap (unchanged from the template)
- `scripts/`, `docs/`, `CLAUDE.md`, `LICENSE`: the template's (BUSL-1.1 with the SoundBase plugin grant), unchanged but for `pack-release.mjs` also packing `runtime/`
- rtl_tcp in `runtime/` is GPL-2.0 (osmocom rtl-sdr, https://gitea.osmocom.org/sdr/rtl-sdr) with LGPL-2.1 libusb (https://libusb.info), run as a separate program

The SoundBase plugin SDK (`@soundbase/plugin-shell`, `@soundbase/plugin-contract`,
npm) is BUSL-1.1 with a grant for plugins that provide devices to SoundBase.
