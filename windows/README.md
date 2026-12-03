# Local AI Server, Windows

A tool in the tray that runs and tunes local inference servers, so neither a server nor
its settings need a terminal window left open.

This is not a port of the Omarchy widget: QML, Quickshell, systemd user units and the
bash/python probes have no Windows counterpart. It is the same idea rebuilt on
[gpui](https://crates.io/crates/gpui), drawn the way `Panel.qml` draws and reading the
same files.

It drives **RustingStrata**, **llama.cpp** and **ollama** for chat, and **System One**
decision models beside them, with every build of each that it can find.

## The mark

The icon is the bar's llama, from the same skeletons in the same 18-unit grid and the
same stroke widths, rasterised here because a tray icon is a bitmap. One pose a state:
lying when nothing runs, rising at a start, standing when idle, **grazing** while a
prompt is read - eating the three dots as the tokens go in - galloping while the reply
comes, and sitting after a crash. Its colour carries the state too, and its tooltip the
model and the rate.

Sixteen pixels hold a mark or two digits, not both. The mark won.

## The sheet

A left click drops it above the notification area; it stays until the `-` in its corner
or another click on the icon puts it away, and it has no taskbar button because it
belongs to the icon rather than to itself. Six pages, which read before they edit:

- **Server** - engine, build, endpoint, prompt cache, prefill, and while it runs the
  gauges: how much of the model the card carries, then VRAM, CPU and the rate against
  its own best. Below them, `use in pi | Hermes | dsh`, and a line for the decision
  model.
- **Model** - the presets, then every `.gguf` the machine has, grouped by the folder it
  came from with counts. Picking one writes it a preset.
- **Tuning** - the knobs. For RustingStrata its preset; for llama.cpp the model's own
  section of `models.ini`, with the `[*]` block shown below, dimmed, because changing
  one of those changes every model. The last row is `lora`, which is there even when the
  file has no such key, because a row that appeared only once set would mean opening
  `models.ini` to set it.
- **Decision** - the System One model: its own build, its own layers, its own port.
- **Settings** - the panel's own, folder lists included.
- **Log** - what the server said, chat or decision, errors in the warning colour.

Nothing needs a file opened. A value with a fixed set cycles on a click; anything else
is typed into the row, which comes up selected so the first key replaces it. Each row
that can be changed says what changing it costs, in the words Panel.qml uses where the
flag is the same one.

## Engines

| | found in | its own |
|---|---|---|
| RustingStrata | its installer's folder, PATH | presets, calibration, expert share |
| llama.cpp | every checkout under `llama_dirs`, PATH | `models.ini`, one server a model |
| ollama | its installer's folder, PATH | `ollama list`, `OLLAMA_HOST` |
| System One | the llama.cpp builds | decision models, `/v1/systemone` |

A build is listed by the name of the folder it sits in, so three llama.cpp checkouts
read as `beellama`, `llamacpp` and `upstream-b12681` rather than three identical paths.
Nothing found by scanning is run until it is the one selected - there is no bwrap here
to sandbox a `--version` probe with.

**Decision models need a recent build.** They are in architectures an older one does not
know (`unknown model architecture: 'lfm3'`), so the default is the newest binary rather
than the first, and the build is a row on the Decision page. They run beside the chat
server: on this machine the 2B model costs 1702 MB of VRAM on the card, after which
RustingStrata simply keeps fewer experts, and nothing at all on the processor, where it
loads in a second. `layers` therefore defaults to `cpu`.

## Settings

| What | Where |
|---|---|
| A model's settings | `strata-<name>.toml`, or `models.ini` for llama.cpp |
| The panel's own | `%APPDATA%\local-ai-server\settings.json` |
| Saved prompts | `%APPDATA%\local-ai-server\slots` |
| Start on login | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, with `--background` |

```json
{
  "preset_dir": "C:\\Users\\you\\models",
  "llama_dirs": ["C:\\Users\\you\\someProjects\\llamacpp"],
  "model_dirs": [],
  "forks": [],
  "engine": "strata",
  "build": "auto",
  "port": 8080,
  "sysone_model": null,
  "sysone_build": null,
  "sysone_port": 8081,
  "sysone_ngl": 0,
  "sysone_threads": 0,
  "prompt_cache": true,
  "accent": "system",
  "theme": "system"
}
```

JSON because half of these are lists. An INI would have had to join them with a
separator that is also its comment character, and a list of paths joined into one
string is a list pretending to be a string. An older `settings.ini` is read once and
written back as JSON. `model_dirs` empty means the folders are guessed from where the
presets point; naming one takes over.

The presets are the same files `rustingstrata serve --preset` reads and
`rustingstrata calibrate --preset` writes, so the panel and the command line cannot
drift apart: calibrate from either and both see the result.

## LoRA adapters

An adapter is a few dozen megabytes that change a model's behaviour at load, without
requantising it or downloading another file - the way
[harness-hub](https://huggingface.co/harness-hub) publishes adapters trained inside a
harness. The `lora` row on the Tuning page picks one, writes it into the model's section
of `models.ini`, and restarts the server; emptying the row takes it off again.

**It reaches llama.cpp only.** RustingStrata's `--lora` is documented and accepted, but on
its own forward paths - the ones it has for Inkling 2, GLM, DeepSeek and the others - it
is ignored without a word. Measured here on `Inkling-2-Mini-IQ4_NL` with the pi adapter:
four greedy runs, `--fixed-experts`, byte-identical output with and against without.
llama.cpp applies the same adapter on the same file - the first token's five candidates
all move, and the fifth changes identity - and also says nothing about it at any
verbosity. So neither engine's log tells you whether an adapter took; the output does.

## Harness files

`use in pi | Hermes | dsh` writes the running server into the harness's own file. The
file as it was is kept beside it as `<name>.bak-local-ai`, as on Omarchy.

## Servers the panel did not start

A port being taken is not a server being there, so the panel asks what is on it:
`/props` names RustingStrata, llama.cpp answers the same route, ollama has its own, and
anything else is reported as **busy** rather than adopted. A server a previous panel
left behind is found by its port, so **Stop stops it** even though this panel has
neither its handle nor its output.

Its own servers cannot be left behind: each one runs in a job object with
`KILL_ON_JOB_CLOSE`, so whatever ends the panel ends them.

## Prompt cache

With `prompt cache` on, a conversation is not read again from scratch after a restart.
Each engine gets the mechanism it has, because they are not the same mechanism:

- **RustingStrata** is given `--prompt-cache <file>`, its own Warm Start cache. It keeps
  every conversation's prefix in that one file as the server runs, so the panel has
  nothing to save and nothing to restore - and nothing to lose if the server goes down
  without being asked.
- **llama.cpp** is given `--slot-save-path <dir>`, which only turns its `/slots`
  endpoints on. The panel writes slot 0 out before it stops the server and reads it back
  once the next one has loaded. One slot, so one conversation.

Both files are named after the model, because a server only reads back what the same
model and the same cache type wrote.

## Build

Needs the Rust toolchain and the Visual Studio C++ build tools.

```powershell
cargo build --release    # target\release\local-ai-server-windows.exe
cargo test
```

Put the binary where you like; **Start on login** in the tray menu writes the Run key
itself, with `--background` so a login start stays in the tray and says nothing.

## Requirements

- At least one engine: [RustingStrata](https://github.com/RustingStudio/RustingStrata)
  in `%LOCALAPPDATA%\Programs\RustingStrata`, a llama.cpp checkout, or ollama. The
  Server page says when there is none.
- A Nerd Font for the icons. JetBrainsMono Nerd Font is what it asks for, as on Omarchy.
- `nvidia-smi` on PATH for the VRAM gauge; without it that one bar stays empty.

## Not here yet

- One chat server at a time, beside the decision model. The Omarchy widget runs several
  instances; this does not.
- The editor is one line: no selection, no caret movement, no clipboard. Ctrl+U clears
  it and Ctrl+A selects it again.
- No rate graph: the sheet has the gauges, not the bar's hover sparkline.
