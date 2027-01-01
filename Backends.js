// Backend registry for the local AI server manager.
//
// Each backend describes how to find a server binary, launch it, ask it what
// models it has, check its health, and read throughput out of it. Panel.qml
// dispatches through these descriptors so it never branches on a backend id
// inline.
//
// Pure logic only -- no QML, no I/O. Everything here returns argv arrays,
// URLs or plain data for the caller to execute, which keeps it unit-testable
// under Node.

// ---- Untrusted text ----
//
// Labels built here are rendered by Omarchy's shared components, which own
// their Text element and expose no textFormat -- and a Text in AutoText mode
// interprets markup, so `<img src="http://...">` in a path would make the
// shell fetch it. See Model.plainText for the reasoning; this is the same rule
// applied to the strings this module produces. It is duplicated rather than
// imported because both files are loaded as QML JS libraries, which cannot
// require() each other.
function plain(value, limit) {
  var s = String(value === undefined || value === null ? "" : value)
  s = s.replace(/<[^>]*>?/g, "").replace(/[<>]/g, "")
  s = s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069\ufeff]/g, " ")
  s = s.replace(/\s+/g, " ").replace(/^ | $/g, "")
  var max = (typeof limit === "number" && limit > 0) ? Math.floor(limit) : 400
  if (s.length > max) s = s.slice(0, Math.max(1, max - 1)) + "…"
  return s
}

// ---- Path helpers ----

// Candidate absolute paths for a backend binary, in priority order. The
// caller resolves the first one that exists; a user-provided setting always
// takes precedence over this list.
function llamaBinaryCandidates(home) {
  var h = String(home || "")
  return [
    h + "/llama.cpp/build/bin/llama-server",
    h + "/.local/bin/llama-server",
    "/usr/bin/llama-server",
    "/usr/local/bin/llama-server",
    "/opt/llama.cpp/bin/llama-server"
  ]
}

function ollamaBinaryCandidates(home) {
  var h = String(home || "")
  return [
    "/usr/bin/ollama",
    "/usr/local/bin/ollama",
    h + "/.local/bin/ollama",
    "/opt/ollama/bin/ollama"
  ]
}

// RustingStrata ships as one Rust binary. The system-installed binary in
// ~/.local/bin (updated via `rustingstrata update`) comes first, so the plugin
// uses the same version the user manages from the terminal.
function rustingStrataBinaryCandidates(home) {
  var h = String(home || "")
  return [
    h + "/.local/bin/rustingstrata",
    h + "/Assistant/engines/RustingStrata/target/release/rustingstrata",
    "/usr/bin/rustingstrata",
    "/usr/local/bin/rustingstrata"
  ]
}

// PolyStrata's "binary" is its Python front, strata.py: it serves the OpenAI
// API and starts the strata-poly engine itself. Everything else it needs --
// the venv, the engine, the tokenizer tool, the packs -- sits at a fixed place
// relative to that file, so one configured path locates the whole checkout.
function polyStrataBinaryCandidates(home) {
  var h = String(home || "")
  return [
    h + "/Assistant/engines/PolyStrata/terminal/strata.py",
    h + "/PolyStrata/terminal/strata.py",
    h + "/.local/share/PolyStrata/terminal/strata.py"
  ]
}

// Upstream Strata (github.com/Niko1221/Strata) is a Python CLI installed per
// user by its own installer, over engine components it keeps under
// ~/.local/share/strata. The launcher in ~/.local/bin is the one to run; PATH
// covers a different prefix.
function strataBinaryCandidates(home) {
  var h = String(home || "")
  return [
    h + "/.local/bin/strata",
    "/usr/local/bin/strata",
    "/usr/bin/strata"
  ]
}

// Basalt (github.com/jesdga95/basalt) ships one ELF front per checkout: it
// serves the OpenAI API and spawns the engine (and its Python server) from
// the config file it is given, so the front's path locates the whole install.
function basaltBinaryCandidates(home) {
  var h = String(home || "")
  return [
    h + "/basalt/bin/basalt",
    h + "/.local/bin/basalt",
    "/usr/local/bin/basalt",
    "/usr/bin/basalt"
  ]
}

// Directories worth scanning for .basalt packs, in priority order. The same
// scan that finds GGUFs picks these up, so a pack folder is detected without
// configuration; the picker greys out what the active backend cannot serve.
function basaltModelDirs(home) {
  var h = String(home || "")
  return [
    h + "/models-local/basalt",
    h + "/models/basalt"
  ]
}

// Places ollama keeps its model store, in priority order.
//
// Resolved from this static list rather than only from the running service's
// environment: the store is worth finding on the llama.cpp backend too (its
// blobs are plain GGUF and can be served directly), and there the ollama
// service is never queried, so an environment-only lookup finds nothing.
function ollamaStoreCandidates(home) {
  var h = String(home || "")
  return [
    "/var/lib/ollama",             // Arch and most distro packages
    "/usr/share/ollama/.ollama",   // upstream install script
    h + "/.ollama"                 // per-user
  ]
}

// Directories worth scanning for .gguf files. Covers the llama.cpp download
// cache and the layouts LM Studio and jan.ai use, so a user who already has
// models does not have to configure anything.
function ggufSearchDirs(home) {
  var h = String(home || "")
  return [
    h + "/models",
    h + "/.cache/llama.cpp",
    h + "/.local/share/models",
    h + "/.lmstudio/models",
    h + "/.cache/lm-studio/models",
    h + "/jan/models"
  ]
}

// KV cache quantisations ollama supports. Its own documentation lists f16 as
// the default; q8_0 and q4_0 are the quantised options.
var OLLAMA_KV_CACHE_TYPES = ["f16", "q8_0", "q4_0"]

// ---- Backend descriptors ----

var LLAMA_CPP = {
  id: "llamacpp",
  label: "llama.cpp",
  // llama-server's own default port.
  defaultPort: 8080,
  healthPath: "/health",
  // The field its /health JSON carries; see isOwnServerReply.
  healthKey: "status",
  // Live per-slot telemetry: pp% sweep and running tg, polled over HTTP.
  metricsMode: "slots",
  // We always spawn llama-server ourselves, so stopping it is always ours.
  // Model selection is a file path chosen from the gguf tree.
  modelKind: "file",
  // Features that only exist on this backend; Panel.qml hides the
  // corresponding controls when the active backend does not list them.
  features: ["ngl", "ctxSize", "threads", "batchSize", "ubatchSize", "cacheType",
             "flashAttn", "cpuMoe", "loadMode", "slotKv", "extraArgs",
             // Controls for what the plugin used to inject on its own, plus
             // the two flags most often hand-written into extra args.
             "parallel", "reasoning", "specType", "vision", "envVars"],
  binaryCandidates: llamaBinaryCandidates
}

var OLLAMA = {
  id: "ollama",
  label: "ollama",
  // ollama's fixed default; OLLAMA_HOST overrides it.
  defaultPort: 11434,
  // ollama has no /health; /api/version is the cheapest liveness probe.
  healthPath: "/api/version",
  // The field its /health JSON carries; see isOwnServerReply.
  healthKey: "version",
  // No /slots equivalent is exposed over HTTP, and no progress lines are
  // logged at default verbosity, so throughput is read from the timing lines
  // the embedded llama.cpp writes when each request completes. That yields
  // final pp and tg numbers per request rather than a live pp% sweep.
  metricsMode: "log",
  modelKind: "tag",
  // ollama is configured by environment, not flags, so a built-in control is
  // only meaningful here if a corresponding variable exists. Threads and GPU
  // layers are absent from `ollama serve --help` entirely -- there is no
  // server-level knob for either -- so those rows are not offered rather than
  // being shown and silently ignored.
  features: ["ctxSize", "cacheType", "flashAttn", "keepAlive", "parallel", "envVars"],
  // Built-in control -> environment variable. Without this the shared controls
  // render but never reach the server, which is exactly what made the Context
  // field inert while a manually added OLLAMA_CONTEXT_LENGTH worked.
  builtinEnv: {
    ctxSize: "OLLAMA_CONTEXT_LENGTH",
    keepAlive: "OLLAMA_KEEP_ALIVE",
    cacheType: "OLLAMA_KV_CACHE_TYPE",
    flashAttn: "OLLAMA_FLASH_ATTENTION",
    parallel: "OLLAMA_NUM_PARALLEL"
  },
  binaryCandidates: ollamaBinaryCandidates,
  // Distributions ship ollama as a system unit running as its own user. It
  // cannot be adopted as a process -- a unit owned by root is not ours to
  // signal -- so taking control means stopping it and starting our own.
  systemUnit: "ollama"
}

// System One decision models backend.
//
// Runs llama.cpp's /v1/systemone endpoint for typed-decision models (Laya,
// Julia-1, lev, OpenJev, Kev, etc.). These are classification/scoring models
// that take a state + question and return option probabilities in one forward
// pass. They need far fewer resources than chat LLMs: Julia-1 is 144M params,
// Laya is 421M, and even the biggest (OpenJev 27B) uses a fixed classification
// head so context length is irrelevant.
//
// Shares the same llama-server binary family as llamacpp (same --help flags,
// same slot-based KV persistence), but exposes a different API endpoint.
var SYSTEMONE = {
  id: "systemone",
  label: "System One",
  // Default port separate from llamacpp; the widget runs one backend at a
  // time, but an external chat server can keep 8080.
  defaultPort: 8081,
  // llama.cpp's health endpoint.
  healthPath: "/health",
  // The field its /health JSON carries; see isOwnServerReply.
  healthKey: "status",
  // Slot-based metrics: same /slots endpoint, same pp% sweep.
  metricsMode: "slots",
  // Model selection is a file path chosen from the gguf tree.
  modelKind: "file",
  // Features shared with llamacpp (same binary underneath) minus the ones
  // irrelevant for decision models: no context length (fixed context),
  // no speculative decoding, no thinking, no vision, no multi-token prediction.
  features: ["ngl", "threads", "cacheType", "cpuMoe", "loadMode", "slotKv",
             "extraArgs", "parallel", "envVars", "systemoneCtx"],
  binaryCandidates: llamaBinaryCandidates,
  // Minimal system unit support: the same transient unit naming convention.
  systemUnit: undefined
}

// ---- RustingStrata and PolyStrata ----
//
// Neither is a llama.cpp fork from here: the flags differ, so they are
// backends of their own rather than entries in the build list. Both place a
// MoE model's experts across VRAM and RAM themselves, which is why neither
// has -ngl or --n-cpu-moe and why they run a 35B-A3B model on an 8 GB card.

// What RustingStrata accepts for --k and --v. llama.cpp's wider set (and a
// fork's turbo tiers) would be refused on the command line, so a type it does
// not know is dropped the way ollamaLaunch drops one.
var RUSTINGSTRATA_KV_TYPES = ["f16", "q8", "q4", "q2", "turbo4", "turbo3", "turbo2"]
// strata-poly's --kv, which sets both halves at once.
var POLYSTRATA_KV_TYPES = ["fp16", "q8_0", "q4_0"]

var RUSTINGSTRATA = {
  id: "rustingstrata",
  label: "RustingStrata",
  // Its own default, and the port the voice assistant looks at first.
  defaultPort: 8080,
  healthPath: "/health",
  // {"status":"ok","slots":1,"waiting":0} -- llama.cpp's field, so the
  // adoption probe tells it from anything else listening on the port.
  healthKey: "status",
  // Neither metrics source the panel knows is there: no GET /slots, and it
  // logs no per-request timing lines. Its /metrics is Prometheus counters,
  // which is a third reader; until that exists the bar shows state, not rate.
  metricsMode: "none",
  modelKind: "file",
  // No ngl, cpuMoe or loadMode: it decides placement itself. No slotKv: the
  // save/restore endpoints are there, but slot_kv.py enumerates them through
  // GET /slots, which is not.
  features: ["ctxSize", "threads", "cacheType", "parallel", "vision",
             "expertRam", "extraArgs", "envVars"],
  binaryCandidates: rustingStrataBinaryCandidates
}

var POLYSTRATA = {
  id: "polystrata",
  label: "PolyStrata",
  // The port its own run configs use.
  defaultPort: 8090,
  healthPath: "/health",
  // {"status":"ok","model":...,"loaded":...}: llama.cpp's field again.
  healthKey: "status",
  // Its /slots carries is_processing, which is what the poll reads for
  // busy/idle. There is no next_token, so no decode rate comes out of it.
  metricsMode: "slots",
  modelKind: "file",
  features: ["ctxSize", "threads", "cacheType", "parallel",
             "expertRam", "extraArgs", "envVars"],
  binaryCandidates: polyStrataBinaryCandidates
}

// Upstream Strata (Niko1221). One `strata serve --profile <run config>` per
// model: the run config names the engine component, the packs, the tokenizer
// and the model, and is what `strata launch` writes and tunes. Its run configs
// are therefore the picker's models, passed through untouched -- the plugin
// does not re-derive engine flags that already live in that file.
var STRATA = {
  id: "strata",
  label: "Strata",
  // The port its run configs use, and the one `strata launch` serves on.
  defaultPort: 8080,
  healthPath: "/health",
  // {"status":"ok","service":"strata",...}: `service` tells it from a
  // llama.cpp server, whose health has the same "status":"ok".
  healthKey: "service",
  // Its /metrics is a JSON document with a live block (state, tok_s,
  // prefill_tok_s_mean, prompt_read/total), not /slots.
  metricsMode: "strata",
  // A model is a run config on disk, not a GGUF.
  modelKind: "config",
  // Tuning lives in the run config, so only the environment is left for the
  // Tuning page to own.
  features: ["envVars"],
  binaryCandidates: strataBinaryCandidates
}

// Basalt (jesdga95). One `basalt serve --config <run config>` per model set:
// the config names the .basalt pack, the engine flags (kv, drafter, vision)
// and the port, and the front spawns the engine from it. Its models are pack
// files on disk, not GGUFs -- the picker greys out what it cannot serve.
var BASALT = {
  id: "basalt",
  label: "Basalt",
  // The port its run configs use.
  defaultPort: 8090,
  healthPath: "/health",
  // {"status":"ok",...,"service":"basalt"}: `service` tells it from a
  // llama.cpp server, whose health has the same "status":"ok".
  healthKey: "service",
  // Its /metrics is the same JSON document shape Strata serves (an `engine`
  // block and a `live` one), so the same reader covers both.
  metricsMode: "strata",
  // A model is a .basalt pack file on disk.
  modelKind: "file",
  // Tuning lives in the run config the plugin writes at launch; the extra
  // args go to the serve command line, which accepts the engine's flags.
  // No "threads" row: the engine has no --threads flag, so a config key for
  // it would stop the start. No "vision" row either: the config carries
  // "dynamic" outright, and the GGUF mmproj control has no meaning for a pack.
  features: ["ctxSize", "extraArgs", "envVars"],
  binaryCandidates: basaltBinaryCandidates
}

var BACKENDS = [LLAMA_CPP, OLLAMA, SYSTEMONE, RUSTINGSTRATA, POLYSTRATA, STRATA, BASALT]

// The KV cache types a backend accepts, or null when the shared list (which
// comes from the chosen llama.cpp build) applies.
function cacheTypesFor(backendId) {
  if (backendId === "rustingstrata") return RUSTINGSTRATA_KV_TYPES.slice()
  if (backendId === "polystrata") return POLYSTRATA_KV_TYPES.slice()
  return null
}

function get(id) {
  var wanted = String(id || "")
  for (var i = 0; i < BACKENDS.length; i++)
    if (BACKENDS[i].id === wanted) return BACKENDS[i]
  return LLAMA_CPP
}

function ids() {
  return BACKENDS.map(function(b) { return b.id })
}

function supports(backendId, feature) {
  return get(backendId).features.indexOf(feature) !== -1
}

// ---- URLs ----

function baseUrl(host, port) {
  return "http://" + String(host || "127.0.0.1") + ":" + String(port || "")
}

function healthUrl(backendId, host, port) {
  return baseUrl(host, port) + get(backendId).healthPath
}

// Adoption asks "is one of ours already running on this port?". Asking only
// for a 200 on the health path answers "is anything there?" -- Burp Suite
// listens on 8080 and answers /health with 200 and a page of HTML, and the
// panel adopted it as the chat server: it then showed a model and a build it
// had read from its own settings, and could neither stop it nor restart it.
//
// Both backends answer with JSON carrying a field of their own, which nothing
// else on a port happens to produce. The liveness poll keeps reading the
// status code alone: by then the server is one we launched.
// Every curl whose reply is kept in memory carries this. --max-time bounds the
// seconds, not the bytes: whatever holds the port (another account's process
// on loopback, or a remote endpoint) could otherwise stream until the shell
// runs out of memory. curl stops and fails once the body passes it.
var bodyCap = ["--max-filesize", "4194304"]

function adoptProbeCommand(backendId, host, port) {
  return ["curl", "-s"].concat(bodyCap, ["--max-time", "2", "-w", "\n%{http_code}",
          healthUrl(backendId, host, port)])
}

function isOwnServerReply(backendId, text) {
  var lines = String(text || "").split("\n")
  var code = String(lines.pop() || "").trim()
  if (code !== "200") return false
  var body
  try { body = JSON.parse(lines.join("\n").trim()) } catch (e) { return false }
  if (!body || typeof body !== "object") return false
  var key = get(backendId).healthKey
  // Upstream Strata answers llama.cpp's `{"status":"ok"}` as well. Its
  // `service` field names it, so no other backend may claim it: adopted as
  // RustingStrata it would be watched with the wrong metrics and, worse, be
  // impossible to stop from the panel. Basalt names itself the same way.
  if (String(body.service || "") === "strata" && String(backendId) !== "strata") return false
  if (String(body.service || "") === "basalt" && String(backendId) !== "basalt") return false
  return key ? body[key] !== undefined : true
}

// Endpoint listing whatever the running server currently has loaded.
// llama.cpp reports per-slot state; ollama reports resident models plus their
// VRAM/RAM split.
function loadedModelsUrl(backendId, host, port) {
  return baseUrl(host, port) + (backendId === "ollama" ? "/api/ps" : "/slots")
}

// ollama-only: the catalogue of pulled models.
function tagsUrl(host, port) {
  return baseUrl(host, port) + "/api/tags"
}

// Upstream Strata's JSON telemetry: `engine` facts and a `live` block.
function strataMetricsUrl(host, port) {
  return baseUrl(host, port) + "/metrics"
}

// ---- Launch ----

// Builds the ollama server argv. ollama takes no tuning flags -- host and
// parallelism come from the environment, so those are returned separately
// for the caller to prepend as `KEY=value` assignments.
function ollamaLaunch(cfg) {
  cfg = cfg || {}
  var env = {}
  env.OLLAMA_HOST = String(cfg.host || "127.0.0.1") + ":" + String(cfg.port || OLLAMA.defaultPort)
  if (cfg.keepAlive) env.OLLAMA_KEEP_ALIVE = String(cfg.keepAlive)
  if (cfg.numParallel) env.OLLAMA_NUM_PARALLEL = String(cfg.numParallel)

  // Shared controls, translated to ollama's environment. A zero or blank
  // context means "unset", matching how llama.cpp treats --ctx-size 0.
  var ctx = parseInt(cfg.contextSize, 10)
  if (isFinite(ctx) && ctx > 0) env.OLLAMA_CONTEXT_LENGTH = String(ctx)

  // ollama accepts only these three KV cache types. The shared control also
  // offers llama.cpp's wider set (and, with an alternate binary, fork-only
  // tiers like "turbo3"), which ollama would reject or silently ignore -- so
  // an unsupported value is dropped rather than passed through.
  if (cfg.cacheType && OLLAMA_KV_CACHE_TYPES.indexOf(String(cfg.cacheType).toLowerCase()) !== -1)
    env.OLLAMA_KV_CACHE_TYPE = String(cfg.cacheType).toLowerCase()

  // OLLAMA_FLASH_ATTENTION is a boolean toggle, whereas the shared control is
  // tri-state; "auto" means "leave ollama to decide", so it sets nothing.
  var fa = String(cfg.flashAttn || "").trim()
  if (fa === "on") env.OLLAMA_FLASH_ATTENTION = "1"
  else if (fa === "off") env.OLLAMA_FLASH_ATTENTION = "0"
  // ollama's own model store; only set when the user overrode it, so the
  // service default (or the system unit's) is preserved otherwise.
  if (cfg.modelsDir) env.OLLAMA_MODELS = String(cfg.modelsDir)
  return { argv: [String(cfg.binary || "ollama"), "serve"], env: env }
}

// Renders an env map as shell `KEY='value'` assignments, using the caller's
// quoting function so values with spaces survive.
function envPrefix(env, quote) {
  var out = []
  // Names go into the script unquoted, so anything that is not a plain
  // variable name is dropped rather than trusted. Model.isEnvName holds the
  // same rule; it is duplicated rather than imported for the reason given
  // above plain(), that both files are QML JS libraries and cannot require()
  // each other. Changing one means changing the other.
  for (var key in env)
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out.push(key + "=" + quote(String(env[key])))
  return out.join(" ")
}

// ---- Detached launch ----

// Wraps a shell command so it outlives the Quickshell process that spawned
// it. `omarchy restart shell` kills quickshell, and a plain child dies with
// it, so the server must be reparented out of the shell's process tree.
//
// systemd-run puts it in a transient user unit, which additionally routes
// output to journald -- that is what lets throughput keep being readable
// after a shell restart, since the original stdout pipe is gone by then.
// setsid is the fallback when systemd is unavailable: it detaches the
// process but leaves no way to read its output back.
// Shell prefix that waits for connections the previous server closed to leave
// the port. TIME_WAIT lasts 60 s from the stop; 75 leaves a margin, since a
// loop of exactly 60 ended a second early and the bind still failed once.
//
// llama.cpp binds with SO_REUSEADDR and ik_llama.cpp with SO_REUSEPORT, and
// Linux lets a bind past a TIME_WAIT socket only when both sides set the same
// one. So for 60 s after one stops, the other gets "couldn't bind" -- three
// times, which the unit's restart count reads as a crash loop. The same build
// starting again is not affected, so callers add this only on a build change.
function portSettleScript(port) {
  var p = parseInt(port, 10)
  if (!isFinite(p) || p <= 0) return ""
  return "for i in $(seq 75); do ss -Htan state time-wait 'sport = :" + p +
         "' 2>/dev/null | grep -q . || break; sleep 1; done; "
}

// Systemd properties capping the unit's memory, from a limit in GB.
//
// A model bigger than the machine's RAM does not fail: it swaps until the
// desktop stops answering, and one 21 GB model on a 16 GB laptop froze it
// outright. Under MemoryMax the unit is killed instead, which is recoverable.
// MemoryHigh throttles and reclaims first, so an engine that can page out has
// the chance to before anything is killed.
//
// Returns [] for a blank or zero limit, which leaves the unit uncapped.
function memoryProperties(limitGb) {
  var gb = Number(limitGb)
  if (!isFinite(gb) || gb <= 0) return []
  var high = Math.max(1, Math.round(gb * 9) / 10)
  return ["MemoryHigh=" + high + "G", "MemoryMax=" + gb + "G"]
}

// `properties` are extra systemd settings for the unit, such as a memory cap.
// They apply only under systemd-run: the setsid fallback has no unit to carry
// them, so a machine without systemd is uncapped and the caller cannot fix it.
function detachedCommand(hasSystemdRun, unitName, script, properties) {
  // Prompt-cache slot files hold the prompt's token ids. Launch under a
  // private umask so a server cannot write them group/world-readable. The
  // shell prefix covers the setsid fallback, which has no unit; the unit
  // declares UMask too, so the protection does not rest on one prefix that a
  // later change to the script could drop. The comment here used to claim the
  // unit set it while the property was missing.
  var guarded = "umask 077; " + String(script || "")
  if (hasSystemdRun) {
    var command = ["systemd-run", "--user",
            "--unit=" + unitName,
            "--collect",
            "--property=UMask=0077",
            "--property=KillMode=mixed",
            "--property=Restart=on-failure",
            "--property=RestartSec=3s"]
    for (var i = 0; i < (properties || []).length; i++)
      command.push("--property=" + String(properties[i]))
    return command.concat(["bash", "-lc", guarded])
  }
  return ["setsid", "bash", "-lc", guarded]
}

// Stops the distribution's system unit so our own instance can bind the port.
//
// This is a system unit owned by root, so systemctl raises a polkit
// authentication prompt. That is deliberate: silently stopping a system
// service would be a surprising thing for a bar widget to do, and the prompt
// is the user confirming the takeover.
function takeoverStopCommand(systemUnit) {
  return ["systemctl", "stop", String(systemUnit)]
}

// Parses `systemctl show <unit> -p Environment` output for the model store the
// system service uses, so a taken-over instance can serve the models already on
// disk instead of starting from an empty store. Returns "" when unset.
function modelsDirFromUnitEnvironment(showOutput) {
  var text = String(showOutput || "")
  var match = text.match(/OLLAMA_MODELS=("?)([^"\s]+)\1/)
  return match ? match[2] : ""
}

// Transient unit name for a backend instance. Namespaced by plugin id and
// backend so two widgets, or two backends, never collide on one unit.
// Dots are legal in systemd unit names, but they also delimit the unit-type
// suffix, so a dotted plugin id produces names that read as though they carry
// a type ("io.github.syjohnm.local-ai-server-ollama.service"). Normalising them to dashes
// keeps the generated unit unambiguous.
function unitName(pluginId, backendId, index) {
  var name = String(pluginId || "local-ai-server").replace(/[^A-Za-z0-9_-]/g, "-")
  // "systemone" -> "sys1" for shorter unit names (io.github.syjohnm.local-ai-server-sys1.service)
  var id = String(backendId || "server").replace(/[^A-Za-z0-9_-]/g, "-")
  if (id === "systemone") id = "sys1"
  var base = name + "-" + id
  if (index !== undefined && index !== null && index !== "" && Number(index) > 0) {
    base += "-" + Number(index)
  }
  return base
}

// Where a running server's output can be read from, as a journalctl argv, or
// null when it is not in a journal at all.
//
// The log view used to be wired up only on the paths that launch a server, so
// an adopted one showed an empty log: the transient unit was still writing to
// the user journal, and nothing was following it. Ownership, not how the
// server was started, is what decides the source:
//
//   ownsUnit  -- our transient unit, in the user journal (this covers both a
//                server we just launched and one a previous widget instance
//                left running, which is the adoption case).
//   otherwise -- the distribution's system unit for this backend, if it has
//                one (ollama.service).
//   null      -- a foreign server started by hand: its output went to whatever
//                terminal launched it, and no journal has it.
//
// tailLines seeds the view with recent history; pass 0 when following a unit
// from the moment it starts, where there is no history to miss.
function journalCommand(backendId, unitName, ownsUnit, tailLines) {
  var tail = String(tailLines === undefined ? 0 : tailLines)
  if (ownsUnit && unitName)
    return ["journalctl", "--user", "-u", String(unitName), "-f", "-n", tail, "-o", "cat"]
  var systemUnit = get(backendId).systemUnit
  if (systemUnit)
    return ["journalctl", "-u", String(systemUnit), "-f", "-n", tail, "-o", "cat"]
  // An upstream Strata server this plugin adopted was started by `strata
  // launch`, which logs to its own files rather than to journald. One writer at
  // a time in practice; tail follows a second one when it appears.
  if (String(backendId) === "strata")
    return ["bash", "-lc", "tail -n " + tail + " -F \"$HOME\"/.local/state/strata/launch/*.server.log 2>/dev/null"]
  return null
}

// System One launch args: shares the same llama-server binary but with
// minimal flags -- decision models don't need context length, speculative
// decoding, vision, or thinking support.
var SYSTEMONE_UBATCH = 1024

function systemoneLaunchArgs(binary, selectedModel, host, port, slotSaveDir, cfg) {
  cfg = cfg || {}
  var isOverridden = typeof cfg.propOverridden === "function" ? cfg.propOverridden.bind(cfg) : function() { return false }
  // A flag this build's --help does not list is dropped, as the chat launch
  // does: ik_llama.cpp exits on "--load-mode" and the companion never started.
  var build = findBuild(cfg.builds, binary)
  var has = function(flag) { return supportsFlag(build, flag) }
  var args = [
    binary,
    "--model", selectedModel,
    "--host", host,
    "--port", String(port),
    "--slot-save-path", slotSaveDir,
    "--metrics"
  ]

  if (!isOverridden("ngl") && cfg.ngl !== undefined) {
    var ngl = parseInt(cfg.ngl, 10)
    if (!isFinite(ngl)) ngl = 0
    if (ngl !== -1) ngl = Math.max(0, Math.min(999, ngl))
    args.push("--gpu-layers", String(ngl))
  }
  if (!isOverridden("cacheTypeK") && cfg.cacheTypeK)
    if (has("--cache-type-k")) args.push("--cache-type-k", cfg.cacheTypeK)
  if (!isOverridden("cacheTypeV") && cfg.cacheTypeV)
    if (has("--cache-type-v")) args.push("--cache-type-v", cfg.cacheTypeV)
  // Kept in RAM: while a large chat model wrote 200 tokens on a 16 GB machine, 400 MB of the
  // companion were paged out, and its next decision took 10 s (54 000 page faults) instead of 0.4 s.
  if (!isOverridden("loadMode") && cfg.loadMode)
    if (has("--load-mode")) args.push("--load-mode", cfg.loadMode === "auto" || cfg.loadMode === "mmap" ? "mmap+mlock" : cfg.loadMode)
  if (!isOverridden("threads") && isFinite(cfg.threads) && cfg.threads > 0)
    args.push("--threads", String(cfg.threads))
  if (has("--cpu-moe") && !isOverridden("cpuMoe") && cfg.cpuMoe) args.push("--cpu-moe")
  if (has("--n-cpu-moe") && !isOverridden("nCpuMoe") && cfg.nCpuMoe) args.push("--n-cpu-moe", cfg.nCpuMoe)
  if (has("--parallel") && !isOverridden("parallel") && cfg.parallel) args.push("--parallel", cfg.parallel)
  if (!isOverridden("systemoneCtx") && cfg.systemoneCtx && parseInt(cfg.systemoneCtx, 10) > 0)
    args.push("--ctx-size", cfg.systemoneCtx)
  // A decision request is evaluated in one physical batch, and the engine's
  // default of 512 tokens refused a list of forty lines ("input is too large
  // to process"). 1024 takes it for about 70 MiB more on d1-2B; 2048 ran an
  // 8 GB card out of memory beside a chat model. Extra args that set it win.
  var pieces = cfg.extraPieces || []
  if (has("--ubatch-size") && pieces.indexOf("--ubatch-size") === -1 && pieces.indexOf("-ub") === -1)
    args.push("--ubatch-size", String(SYSTEMONE_UBATCH))

  // Extra args are already split into one token per element; concatenating the
  // whole list once is what the caller expects. The env prefix belongs in the
  // shell command, not in argv, or exec would look for a program named
  // "KEY=value".
  if (cfg.extraPieces) args = args.concat(cfg.extraPieces)

  return args
}

// ---- RustingStrata launch ----

// Shared by both strata builders: a tuning field reaches a flag only while no
// added parameter owns it, blank and zero mean "leave the engine's default",
// and the value is cleaned before it goes anywhere near a command line.
function strataEmitter(args, cfg) {
  var over = typeof cfg.propOverridden === "function"
    ? cfg.propOverridden.bind(cfg) : function() { return false }
  return {
    // allowZero: --cache-ram 0 and --ram-experts-mib 0 mean "keep none",
    // which is a real choice on a 16 GB machine, not an unset field.
    num: function(prop, flag, value, allowZero) {
      if (over(prop)) return
      var n = parseInt(value, 10)
      if (isFinite(n) && (n > 0 || (allowZero && n === 0))) args.push(flag, String(n))
    },
    text: function(prop, flag, value) {
      if (over(prop)) return
      var s = String(value === undefined || value === null ? "" : value).trim()
      if (s !== "") args.push(flag, s)
    },
    owned: over
  }
}

// RustingStrata's argv: `rustingstrata serve ...`. Host and port are one
// --addr, and --gpu is the whole GPU decision -- the caller passes it when a
// GPU was detected, since the engine places the experts that do not fit in
// VRAM on the CPU by itself.
function rustingStrataLaunchArgs(binary, model, host, port, cfg) {
  cfg = cfg || {}
  var args = [
    String(binary || "rustingstrata"), "serve",
    "--model", String(model || ""),
    "--addr", String(host || "127.0.0.1") + ":" + String(port || RUSTINGSTRATA.defaultPort)
  ]
  if (cfg.gpu) args.push("--gpu")

  var emit = strataEmitter(args, cfg)
  emit.num("contextSize", "--ctx", cfg.contextSize)
  emit.num("threads", "--threads", cfg.threads)
  if (!emit.owned("cacheTypeK") && RUSTINGSTRATA_KV_TYPES.indexOf(String(cfg.cacheTypeK)) !== -1)
    args.push("--k", String(cfg.cacheTypeK))
  if (!emit.owned("cacheTypeV") && RUSTINGSTRATA_KV_TYPES.indexOf(String(cfg.cacheTypeV)) !== -1)
    args.push("--v", String(cfg.cacheTypeV))
  emit.num("cacheRam", "--cache-ram", cfg.cacheRam, true)
  // Its own RAM cap, which makes it place fewer experts in host memory
  // instead of being killed by the systemd cap around it.
  emit.num("expertRam", "--max-ram", cfg.expertRam)
  emit.text("temperature", "--temp", cfg.temperature)
  emit.num("parallel", "--parallel", cfg.parallel)
  emit.text("modelAlias", "--alias", cfg.alias)

  // Vision: "none" is how it is told to load no projector at all, and the
  // path it would otherwise find by itself is what the caller resolved.
  if (!emit.owned("mmprojMode") && !emit.owned("mmprojPath")) {
    if (cfg.mmprojMode === "off") args.push("--mmproj", "none")
    else if (String(cfg.mmproj || "").trim() !== "") args.push("--mmproj", String(cfg.mmproj).trim())
  }

  if (cfg.extraPieces) args = args.concat(cfg.extraPieces)
  return args
}

// ---- PolyStrata launch ----

// Where the checkout keeps the rest of itself, given the path to strata.py.
function polyStrataPaths(script) {
  var path = String(script || "")
  var dir = path.replace(/\/[^/]*$/, "")
  if (dir === path || dir === "") dir = "."
  var root = dir.replace(/\/terminal$/, "")
  return {
    dir: dir,
    script: path,
    python: dir + "/.venv/bin/python",
    engine: root + "/engine/build-poly/strata-poly",
    tokenizerTool: dir + "/tools/strata_tokenizer.py",
    packs: dir + "/packs"
  }
}

// Whether a Strata engine may be launched, from `llama_builds.py --gate`.
// `front` is the file the user names and trusts; `companions` are the other
// files of the same checkout that run with it. Trusting the front covers where
// they came from, but nothing covers a file another account can rewrite.
// Returns a row shaped like a llama.cpp build, or null before the probe has
// answered for the front.
function engineGate(entries, label, front, companions) {
  function find(p) {
    for (var i = 0; i < (entries || []).length; i++)
      if (entries[i] && entries[i].path === p) return entries[i]
    return null
  }
  var mine = find(front)
  if (!mine) return null
  var why = mine.blocked === true ? (mine.why || []).slice() : []
  for (var c = 0; c < (companions || []).length; c++) {
    var other = find(companions[c])
    if (!other || other.blocked !== true) continue
    var name = String(companions[c]).replace(/^.*\//, "")
    for (var w = 0; w < (other.why || []).length; w++) why.push(name + " " + other.why[w])
  }
  var blocked = why.length > 0
  var held = blocked || mine.needsApproval === true
  return {
    path: front, real: mine.real || front, fork: label,
    why: blocked ? why : (mine.why || []),
    blocked: blocked, needsApproval: !blocked && mine.needsApproval === true,
    missing: held
  }
}

// PolyStrata's run config: the JSON `strata.py serve --profile` reads, naming
// the engine, the model, the engine's own flags, the tokenizer pack and the
// model's id. The plugin writes it at launch, the way router mode writes its
// preset, so it matches the tuning the page holds right now rather than
// whatever setup wrote once.
//
// Every path in it is absolute: the relative ones the project's own configs
// use resolve against the process's working directory, and the plugin's
// server does not run from the checkout.
function polyStrataRunConfig(cfg) {
  cfg = cfg || {}
  var paths = polyStrataPaths(cfg.script)
  var alias = String(cfg.alias || "model")
  var args = ["--model", String(cfg.model || "")]
  var emit = strataEmitter(args, cfg)
  emit.num("contextSize", "--max-context", cfg.contextSize)
  emit.num("threads", "--threads", cfg.threads)
  if (!emit.owned("cacheTypeK") && POLYSTRATA_KV_TYPES.indexOf(String(cfg.cacheTypeK)) !== -1)
    args.push("--kv", String(cfg.cacheTypeK))
  emit.num("expertRam", "--ram-experts-mib", cfg.expertRam, true)
  // Pasted arguments are the engine's, not the front's: that is where every
  // flag this page has no control for lives (--lock-experts, --kv-resident).
  if (cfg.extraPieces) args = args.concat(cfg.extraPieces)

  return {
    exe: paths.engine,
    args: args,
    cwd: paths.dir,
    tokenizer: paths.packs + "/" + alias + "/tokenizer",
    model_name: alias,
    port: parseInt(cfg.port, 10) || POLYSTRATA.defaultPort
  }
}

// argv for the Python front. --host and --port win over the run config's own,
// so the panel's endpoint is the one that applies.
function polyStrataLaunchArgs(script, host, port, configPath) {
  var paths = polyStrataPaths(script)
  return [paths.python, paths.script, "serve",
          "--profile", String(configPath || ""),
          "--host", String(host || "127.0.0.1"),
          "--port", String(port || POLYSTRATA.defaultPort)]
}

// Builds the tokenizer pack a model needs beside its GGUF. Idempotent by the
// caller's test: the pack is generated once per alias and reused, including
// one the project's own setup already built.
function polyStrataTokenizerArgs(script, model, alias) {
  var paths = polyStrataPaths(script)
  return [paths.python, paths.tokenizerTool,
          "--gguf", String(model || ""),
          "--out", paths.packs + "/" + String(alias || "model")]
}

// ---- Upstream Strata launch ----

// argv for the CLI front. The run config already names the engine, the model,
// the packs and the tokenizer, so nothing here derives tuning flags; --host
// and --port keep the panel's endpoint authoritative.
function strataLaunchArgs(binary, configPath, host, port) {
  return [String(binary || "strata"), "serve",
          "--profile", String(configPath || ""),
          "--host", String(host || "127.0.0.1"),
          "--port", String(port || STRATA.defaultPort)]
}

// ---- Basalt launch ----

// Basalt's run config: the JSON `basalt serve --config` reads, naming the
// pack, the engine flags and the port. The plugin writes it at launch, the
// way PolyStrata writes its run config, so it matches the tuning the page
// holds right now rather than whatever setup wrote once.
//
// shortcut: kv "int8", drafter "mtp" and ple-io "direct" are the values the
// 8 GB STQ pack runs with; upgrade when the tuning page grows controls for
// them (a pack without the named component is refused at start, with a clear
// error).
//
// No threads key: the engine has no --threads flag (data/flags.toml), and a
// key the engine does not know stops the start.
function basaltRunConfig(cfg) {
  cfg = cfg || {}
  var entry = {
    model: String(cfg.model || ""),
    alias: String(cfg.alias || "model"),
    kv: "int8",
    drafter: "mtp",
    "ple-io": "direct",
    // The pack keeps the vision tower; dynamic borrows expert-cache slots
    // only while an image is read, which is what an 8 GB card can afford.
    vision: "dynamic"
  }
  var ctx = parseInt(cfg.contextSize, 10)
  if (isFinite(ctx) && ctx > 0) entry["max-context"] = ctx
  // shortcut: device 0 is the only GPU index this panel knows how to pick.
  if (cfg.gpu) entry.gpu = 0

  return {
    version: 2,
    models: [entry],
    server: { port: parseInt(cfg.port, 10) || BASALT.defaultPort }
  }
}

// argv for the Basalt front. The run config carries the engine flags, so
// nothing here derives tuning; --host and --port keep the panel's endpoint
// authoritative. extraPieces are the page's pasted arguments, which the serve
// command line accepts as engine flags.
function basaltLaunchArgs(binary, configPath, host, port, extraPieces) {
  var args = [String(binary || "basalt"), "serve",
              "--config", String(configPath || ""),
              "--host", String(host || "127.0.0.1"),
              "--port", String(port || BASALT.defaultPort)]
  if (extraPieces) args = args.concat(extraPieces)
  return args
}

// `strata models list --installed --json` as picker options. A config that is
// listed but missing its files still appears: launching it is the CLI's call,
// and hiding it would make an installed model silently vanish.
function strataModelOptions(json) {
  var data
  try { data = typeof json === "string" ? JSON.parse(json) : json } catch (e) { return [] }
  var list = (data && data.models) || []
  var out = []
  for (var i = 0; i < list.length; i++) {
    var m = list[i] || {}
    var path = String(m.source_config || "")
    if (path === "") continue
    var name = String(m.name || m.id || path.replace(/^.*\//, ""))
    var detail = []
    if (m.context_tokens) detail.push(m.context_tokens + " ctx")
    if (m.component_status && m.component_status !== "present")
      detail.push(String(m.component_status))
    out.push({
      value: path,
      label: plain(name, 160),
      description: plain(detail.join(" · ") || path, 200)
    })
  }
  return out
}

// The live block of GET /metrics. One reader for the poll and for the tests:
// state is "reading" (prefill), "generating", "idle" or "unloaded".
//
// Basalt serves the same document shape but names the prefill progress
// differently: Strata carries prompt_read/prompt_total at the top of `live`,
// Basalt carries a `load` block {total, cache, processed}. Both spellings are
// read, the server's own first.
function strataMetrics(text) {
  var data
  try { data = typeof text === "string" ? JSON.parse(String(text).trim()) : text } catch (e) { return null }
  var live = data && data.live
  if (!live || typeof live !== "object") return null
  var engine = (data && data.engine) || {}
  var load = live.load && typeof live.load === "object" ? live.load : null
  return {
    state: String(live.state || ""),
    queued: Number(live.queued) || 0,
    tok_s: Number(live.tok_s) || 0,
    prefill_tok_s: Number(live.prefill_tok_s_mean) || 0,
    prompt_total: Number(live.prompt_total) || (load ? Number(load.total) || 0 : 0),
    prompt_read: Number(live.prompt_read) || (load ? Number(load.processed) || 0 : 0),
    generated: Number(live.generated) || 0,
    model: String(engine.model || ""),
    context: Number(engine.context) || Number(engine.max_context) || 0
  }
}

// Stopping a server this plugin adopted rather than launched. `strata launch`
// owns the one it started and drains it; a `strata serve` started by hand has
// no owner to ask, so its listener is signalled instead. Both are best-effort:
// a port already free is success.
function strataStopCommand(binary, port) {
  var n = parseInt(port, 10)
  if (!isFinite(n) || n < 1) n = STRATA.defaultPort
  // Single-quoted: the CLI path is a setting, and one with a space would
  // otherwise split into a different command.
  var cli = "'" + String(binary || "strata").replace(/'/g, "'\\''") + "'"
  return cli + " launch --stop >/dev/null 2>&1; " +
         "fuser -k -TERM " + n + "/tcp >/dev/null 2>&1; true"
}

// ---- Prompt cache ----

// File prefix a model's saved slots go under ("<prefix>.slot<N>.bin"). Keyed by
// model only: a cache saved under different tuning is rejected at restore and
// the start is simply cold, then the next save replaces it.
function slotPrefix(model) {
  var path = String(model || "")
  var base = path.replace(/^.*\//, "")
  if (base === "") return ""
  // The file name alone is not unique: two models called model.gguf in
  // different folders shared one cache file and overwrote each other. A short
  // hash of the full path keeps the readable name and makes it unique.
  var h = 5381
  for (var i = 0; i < path.length; i++) h = (((h << 5) + h) + path.charCodeAt(i)) >>> 0
  return base.replace(/[^A-Za-z0-9._-]/g, "_") + "-" +
    ("00000000" + h.toString(16)).slice(-8)
}

// The pre-hash slot name: caches written before the path hash was added are
// named after the model file alone. The orphan sweep keeps both spellings, so
// an older cache belonging to a model that is still there is not swept away.
function legacySlotPrefix(model) {
  var base = String(model || "").replace(/^.*\//, "")
  if (base === "") return ""
  return base.replace(/[^A-Za-z0-9._-]/g, "_")
}

// ---- llama.cpp builds ----
//
// llama_builds.py lists every llama-server on the machine as
// {path, real, fork, repo, version, build, commit, date, gpu, cacheTypes}.
// A model runs on the build its profile names, or on "auto": the first build,
// in the probe's order (configured binaries first), that accepts the model's
// KV cache types. Auto is what keeps a profile using a fork-only cache type
// launchable without anyone having to know which binary carries it.

function findBuild(builds, path) {
  if (!path) return null
  for (var i = 0; i < (builds || []).length; i++)
    if (builds[i].path === path || builds[i].real === path) return builds[i]
  return null
}

// Whether `binary` may be run for its --help. A llama.cpp build is run only
// once it may be launched: until then the sandboxed probe is the one thing
// that executes it. ollama has no builds list; it is run only as the backend
// the user selected.
function catalogueAllowed(backendId, builds, binary) {
  if (!binary) return false
  if (backendId === "ollama") return true
  var build = findBuild(builds, binary)
  return !!build && build.missing !== true
}

// Shell for a launch script: write `text` to `path`, or stop. A launch reads
// the file written just before it, so a write that fails must not leave the
// previous file to stand in for it. Written beside, then moved over.
function writeOrStop(quote, text, path) {
  var tmp = quote(String(path) + ".tmp")
  return "printf '%s' " + quote(text) + " > " + tmp + " && mv -f -- " + tmp + " " + quote(path) + " || exit 1; "
}

function buildSupports(build, cacheTypes) {
  // A build that was in a previous scan but is gone now cannot be launched.
  if (!build || build.missing === true) return false
  // A build whose --help could not be read is not ruled out.
  if (!build.cacheTypes || build.cacheTypes.length === 0) return true
  for (var i = 0; i < cacheTypes.length; i++)
    if (cacheTypes[i] && build.cacheTypes.indexOf(cacheTypes[i]) === -1) return false
  return true
}
// ---- Flag support per build (étape 7: tolérance aux paramètres non supportés) ----
//
// A build carries a `flags` array extracted from its --help by llama_builds.py.
// supportsFlag(build, flag) returns true when the flag (or an alias) is present,
// or when the build is unknown (no flags known = assume all supported).

// Map of canonical flag name → aliases. Filled from --help during probing.
var flagAliases = {}

function registerFlagAliases(canonical, aliases) {
  flagAliases[canonical] = aliases
}

function supportsFlag(build, flag) {
  // Unknown build or no flags known → assume supported
  if (!build || !build.flags || build.flags.length === 0) return true
  // Direct match
  if (build.flags.indexOf(flag) !== -1) return true
  // Check aliases
  var aliases = flagAliases[flag]
  if (aliases) {
    for (var i = 0; i < aliases.length; i++)
      if (build.flags.indexOf(aliases[i]) !== -1) return true
  }
  // Also check canonical name of alias variants
  for (var key in flagAliases) {
    var list = flagAliases[key]
    for (var j = 0; j < list.length; j++) {
      if (list[j] === flag && build.flags.indexOf(key) !== -1) return true
    }
  }
  return false
}


function resolveBuild(builds, chosen, cacheTypeK, cacheTypeV) {
  builds = builds || []
  var explicit = findBuild(builds, chosen)
  if (explicit && explicit.missing !== true) return explicit
  for (var i = 0; i < builds.length; i++)
    if (buildSupports(builds[i], [cacheTypeK, cacheTypeV])) return builds[i]
  // A previous scan's build that vanished from this one must not win auto.
  for (var j = 0; j < builds.length; j++)
    if (builds[j] && builds[j].missing !== true) return builds[j]
  return null
}

// A build is usable only while the file the probe found is still there. The
// list keeps vanished builds so a mount/checkout that comes back later does
// not lose its settings; they are flagged and skipped for launching.
function buildAvailable(build) {
  return !!build && build.missing !== true
}

// Merge a fresh probe into the list the widget already had. Fresh entries win
// (they carry the current version/flags); entries only the previous list had
// stay as `missing: true` instead of disappearing on a restart or a temporarily
// unmounted disk. They are dropped on the next scan that still
// does not see them, unless `configured` names them.
function mergeBuilds(previous, fresh, configured) {
  var out = []
  var seen = {}
  function key(build) {
    if (!build) return ""
    return String(build.real || build.path || "")
  }
  function add(build, missing) {
    var k = key(build)
    if (k === "" || seen[k]) return
    seen[k] = true
    var copy = {}
    for (var field in build) copy[field] = build[field]
    // `missing` here means only "absent from this scan". A build can also be
    // unavailable for a reason of its own -- held for approval, or blocked --
    // and that verdict belongs to the probe, so appearing in a fresh scan
    // must not clear it. Without this the whole approval gate evaporates on
    // the way into the panel: every launch path keys on `missing`.
    copy.missing = missing || build.missing === true
    out.push(copy)
  }
  for (var i = 0; i < (fresh || []).length; i++) add(fresh[i], false)
  for (var j = 0; j < (previous || []).length; j++) {
    var prev = previous[j]
    // A build already flagged missing, that this scan did not report and that
    // no setting names any more, is gone for good: it was deleted or its "Add
    // fork" entry was removed. Carrying it forward is why a path like
    // ~/beellama/llama-server sat in the list as `missing` for ever. The probe
    // lists a configured path itself, present or not, so those are kept here.
    // No `configured` means the caller cannot tell (the startup restore runs
    // before the probe): prune nothing.
    // A scan that reported nothing is a scan that failed (no python3, a
    // parse error): it is not evidence that a build is gone.
    if (configured && (fresh || []).length > 0 && prev && prev.missing === true
        && configured.indexOf(String(prev.path || "")) === -1) continue
    add(prev, true)
  }
  return out
}

// Union of two directory lists, first occurrence wins. Used for detected model
// folders so a scan that runs before a disk is mounted cannot erase the
// folders a previous run saved.
function mergeDirs(previous, fresh) {
  var out = []
  var lists = [previous || [], fresh || []]
  for (var l = 0; l < lists.length; l++) {
    for (var i = 0; i < lists[l].length; i++) {
      var dir = String(lists[l][i] == null ? "" : lists[l][i]).trim()
      if (dir !== "" && out.indexOf(dir) === -1) out.push(dir)
    }
  }
  return out
}

// Cache types a model can pick: its build's own, or on auto every type any
// build accepts -- auto then lands on a build that takes the one picked.
function buildCacheTypes(builds, chosen) {
  var explicit = findBuild(builds, chosen)
  if (explicit) return explicit.cacheTypes || []
  var out = []
  for (var i = 0; i < (builds || []).length; i++) {
    var types = builds[i].cacheTypes || []
    for (var j = 0; j < types.length; j++) if (out.indexOf(types[j]) === -1) out.push(types[j])
  }
  return out
}

// "llama-cpp-turboquant-cuda · 424c336 · 2026-09-02 · CUDA"
// A build's fields come from llama_builds.py, which reads paths on disk and
// parses `--help` output, so they are not the plugin's own strings. The label
// is rendered by shared components whose Text format the plugin cannot set,
// so markup is neutralised here rather than at each of them.
// The same thing without the fork, for a list whose first column is already
// the fork: "8642541 · 2026-09-02 · CUDA".
function buildDetail(build) {
  if (!build) return ""
  var parts = []
  if (build.commit) parts.push(String(build.commit).slice(0, 7))
  if (build.date) parts.push(build.date)
  if (build.gpu) parts.push(build.gpu)
  return plain(parts.join(" · "), 120)
}

function buildLabel(build) {
  if (!build) return ""
  var parts = [build.fork || "llama-server"]
  if (build.commit) parts.push(String(build.commit).slice(0, 7))
  if (build.date) parts.push(build.date)
  if (build.gpu) parts.push(build.gpu)
  return plain(parts.join(" · "), 120)
}

// ---- Installed backends ----

// The backends worth offering, given which binaries were found. A backend with
// nothing installed cannot be started, so listing it only invites a dead end.
//
// Until detection has finished nothing is known, so everything is offered; and
// when nothing at all is installed everything stays, so the settings pointing
// at a binary remain reachable.
function installedBackends(found, probed) {
  if (!probed) return BACKENDS.slice()
  var out = BACKENDS.filter(function(b) { return !!(found && found[b.id]) })
  return out.length > 0 ? out : BACKENDS.slice()
}

// Process-name marker used by pgrep/pkill when systemd is unavailable.
// Namespaced for the same reason as unitName -- the original plugin used a
// single global "Tray-llama-server", so a second widget would kill the
// first one's server.
function procMarker(pluginId, backendId, index) {
  return unitName(pluginId, backendId, index) + "-proc"
}

if (typeof module !== "undefined") {
  module.exports = {
    catalogueAllowed: catalogueAllowed,
    writeOrStop: writeOrStop,
    get: get,
    ids: ids,
    supports: supports,
    baseUrl: baseUrl,
    healthUrl: healthUrl,
    adoptProbeCommand: adoptProbeCommand,
    bodyCap: bodyCap,
    isOwnServerReply: isOwnServerReply,
    loadedModelsUrl: loadedModelsUrl,
    tagsUrl: tagsUrl,
    llamaBinaryCandidates: llamaBinaryCandidates,
    ollamaBinaryCandidates: ollamaBinaryCandidates,
    ggufSearchDirs: ggufSearchDirs,
    ollamaStoreCandidates: ollamaStoreCandidates,
    ollamaLaunch: ollamaLaunch,
    systemoneLaunchArgs: systemoneLaunchArgs,
    rustingStrataBinaryCandidates: rustingStrataBinaryCandidates,
    polyStrataBinaryCandidates: polyStrataBinaryCandidates,
    strataBinaryCandidates: strataBinaryCandidates,
    basaltBinaryCandidates: basaltBinaryCandidates,
    basaltModelDirs: basaltModelDirs,
    basaltRunConfig: basaltRunConfig,
    basaltLaunchArgs: basaltLaunchArgs,
    rustingStrataLaunchArgs: rustingStrataLaunchArgs,
    polyStrataPaths: polyStrataPaths,
    engineGate: engineGate,
    polyStrataRunConfig: polyStrataRunConfig,
    polyStrataLaunchArgs: polyStrataLaunchArgs,
    polyStrataTokenizerArgs: polyStrataTokenizerArgs,
    strataMetricsUrl: strataMetricsUrl,
    strataLaunchArgs: strataLaunchArgs,
    strataModelOptions: strataModelOptions,
    strataMetrics: strataMetrics,
    strataStopCommand: strataStopCommand,
    cacheTypesFor: cacheTypesFor,
    memoryProperties: memoryProperties,
    envPrefix: envPrefix,
    detachedCommand: detachedCommand,
    portSettleScript: portSettleScript,
    takeoverStopCommand: takeoverStopCommand,
    modelsDirFromUnitEnvironment: modelsDirFromUnitEnvironment,
    unitName: unitName,
    procMarker: procMarker,
    journalCommand: journalCommand,
    slotPrefix: slotPrefix,
    legacySlotPrefix: legacySlotPrefix,
    findBuild: findBuild,
    buildSupports: buildSupports,
    buildAvailable: buildAvailable,
    mergeBuilds: mergeBuilds,
    mergeDirs: mergeDirs,
    resolveBuild: resolveBuild,
    buildCacheTypes: buildCacheTypes,
    buildDetail: buildDetail,
    buildLabel: buildLabel,
    plain: plain,
    installedBackends: installedBackends,
    supportsFlag: supportsFlag,
    registerFlagAliases: registerFlagAliases
  }


}
