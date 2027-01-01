# Local AI Server

An Omarchy bar widget that starts, stops and monitors a local inference server —
**llama.cpp** (`llama-server`), **ollama**, **RustingStrata**, **PolyStrata**,
**Basalt** or upstream **Strata** —
with live prompt and generation throughput in the bar. One chat backend runs at a time; picking another one
while a server is running stops it first, then starts the new one as soon as it
has a model to launch. A **System One** decision model runs *alongside* it, on
its own port and its own build.

<a href="preview.png"><img src="preview.png" alt="The Server, Model, Tuning and Decision pages of the panel"></a>

In the bar it draws a small llama that takes the state of the servers: lying
while nothing runs, standing when one is up and idle, head down while a prompt
is being read, running while it generates. Beside it comes the live rate —
<img src="docs/screenshots/bar.png" height="20" alt="a llama and 24.4 t/s"> — or,
while a prompt is being read, how far along it is and how fast
(`52% - 63 t/s`). With several servers the number that are up is written small
beside the llama. Click opens the panel, right-click hides or shows the rate,
and hovering opens a card with a line a server: model, engine, both rates and a
graph of recent generation that gives the rate under the pointer.

<img src="docs/screenshots/card.png" width="326" alt="The card under the bar: three servers, their gauges and the graph of recent generation">

ollama embeds llama.cpp, so both backends log the same timing lines and one
parser handles both. ollama resolves the rates per completed request rather
than live, and exposes no prompt-progress sweep, so the widget reads the same
numbers at a lower resolution. Every other part of the page is identical.

## Install

```bash
omarchy plugin add https://github.com/SYJohnm/omarchy-local-ai-server.git --enable
```

That clones it into `~/.config/omarchy/plugins/io.github.syjohnm.local-ai-server/`,
checks the manifest and puts the widget on the bar. Move it with
`omarchy bar move io.github.syjohnm.local-ai-server --section right` (or `left`), and
update it with `omarchy plugin update io.github.syjohnm.local-ai-server`, which shows
the diff before applying.

On first open the panel runs a short **setup**: pick a backend, choose a models
folder, and start from tuning suggested for your hardware. Choices are saved to
this widget's settings in `shell.json`; run it again any time from **Re-run
setup** in Settings, or with
`qs -p /usr/share/omarchy/shell ipc call local-ai-server setup`.

## Remove

```bash
omarchy plugin remove io.github.syjohnm.local-ai-server
```

A server left running is not stopped by removing the widget — stop it from the
panel, or afterwards with
`systemctl --user stop io-github-syjohnm-local-ai-server-llamacpp` (or `-ollama`,
or `-sys1` for System One). Settings and prompt caches stay in
`~/.local/state/omarchy/io.github.syjohnm.local-ai-server/`; the caches can be several
GB, so delete that folder too if you are done with it.

## Requirements

| Needs | Notes |
|---|---|
| `llama-server` or `ollama` | The backend itself. Every build is detected; see below. |
| `bash`, `curl`, `python3`, `find` | Launch, health, model probing. |
| `bwrap` (recommended) | Sandboxes the `--version`/`--help` probe that identifies a build, so a binary you have not vouched for can be identified without being let loose. Shipped with **bubblewrap**, a dependency of flatpak. Without it, builds found by scanning are listed unidentified. |
| `systemd-run` (recommended) | Keeps the server a detached **systemd** user unit, which is what makes it survive `omarchy restart shell`. Without it the launch falls back to `setsid`. |
| `git`, `nvidia-smi` or `rocm-smi` | Optional: name builds after their checkout; VRAM-aware suggestions. |
| A Nerd Font | For the panel's icons. Omarchy installs JetBrainsMono Nerd Font and the shell draws in it, so nothing to do. |

The server runs as your user and only listens on `127.0.0.1` unless you change
the host; the panel warns when the host is not loopback, because llama-server
has no API key.

What the panel reads back from that port is bounded in bytes as well as in
seconds: every reply it keeps in memory stops at 4 MiB (`curl --max-filesize`),
so something else holding the port cannot stream until the shell runs out.

**Privileges.** The widget never uses `sudo`. Servers are launched as your own
transient **systemd user** units (`systemd-run --user`), or with `setsid` where
there is no user session. The one privileged action is **Take over**, which
stops a distribution-managed `ollama.service` so the widget can run its own in
its place; that is a system unit, so `systemctl` raises a polkit prompt and you
authorise it. It happens only when you press that button.

**What it writes.** Its own settings and prompt caches under
`~/.local/state/omarchy/io.github.syjohnm.local-ai-server/`, and this widget's
own entry in `shell.json`. Nothing else in your configuration is touched — see
*Hooks* for wiring other tools to the running server.

## Settings

Everything auto-detects; the settings exist to override.

| Setting | Default | Meaning |
|---|---|---|
| `backend` | `llamacpp` | Which server to manage. Also switchable from the panel. |
| `binary` | auto | Preferred `llama-server`; wins whenever a model is on **Auto**. |
| `altBinary` | — | An extra `llama-server` build the scan would not find on its own. |
| `ollamaBinary` | auto | The `ollama` binary. |
| `modelsDir` | auto | Probes `~/models`, `~/.cache/llama.cpp`, `~/.local/share/models`, LM Studio and jan directories. |
| `systemoneBinary` | auto | Blank uses the preferred `llama-server`. |
| `systemoneModelsDir` | auto | Blank reuses the main model scan; set it to keep decision models apart. |
| `strataBinary` | auto | RustingStrata's binary. Probes the checkout's `target/release`, `~/.local/bin` and `PATH`. |
| `polyBinary` | auto | PolyStrata's `terminal/strata.py`. Its venv, engine, tokenizer tool and packs are found beside it. |
| `strataCliBinary` | auto | Upstream Strata's `strata` launcher (`~/.local/bin`, `/usr/local/bin`, PATH). |
| `basaltBinary` | auto | Basalt's `bin/basalt` (`~/basalt`); its packs are scanned from `~/models-local/basalt`. |
| `memoryLimitGb` | — | Caps the memory of every server this widget starts. See *Memory cap*. |

Selected model, tuning values, host and port are runtime state in
`~/.local/state/omarchy/io.github.syjohnm.local-ai-server/settings.json`.

## Models and builds

Many people run more than one `llama-server` (upstream, a fork, the package).
`llama_builds.py` finds them all — install paths, `PATH`, `build/bin/` under
`~`, release archives under `~/Downloads`, and `/opt`. A fork that names its
server `beellama-server` is accepted too. Each build is identified by remote,
commit, date and GPU backend, plus the flags its `--help` accepts.

### Identifying a build runs it

Nothing on disk carries a build's version or its KV cache types: `--version`
and `--help` are the only source, so identifying a build means executing it.
That is done inside a `bwrap` sandbox — uid 65534, all capabilities dropped,
no network, no environment, read-only system paths, its own PID namespace, and
nothing of `$HOME` but the build's own directory. So a build is safe to *look*
at before you know anything about it, which is the point: you cannot judge a
fork you cannot see.

<img src="docs/screenshots/builds.png" width="382" alt="Settings, Builds: each build with its commit, its verdict and a trust button">

**Trusting a build is a separate step, and it is the one the sandbox cannot do
for you.** A trusted build runs as your server for real — your files, your
models, the network, your account. The plugin holds back anything it found by
scanning and shows a `trust to use` tag with the reason; one click approves it.

Ownership and file mode are not evidence of intent here, which is why the
plugin does not treat them as such: extracting a downloaded archive makes you
the owner of every file in it, mode 0755 and all, and the archive picks its own
directory name and can ship its own `.git`. **A forged build therefore looks
exactly like a genuine one in the list.** Trust one because you know where it
came from — not because it appears, and not all of them out of habit. A build
whose file another account on the machine can rewrite is marked `blocked` and
cannot be trusted at all, since approval could not bind what runs later.

RustingStrata's binary and PolyStrata's front go through the same gate, in the
same Builds list. They are not run to be identified (there is nothing to read
from them), but a copy found in a checkout under your home is held until you
trust it, Start and Restart refuse it until then, and one whose files another
account can rewrite is blocked. For PolyStrata that includes the engine and
the Python of its venv. Upstream Strata does not go through that gate: its
installer keeps the CLI in `~/.local/bin` and owns its engine components, so
it is run as the user's own install rather than as a build under review.

Without `bwrap` installed there is no safe way to identify an unvouched build,
so those are listed unidentified rather than run unconfined. Each build is identified by
remote, commit, date and GPU backend, plus the flags its `--help` accepts.
With more than one build the Model and Server pages show a **Build** picker;
**Auto** (the default) takes the first build that serves the model's tuning.
A configured fork path that no longer exists (or is not a runnable
llama-server) is listed as **missing** instead of being dropped silently.

The **Model** page follows the active backend: with System One selected it lists
and selects that backend's decision models (its own directory when
`systemoneModelsDir` is set), and the Tuning page stores their profile under the
model the server actually launches.

A folder that holds a projector (`mmproj`) or an external MTP draft (`...MTP...`)
beside its model is read as one package: neither file is offered as a model, and
both are picked up automatically when that model starts.

## Tuning

Tuning is per model: picking a model and changing anything creates a profile
for it; models without a profile run on the shared defaults. **Reset** drops a
profile, **Set default** makes the values on screen the seed for new models.
Profiles are keyed `backend::model`, since llama.cpp tuning is argv and ollama
tuning is environment. The Tuning page holds seven rows; a numbered tab carries
the rest, and adding a parameter opens the page that lands on.

| Row | Flag | Default |
|---|---|---|
| KV cache k / v | `--cache-type-k`, `--cache-type-v` | model's own |
| GPU layers | `--gpu-layers` | hardware suggestion |
| Flash attention | `--flash-attn` | on |
| MoE on CPU | `--cpu-moe`, `--no-repack` | off |
| Context | `--ctx-size` | hardware suggestion |
| Threads | `--threads`, `--threads-batch` | hardware suggestion |
| Batch / ubatch | `--batch-size`, `--ubatch-size` | hardware suggestion |

Optional rows, from the same **+ Add parameter** picker: slots (-np), reasoning
preserve, speculative decoding, vision projector, paste-args and environment.
Two of them show themselves: a model with a projector finds the Vision row on
the page, and an automatically-chosen draft model shows the Speculative row. A
flag the running build does not accept is dropped from the launch line and
marked **⚠ not in this build**.

`--reasoning-preserve`, `--jinja` and the other `--x, --no-x` pairs are
tri-state (`default` passes neither side); adding one from the picker offers
all three.

**Hardware suggestions** come from a probe of the machine (`hw_probe.sh`):
GPU layers, physical-thread count and a context sized to the memory that will
hold the KV cache. They are shown under the controls and applied only through
**Apply detected defaults**.

**Environment** is a list: the row opens a small editor with one row per
`NAME=value`. Values may contain spaces, quotes and backslashes; they are
stored quoted and parsed back on load, so an old space-separated string still
opens as separate rows. **Paste args** splits a whole command line into the
rows above and empties itself; an argument no flag claims stays in the field
and is still passed verbatim.

### Editing profiles by hand

`models.ini` in the state folder is the same tuning as a file. The plugin reads
it at startup, over what `settings.json` holds, and rewrites it whenever it
saves its own settings — so a hand edit survives until the next save, and a
value the panel is holding live wins over the file for that model.

The plugin asks to be told when the file changes, but Omarchy starts its shell
with `QS_DISABLE_FILE_WATCHER=1`, so in practice **an edit lands on the next
`omarchy restart shell`** rather than on save. Verified on this build: an edit
sat unapplied until the shell came back, and applied on the first read after
it.

A section with no backend named is llama.cpp's, which is what the file has
always held:

```ini
[models."/models/Qwen3.8-35B-A3B-Q4_K_M.gguf"]
model_alias = qwen3.8-35b-a3b
preferred_build = /home/u/llama.cpp/build/bin/llama-server
ctx_size = 65536

[models."/models/Qwen3.8-35B-A3B-Q4_K_M.gguf"::/home/u/turboquant/build/bin/llama-server]
cache_type_k = turbo4
```

The other backends take their id after `models.`, so one file can be tuned
differently per engine — the same model on llama.cpp and on RustingStrata are
two profiles, which is the point:

```ini
[models.rustingstrata."/models/Qwen3.8-35B-A3B-Q4_K_M.gguf"]
ctx_size = 32768
expert_ram = 9000
mmproj_mode = auto

[models.systemone."/models/Laya-Q8_0.gguf"]
threads = 4
```

Keys are the snake_case spelling of the control names, and a `::` suffix is a
build path as above. `model_alias` is the name the model answers to — the
**Model alias** row, and the section name in router mode. An older file wrote
it as `alias`, which is still read: a value somebody chose moves into
`model_alias`, and one that only repeats what the file name derives to is
dropped rather than pinned, so a renamed file stops answering to its old name. **ollama is not in this file**: its tuning is environment
variables and what it loads is a tag rather than a path, so a section keyed by a
file would misdescribe both — its profiles stay in `settings.json`. A section for
an unknown backend is dropped rather than carried forward, and emptying a
section is how you clear that profile.

## Changing something while it runs

Model and tuning are launch flags, so applying a change restarts. Once the page
no longer matches what is running, **Stop becomes Restart** and the bar mark
gains a `•`. Restart waits for running requests (**Force** to cut them off),
saves the prompt cache, restarts, and restores it once the new server answers
`/health`. Clients see refused connections during the load and should retry.

## Prompt cache

With **Keep prompt cache** on (the default), every slot's KV cache is saved on
Stop, Restart, and 20 s after the server goes idle; it is restored at the next
start. Re-reading a long prompt is what a restart costs on a small GPU;
loading the weights is not. `slot_kv.py` does the saving through llama-server's
`/slots` API. A cache saved under different tuning is rejected by the server
and the start is simply cold.

Slot files contain the prompt's token ids, so they are private by default: the
cache directory is `0700`, saved files are `0600`, and detached launches run
under `umask 077`.

A slot is the size of a context, and the cache of a model you later delete or
move is not reclaimed by anything else, so the folder grows quietly. **Settings**
shows what the caches currently occupy, and offers to remove the orphaned ones —
those whose model file is no longer on disk. Opening Settings walks the model
folders (the main ones plus System One's, since both backends save slots) and
keeps every cache backed by a model found there, under both the current and the
pre-hash file name. The offer is withheld entirely when that walk finds no
models at all, so a folder that is missing or not yet mounted cannot present
every cache as orphaned, and the removal passes the named files only, never a
pattern.

## Start on login

**Start on login** in Settings (Backend section) starts the server by itself a few seconds
after the shell comes up, so the endpoint is there without opening the panel. In
router mode that brings up the router, and every model in the preset is servable
straight away. The extra instances that have a model and the decision model,
when it is enabled, are started with it: a login brings back the whole set.

It is the widget that starts it, not a systemd unit of its own: the widget is
what resolves the build, renders the router preset from the current profiles and
owns the tuned argv, so a standalone unit would go stale the moment any of those
changed.

It fires once per shell session, so a manual **Stop** stays stopped. It waits
for the binary, the build list and the model to resolve first, and it checks the
systemd unit before launching — a server that is already up but still loading
its weights does not answer `/health` yet, and starting on that would sweep the
unit and throw away a load that was nearly finished.

If the models live on a disk that is mounted at boot, nothing special is needed:
`local-fs.target` is reached long before the shell starts. A models folder that
is still missing when this fires simply leaves the server stopped.

## Several servers at once

**Server instances** (plugin settings, default 1) is how many persistent
`llama-server` instances the widget manages. Each index gets its own transient
unit, its own port (`host:port` and the ports above it), its own model and its
own build. The Server page shows every server as a sheet -- each instance, and
the decision model -- with the engine on its tab (read from the binary that
answers on the port, so an adopted server is named for what it is), then its
address and owner, build, where it runs (GPU, CPU or both), VRAM and RAM,
context and speed, and its own Restart and Unload/Start. The Tuning page has
the same tabs: the first server keeps the full page, another instance shows its
model's profile as rows (GPU layers, context, threads, batch, slots, alias,
extra args), read at its next start. The endpoint the ports are allocated from
is `host:port` in Settings. The bar shows one number for the whole widget: generation rates are
added up, since that is what the machine is producing, while a prompt being
read is a single event and the furthest-along one is reported instead.

A model already assigned to another index is not offered again — two servers on
one model would hold the weights twice and write the same prompt-cache files.

An extra instance runs on llama.cpp unless another engine is chosen on its
sheet while it is stopped: RustingStrata, PolyStrata or Strata, when the
machine has them and, for the two forks, their build is trusted. It is launched
as the first server would be, from its model's own profile, in a unit named
after its engine. A Strata instance's model is one of its installed run
configs, picked from the same list the Strata backend's picker shows. ollama is
not offered: it is one daemon over one model store. Two large models still have to
fit on the card together. The first server's own engine is the panel-wide
backend: while it is stopped its sheet offers the same switch, over the
installed backends, and choosing one resets the Model page like any backend
change does.

A single instance in llama.cpp's **router mode**, where one process
already answers for every model in `models.ini`. Extra instances also need a
systemd user session: the `setsid` fallback has no unit to adopt or watch, so
with several servers there would be no honest way to report their state.
Lowering the number stops the instances above it, including ones left running
by a previous session.

**Remove** on an instance's sheet takes that one out, whichever it is. The
others keep their number, and with it their port and their unit: removing
instance 1 leaves instance 2 on the port it had, so nothing that calls it has
to be told. **+** uses a freed number again before making a new one, and the
model and build that number had are still there.

## Pointing an agent harness at a server

Without a router a server is one port and one model. **Profile ›** on a running
server's sheet writes that server into a harness's own configuration, as a
provider the harness can switch to (`/model` or its equivalent):

| Harness | File | What is written |
| --- | --- | --- |
| pi | `~/.pi/agent/models.json` | a provider with the model id and its context |
| omp | `~/.omp/agent/models.yml` | a provider with the model id and its context; for a model the server says reasons, the setting that lets omp's thinking level turn the reasoning on and off |
| OpenCode | `~/.config/opencode/opencode.json` | a provider with its model and limits |
| crush | `~/.config/crush/crush.json` | a provider; crush asks the server for its models |
| Hermes | `~/.hermes/config.yaml` | an entry of `providers:` with the address |
| dsh | `~/.dsh/profiles/tui/cordis.patch.yml` | `baseURL` and `model` of the `llamacpp` entry |

A server launched with a vision projector (`--mmproj` on its command line) is
written as image-capable: OpenCode's `capabilities.input`, omp's and pi's
`input` include `image`. Without one they stay text-only, which is what OpenCode
needs to know before it will send an attachment at all.

**The provider is called after the engine that answers**: `rustingstrata`,
`llamacpp`, `ollama`. A harness shows that name beside the model, so it is what
says which engine runs it. A second server of the same engine takes
`<engine>-<port>`. A provider that already pointed at the server's address
under another name -- an older `local-<port>`, or one of your own -- is the one
replaced, so the same server is never listed twice; pi's keeps what it carried
(API key, compat block), and pi's `settings.json` follows the new name where it
named the old one (default provider, thinking levels). Hermes is the exception:
other entries of its `providers:` block are left alone. dsh has no name to
choose: `llamacpp` is the plugin it loads for such a server.

**What a harness starts on is not changed.** The server is added to the list,
not made the default. Hermes's `model:` block is touched only when it already
points at this server, to keep its model name and context true.

Only the harnesses found on the machine are offered (their command is on the
PATH, or their file exists). pi, omp, OpenCode and crush get their file created
when it is missing; Hermes and dsh are edited, so they need their own first run.

The model's name is the one the server answers to (`/v1/models`), the context
the one it was started with. Nothing else in the file is touched, and the file
as it was is kept beside it with the suffix `.bak-local-ai`. The new text is
handed to the writer on its standard input, never on a command line, since a
harness's file can hold API keys; a file created here is private (`0600`).
When a rename touches pi's two files, both are prepared beside their targets
before either is replaced; if the second cannot be put in place, the first is
put back from its copy, and the panel names the file that failed (and any it
could not put back, with the copy to recover it from). A file saved by
something else meanwhile is never written over: nothing is replaced if one
changed after it was read, and a file is put back only while it still holds
what this write put there; otherwise it is left as it is and named.

A server that lists its effort levels with its model (RustingStrata) is
declared to pi as a reasoning model, its levels as pi's thinking levels.

## Decision model alongside the chat model

A System One decision model answers typed queries (Laya, Julia-1, lev) on its
own endpoint, costs almost no VRAM, and is most useful while a chat model is
loaded. It used to be a third *backend*, so choosing it stopped the chat
server — backwards for what it is. It is a companion now: **Decision model**
in Settings (Backend section) turns it on, and it runs whatever the chat side is doing,
router mode included.

**It picks its own llama.cpp build.** That is the point of it: decision models
and their endpoints need a current llama.cpp, which is exactly what someone
running an older optimised fork for chat does not have. The two servers are
separate processes with separate binaries, separate ports and separate tuning
profiles, so neither constrains the other.

Its port defaults to 8081 and is held back from the chat instances, so
`instanceCount` 2 gives the chat side 8080 and 8082 rather than colliding with
it. A settings file that had System One selected as its backend turns the
companion on and leaves chat on llama.cpp, which is what selecting it stood in
for.

**Calling it.** The endpoint is `POST /v1/systemone`. A `GET` answers `404 File
Not Found`, which reads like a missing route and is only the wrong method. One
question, answered from the logits:

```bash
curl -s http://127.0.0.1:8081/v1/systemone -H 'Content-Type: application/json' -d '{
  "state": "The user said: what time is it?",
  "questions": {
    "needs_tool": {
      "type": "choice",
      "instructions": "Does the user need a tool to answer?",
      "criteria": {
        "yes": "the answer needs live data such as the clock",
        "no":  "the model can answer from memory"
      }
    }
  }
}'
```

```json
{"model":"…/Laya-BF16.gguf",
 "answers":{"needs_tool":{"type":"choice","choice":"yes",
   "probabilities":{"yes":0.58,"no":0.42},"confidence":0.16}},
 "usage":{"input_tokens":46,"output_tokens":0}}
```

`state` is the context, `questions` is a non-empty object, and each question
needs `type` (`choice`, `score` or `noul`), `instructions` and a non-empty
`criteria`. `output_tokens` is 0 because nothing is generated: the answer is
read off the probabilities, which is why it costs almost nothing next to a
chat turn.

## When something breaks

`qs -p /usr/share/omarchy/shell ipc call local-ai-server diagnose` returns one
JSON document with everything needed to work out why a server is not running,
so neither a person nor an agent has to guess:

- **ready** — the probes that gate a launch (settings loaded, settings
  readable, capabilities, builds, adoption, systemd, model count). A "nothing
  happens when I press Start" is usually one of these.
- **binaries** — every detected build with its fork, commit and GPU, the one
  the chat side resolved to, and the decision model's.
- **servers** — one entry per managed server: port, unit name, state, owner,
  model, build, last error, and the `journalctl` command that holds its output.
- **runningNow** — what is actually running, read from `/proc`, beside what the
  page *would* launch. A mismatch means the server was adopted rather than
  started from this configuration, which is easy to chase in the wrong
  direction otherwise.
- **ignoredFlags** — flags the resolved build does not describe, which is why a
  tuning row can look set and change nothing.
- **nextLaunchArgs** — the exact argv of the next start, so it can be run by
  hand.
- **events** — the last 40 lifecycle events (`started`, `adopted`, `gone`,
  `crash`) with timestamps, because `lastError` holds one string and the next
  event overwrites it.
- **log** — the last 40 lines the server wrote.

Crashes and disappearances are also written to the shell's own log, so they
land in `qs log` beside whatever else was happening.

**A crash loop is reported rather than hidden.** The transient unit carries
`Restart=on-failure`, which keeps a server alive across a transient fault — and
hid the opposite case: a model the build cannot load cycles active → failed →
active every few seconds, and `is-active` answers "active" every time it is
asked. That read as "starting…" for the full ten-minute timeout while systemd
restarted it twenty times. The restart count is watched now: two restarts above
the count at launch means it is looping, so the unit is stopped and the reason
is read out of its journal — for example `unknown model architecture: 'lfm3'`,
which is what an older fork says about a model only current llama.cpp knows.

## Knowing when a server has gone

A server that crashed, was OOM-killed, or was stopped from a terminal is
reported as gone rather than left showing its last reading. `/health` keeps
being polled after a start answers — slowly, as a liveness check rather than a
readiness one — and three missed polls in a row (one is not enough; a server
decoding on a loaded machine can be slower than the timeout) marks it stopped
with the last meaningful line from its log. The transient unit's own state is
watched as well, which is what catches a crash during model load, when nothing
has answered `/health` yet and nothing ever will.

The rate is released a few seconds after the last token, so **idle** means
idle: it used to be cleared only by a stop, which left the rate of a request
that finished an hour ago on the bar for as long as the server ran.

## Surviving `omarchy restart shell`

The server is launched detached as a transient systemd user unit with
`Restart=on-failure` (`io-github-syjohnm-local-ai-server-<backend>`), so
`quickshell kill` does not take it down. The next widget instance re-adopts
the running server after checking its health endpoint, and reads back prompt
processing from journald. Survive-restart is always on; stop the server from
the panel first if you want it gone.

## ollama as a system service

A root-owned `ollama.service` is detected and shown, but the widget cannot stop
it on its own — the header marks it **external** and Stop is disabled. **Take
over** stops the system service (polkit asks), starts an instance the widget
controls, and serves the same model store.

## Direct llama-server and prompt cache persistence

llama.cpp models are served directly by `llama-server` — there is no relay
process of this widget's own in front of it. Switching models or changing builds
automatically drains active `/slots`, saves prompt KV caches (`slot_kv.py save`),
replaces or restarts the systemd user unit with the target model and tuned argv,
and restores the prompt cache once the health endpoint responds.

## Memory cap

`memoryLimitGb` puts `MemoryMax` on every transient unit the widget starts,
with `MemoryHigh` at 90% of it so the engine is throttled and reclaimed before
anything is killed. Blank leaves the unit uncapped.

It is worth setting on a machine whose RAM is smaller than the models it runs.
A model that does not fit does not fail: it swaps until the desktop stops
answering, which is not a state you can click your way out of. Under a cap the
unit is killed, the panel shows the failure and the journal says why. The cap
needs `systemd-run`; the `setsid` fallback has no unit to carry it.

## RustingStrata and PolyStrata

Two engines built for MoE models that do not fit in VRAM: they place the
experts across VRAM and RAM themselves, which is why neither has a GPU-layer
count or a `--n-cpu-moe`, and why a 35B-A3B model runs on an 8 GB card. They
are not llama.cpp forks — the flags differ — so each is a backend of its own
rather than an entry in the **Build** list.

Both serve the OpenAI API, both answer `/health` with llama.cpp's own
`{"status": ...}` (so the panel adopts and watches them like any other server),
and neither supports the prompt-cache persistence: RustingStrata has the
save/restore endpoints but no `GET /slots` to enumerate them through, which is
what the plugin's cache sweep needs.

The shared **Tuning** rows that apply reach each engine's own flag:

| Row | RustingStrata | PolyStrata |
|---|---|---|
| Context | `--ctx` | `--max-context` |
| Threads | `--threads` | `--threads` |
| KV cache k/v | `--k` / `--v` (`f16`, `q8`, `q4`, `q2`, `turbo*`) | `--kv`, from the **k** control only (`fp16`, `q8_0`, `q4_0`) |
| Slots | `--parallel` | `--parallel` |
| Model alias | `--alias` | the model's id in `/v1/models` |
| Expert RAM (MB) | `--max-ram` | `--ram-experts-mib` |
| Vision projector | `--mmproj` (`none` when off) | — |
| Paste args | appended to the launch line | appended to the **engine's** arguments |

**Expert RAM** is the row that matters on a machine smaller than the model: on
RustingStrata it caps the host RAM the engine owns, so it places fewer experts
in memory instead of being killed by the cap around the unit; on PolyStrata it
is the RAM held for the experts outside VRAM. Blank leaves each engine's own
default. Everything else either engine takes — `--think`, `--thinking-budget`,
`--mtp`, `--lock-experts`, `--kv-resident` — goes in the **Paste args** row,
which is stored per model like every other tuning value and passed verbatim.

Rates: RustingStrata exposes no `GET /slots` and logs no per-request timings,
so the bar shows its state but no throughput. PolyStrata's `/slots` carries
`is_processing`, so busy/idle and the restart drain work; it has no decode
counter, so no live rate comes out of it either.

**PolyStrata needs two things beside the GGUF**, and the widget produces both
at launch:

* a **run config** (`polystrata.json` in the state folder), rewritten on every
  start from the tuning the page holds, so it can never drift from the controls
  the way a file written once by `setup.py` does;
* a **tokenizer pack**, built once per model alias under the checkout's
  `packs/` and reused afterwards. A pack the project's own setup already made
  is reused when the model's **alias** matches its name — so set the alias to
  that name (`qwen36-hauhau`, say) rather than letting a second pack be built
  from the GGUF.

## Strata

Upstream [Strata](https://github.com/Niko1221/Strata) is a third engine, distinct
from the two above. Its CLI installs per user (`~/.local/bin/strata`), keeps its
engine components under `~/.local/share/strata`, and serves one **run config**
at a time:

* **Models are run configs.** The picker lists what `strata models list
  --installed --json` reports — the configs its own setup wrote — rather than
  GGUFs in `modelsDir`. Selecting one keeps its path; nothing is re-derived.
* **Launch** is `strata serve --profile <config> --host <host> --port <port>`
  under the transient unit. The config already names the engine, the packs, the
  tokenizer and the tuning, so the Tuning page only carries environment
  variables; tune the config with `strata launch`, not here.
* **Live rate** comes from its JSON `GET /metrics`: the `live` block says
  `reading` / `generating` / `idle`, with `tok_s`, `prefill_tok_s_mean` and the
  prompt's `prompt_read` / `prompt_total`. There is no `/slots`.
* **Adoption** works like the other engines, and is told apart by the `service`
  field in `/health` (`"strata"`, where llama.cpp has none). A `strata launch`
  server already on the port is adopted, and unlike other foreign servers it can
  be stopped: `strata launch --stop` drains it, with the listener signalled as a
  fallback. Restarting relaunches the config whose model name `/health`
  reported.
* No prompt-cache persistence and no build gate: the CLI is run as the user's
  own install.

## Router mode

The Server page has a **Router** toggle (llama.cpp only, and only while the
server is stopped). It is off by default, which is the single-model mode
described above: one model, named on the launch line, loaded at start.

Turned on, the widget launches `llama-server` with `--models-preset` instead of
`--model`. llama-server then serves *every* model in the preset natively and
loads or unloads them per request, so a client picks the model by name and the
widget never has to restart to switch. The preset INI is regenerated from the
current profiles by the launch script itself, so it always matches what the
Tuning page holds rather than whatever was saved last; the Model page follows
whichever model the router reports as loaded.

The trade-off is the prompt cache: slot save/restore is a single-model operation
and is **disabled while router mode is on**. Leave it off if restoring a long
prompt across restarts matters more than switching models without one.

## Scripting

```bash
qs -p /usr/share/omarchy/shell ipc call local-ai-server status   # JSON: running, model, build, pp/tg
qs -p /usr/share/omarchy/shell ipc call local-ai-server repair   # heal the relay unit/state
qs -p /usr/share/omarchy/shell ipc call local-ai-server tune 1   # Tuning page on instance 1's profile
qs -p /usr/share/omarchy/shell ipc call local-ai-server log      # the log view
qs -p /usr/share/omarchy/shell ipc call local-ai-server writeProfile 0 pi ""   # point pi (or hermes, dsh) at server 0
qs -p /usr/share/omarchy/shell ipc call local-ai-server start
qs -p /usr/share/omarchy/shell ipc call local-ai-server stop
qs -p /usr/share/omarchy/shell ipc call local-ai-server model /path/to/model.gguf
qs -p /usr/share/omarchy/shell ipc call local-ai-server build /path/to/llama-server # the build the selected model runs on; "" for automatic
qs -p /usr/share/omarchy/shell ipc call local-ai-server load /path/to/model.gguf    # router mode: load without a restart
qs -p /usr/share/omarchy/shell ipc call local-ai-server unload /path/to/model.gguf  # router mode: unload, server stays up
qs -p /usr/share/omarchy/shell ipc call local-ai-server restart  # apply changes; again to force
qs -p /usr/share/omarchy/shell ipc call local-ai-server addInstance                         # another server, as the Server page's add
qs -p /usr/share/omarchy/shell ipc call local-ai-server instanceModel 1 /path/to/model.gguf # the model instance 1 serves
qs -p /usr/share/omarchy/shell ipc call local-ai-server removeInstance 1
qs -p /usr/share/omarchy/shell ipc call local-ai-server backend llamacpp   # switch engine: stops the server, starts the new one
qs -p /usr/share/omarchy/shell ipc call local-ai-server startInstance 1
qs -p /usr/share/omarchy/shell ipc call local-ai-server page tuning
qs -p /usr/share/omarchy/shell ipc call local-ai-server setup    # run the setup again
```

## Hooks

When the server comes up and goes away the widget runs:

```bash
omarchy hook local-ai-server <started|stopped> '<json>'
```

which executes every script in `~/.config/omarchy/hooks/local-ai-server.d/`.
The description it passes contains the backend, endpoint, context size, the
model being served and every model found in that store (with `thinking`,
`tools`, `vision` flags):

```json
{
  "event": "started",
  "backend": "llamacpp",
  "endpoint": "http://127.0.0.1:8080",
  "openaiBaseUrl": "http://127.0.0.1:8080/v1",
  "contextSize": 32768,
  "model": "/home/you/models/qwen3-8b-q4_k_m.gguf",
  "build": "llama.cpp · 662a0b0 · 2026-08-31 · CUDA",
  "models": [
    { "id": "/home/you/models/qwen3-8b-q4_k_m.gguf", "name": "qwen3-8b-q4_k_m",
      "thinking": true, "tools": true, "vision": false, "contextLength": 40960 }
  ]
}
```

`contextSize` is what the server was launched with (0: the model's own
`contextLength`). System One fires the same hooks with `backend: "systemone"`
on port 8081.

## Development

```bash
node --test tests/*.test.js
```

The suite needs `python3` (it drives `slot_kv.py` end to end against
`tests/fixtures/fake_backend.py`). Pure logic lives in `Model.js`,
`Backends.js`, `Hardware.js` and `Profiles.js`, all Node-testable with no QML
dependency; `Panel.qml` holds the UI and process orchestration.

Saving a file under `~/.config/omarchy/plugins/` reloads the plugin, but a
widget already on the bar is not always rebuilt — run `omarchy restart shell`
to be sure you are looking at the new code.

## License

[MIT](LICENSE).
