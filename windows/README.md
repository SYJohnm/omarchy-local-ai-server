# Local AI Server, Windows

A tool in the tray that runs and tunes a local inference server, so neither the server
nor its settings need a terminal window left open.

This is not a port of the Omarchy widget: QML, Quickshell, systemd user units and the
bash/python probes have no Windows counterpart. It is the same idea rebuilt on
[gpui](https://crates.io/crates/gpui), and it drives **RustingStrata** rather than
llama.cpp, because that is the engine that runs these MoE models on a card too small
for them.

## What it looks like

The icon takes the state's colour and its tooltip reads `<model> · <rate>`. Its menu
holds Start, Stop, **Start on login** and Quit. A left click drops a sheet above the
notification area, which goes away as soon as you look elsewhere:

- the engine on an index tab, quiet while stopped, in the accent while running
- the model, what it is doing, and the endpoint
- **context** and **kv cache**: one click commits the next value and reloads
- gauges while it runs: how much of the model the card carries, then VRAM, CPU and the
  rate against its own best
- Start / Stop, Calibrate, and the chat page
- `Edit preset` and `Settings`, for everything the sheet does not show

It is drawn the way `Panel.qml` draws: paper with a hard offset shadow, rows ruled
underneath, keys that sink into their shadow, and the same `nf-fa-*` icons. The colours
are the system's — there the shell theme, here the Windows accent palette and
light/dark mode, both read from the registry.

## Settings

| What | Where |
|---|---|
| A model's settings | `strata-<name>.toml` in the preset folder |
| The panel's own | `%APPDATA%\local-ai-server\settings.ini` |
| Start on login | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, with `--background` |

The presets are the same files `rustingstrata serve --preset` reads and
`rustingstrata calibrate --preset` writes, so the tray and the command line cannot drift
apart: calibrate from either and both see the result.

`settings.ini`:

```ini
preset_dir = C:\Users\you\models
port = 8080
accent = system      ; or #0078d4
theme = system       ; or dark, or light
```

## Build

Needs the Rust toolchain and the Visual Studio C++ build tools.

```powershell
cargo build --release    # target\release\local-ai-server-windows.exe
cargo test
```

Put a shortcut to the binary wherever you like; **Start on login** in the tray menu
writes the Run key itself.

## Requirements

- [RustingStrata](https://github.com/RustingStudio/RustingStrata) in
  `%LOCALAPPDATA%\Programs\RustingStrata` (its installer's default). The sheet says so
  when it is missing.
- A Nerd Font for the icons. JetBrainsMono Nerd Font is what it asks for, as on Omarchy.
- `nvidia-smi` on PATH for the VRAM gauge; without it that one bar stays empty.

## Not here yet

- Only RustingStrata. llama.cpp's router mode cannot create a CUDA context on this
  machine, so it is not wired up.
- No log window: `Show log` lives in the Omarchy panel, not yet in the sheet.
- No tooltips on the rows.
