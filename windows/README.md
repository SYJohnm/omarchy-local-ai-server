# Local AI Server, Windows

A tool in the tray that runs and tunes a local inference server, so neither the server
nor its settings need a terminal window left open.

This is not a port of the Omarchy widget: QML, Quickshell, systemd user units and the
bash/python probes have no Windows counterpart. It is the same idea rebuilt on
[gpui](https://crates.io/crates/gpui).

It drives **RustingStrata**, **llama.cpp** and **ollama**, and every build of each it
can find: the RustingStrata and ollama installers' folders, each checkout under
`llama_dir`, whatever is on PATH, and any binary named in `forks`. A build is listed by
the name of the folder it sits in, so three llama.cpp checkouts read as `beellama`,
`llamacpp` and `upstream-b12681` rather than three identical paths. The engine is the
index tab on the sheet and a click takes the next one; the build is a row on the Server
page. Nothing found by scanning is run until it is the one selected — there is no bwrap
here to sandbox a `--version` probe with, so nothing is probed merely for being found.

## What it looks like

The icon takes the state's colour and its tooltip reads `<model> · <rate>`. Its menu
holds Start, Stop, **Start on login** and Quit. A left click drops a sheet above the
notification area, which goes away as soon as you look elsewhere:

- the engine on an index tab, quiet while stopped, in the accent while running
- the model and what it is doing, always in view
- four pages, which read before they edit:
  - **Server** — engine, build, endpoint, prefill, and while it runs the gauges: how
    much of the model the card carries, then VRAM, CPU and the rate against its own best
  - **Model** — every model this engine offers, the loaded one ticked
  - **Tuning** — the knobs. **context** and **kv cache** commit the next value on a
    click and reload; the rest of the preset is listed under them
- Start / Stop, Calibrate (RustingStrata only), and the chat page
- nothing needs a file opened: a value with a fixed set cycles on a click, anything
  else is typed into the row - the value comes up selected, enter writes it, escape
  leaves it. `Edit preset` in the footer stays as an escape hatch, not a requirement

It is drawn the way `Panel.qml` draws: paper with a hard offset shadow, rows ruled
underneath, keys that sink into their shadow, and the same `nf-fa-*` icons. The colours
are the system's — there the shell theme, here the Windows accent palette and
light/dark mode, both read from the registry.

## Settings

| What | Where |
|---|---|
| A model's settings | `strata-<name>.toml`, or `models.ini` for llama.cpp |
| The panel's own | `%APPDATA%\local-ai-server\settings.json` |
| Start on login | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, with `--background` |

The presets are the same files `rustingstrata serve --preset` reads and
`rustingstrata calibrate --preset` writes, so the tray and the command line cannot drift
apart: calibrate from either and both see the result.

`settings.ini`:

```json
{
  "preset_dir": "C:\Users\you\models",
  "llama_dirs": ["C:\Users\you\someProjects\llamacpp"],
  "model_dirs": [],
  "forks": [],
  "engine": "strata",
  "build": "auto",
  "port": 8080,
  "accent": "system",
  "theme": "system"
}
```

JSON because half of these are lists. An INI would have had to join them with a
separator that is also its comment character, and a list of paths joined into one
string is a list pretending to be a string. An older `settings.ini` is read once and
written back as JSON. `model_dirs` empty means the folders are guessed from where the
presets point; naming one takes over.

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

## Notes

- llama.cpp is launched as one server, not through `--models-preset`: that flag only
  works in router mode, and the child the router spawns cannot create a CUDA context on
  this machine (`cudaMemGetInfo failed (out of memory)`) while the same binary run
  directly is fine. The panel builds the very flags the router would have passed it,
  `[*]` first and the model's own section over them.
- Calibration is RustingStrata's; the other two have nothing to measure.
- ollama keeps a model's settings in its own Modelfile, so its Tuning page is empty.

## Not here yet

- No log window: `Show log` lives in the Omarchy panel, not yet in the sheet.
- No tooltips on the rows.
- The editor is one line: no selection, no caret movement, no clipboard. Ctrl+U clears
  it and Ctrl+A selects it again.
- The sheet stays up until the `-` in its corner, or the tray icon, puts it away.
- llama.cpp's `models.ini` is read but not yet written: its Tuning page shows the flags
  without letting them be typed into.
