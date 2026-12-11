"use strict"

// Multi-instance planning and state reduction.
//
// `instanceCount` was a manifest setting with nothing behind it: the Server
// page showed one hardcoded "Instance 0" whatever the number said, and the
// extra servers it promised were never launched. This module is the pure half
// of making it real -- identity, port allocation, liveness and the labels --
// so the parts that decide what the panel shows are testable under Node and
// the QML side only has to execute the plan.
//
// An instance is an index. Everything else about it is derived:
//
//   index 0            the server the panel has always managed. Its unit and
//                      process marker keep their un-suffixed names, so a
//                      server launched by an older version is still adopted.
//   index n > 0        unit "<base>-<n>", marker "<base>-<n>-proc", port
//                      portBase + n.
//
// Only llama.cpp can run as several instances. ollama is a single daemon
// configured by environment (a second one on another port would serve the same
// store with the same settings), System One serves decision models on its own
// port, and a router already answers for every model from one process -- so
// each of those is clamped to one, rather than offering a number that would
// launch servers nothing can use.

var MAX_INSTANCES = 8

// Ports are allocated portBase + index, so the window has to fit under the
// 16-bit limit with room for the whole count.
var MAX_PORT = 65535

/**
 * The instance count actually supported for a given mode, clamped to
 * [1, MAX_INSTANCES]. Anything unparseable reads as 1 rather than 0: a count
 * of zero would mean "the Start button has nowhere to launch".
 *
 * @param {*} value         raw setting value
 * @param {string} backendId
 * @param {boolean} [routerMode]
 * @returns {number}
 */
function clampCount(value, backendId, routerMode) {
  if (!supportsMultiple(backendId, routerMode)) return 1
  var n = parseInt(value, 10)
  if (!isFinite(n) || n < 1) return 1
  return Math.min(MAX_INSTANCES, n)
}

function supportsMultiple(backendId, routerMode) {
  var id = String(backendId)
  return (id === "llamacpp" && !routerMode) || STRATA.indexOf(id) !== -1
}

// The engines that serve one model from one process of their own. Beside one
// of them the extra instances are llama.cpp servers: a small model for side
// work (a sub-agent on the CPU) next to the big one the Strata engine carries.
var STRATA = ["rustingstrata", "polystrata", "strata"]

// The engines an extra instance can run on. ollama is not one: it is a single
// daemon over one model store, and a second one on another port would serve
// that same store. Upstream Strata serves one run config per process, like
// the two forks below it.
var EXTRA_ENGINES = ["llamacpp", "rustingstrata", "polystrata", "strata"]

/**
 * The backend an index runs on: the selected one for the first server; for an
 * extra instance the engine chosen for it (`engines`, keyed by index), and
 * llama.cpp when none is.
 */
function backendOf(backendId, index, engines) {
  if (!(index > 0)) return String(backendId)
  var chosen = engines ? String(engines[String(index)] || "") : ""
  return EXTRA_ENGINES.indexOf(chosen) !== -1 ? chosen : "llamacpp"
}

/**
 * Port for an index, or 0 when it does not fit in a port.
 *
 * Allocation walks up from the base, skipping anything reserved. The decision
 * companion's port is reserved, because it defaults to 8081 -- which is
 * exactly what chat instance 1 would otherwise be handed, and both would try
 * to bind it. Returning 0 rather than a wrapped number is deliberate: the
 * caller skips an instance it cannot address instead of launching one on a
 * nonsense port.
 *
 * @param {string|number} portBase
 * @param {number} index
 * @param {Array<string|number>} [reserved] ports this allocation must avoid
 */
function portFor(portBase, index, reserved) {
  var base = parseInt(portBase, 10)
  var n = parseInt(index, 10)
  if (!isFinite(base) || base < 1 || !isFinite(n) || n < 0) return 0

  var taken = {}
  var list = reserved || []
  for (var r = 0; r < list.length; r++) {
    var p = parseInt(list[r], 10)
    // The base itself is never skipped: index 0 is the server the page has
    // always managed, and moving it would orphan whatever is already running.
    if (isFinite(p) && p > 0 && p !== base) taken[p] = true
  }

  var port = base
  var seen = 0
  while (port <= MAX_PORT) {
    if (!taken[port]) {
      if (seen === n) return port
      seen++
    }
    port++
  }
  return 0
}

/**
 * Identity of every instance the current settings call for.
 *
 * @param {object} input
 * @param {string} input.pluginId
 * @param {string} input.backendId
 * @param {string|number} input.portBase
 * @param {number} input.count
 * @param {boolean} [input.routerMode]
 * @param {Array<string|number>} [input.reserved] ports to skip (the decision
 *        companion's, so a chat instance never collides with it)
 * @param {function} input.unitName    Backends.unitName
 * @param {function} input.procMarker  Backends.procMarker
 * @returns {Array<{index:number, port:number, unitName:string, procMarker:string, primary:boolean}>}
 */
function plan(input) {
  var cfg = input || {}
  var count = clampCount(cfg.count, cfg.backendId, cfg.routerMode)
  var unitName = typeof cfg.unitName === "function" ? cfg.unitName : function() { return "" }
  var procMarker = typeof cfg.procMarker === "function" ? cfg.procMarker : function() { return "" }
  var gaps = cleanGaps(cfg.gaps, count)
  var out = []
  for (var i = 0; i < count; i++) {
    // An index taken out from the middle: the ones above it keep their own
    // number, and with it their port and their unit.
    if (gaps.indexOf(i) !== -1) continue
    var port = portFor(cfg.portBase, i, cfg.reserved)
    // Index 0 is the panel's own server; it is listed even if the port is
    // unusable so the page can show why, but a surplus index with no port is
    // simply not offered.
    if (port === 0 && i > 0) break
    out.push({
      index: i,
      port: port,
      unitName: unitName(cfg.pluginId, backendOf(cfg.backendId, i, cfg.engines), i),
      procMarker: procMarker(cfg.pluginId, backendOf(cfg.backendId, i, cfg.engines), i),
      primary: i === 0
    })
  }
  return out
}

// ---- Taking one instance out, whichever it is ----
//
// The count alone can only drop the last index. An instance is its index --
// that is where its port and its unit come from -- so taking one out of the
// middle must not renumber the ones above it: their servers would have to be
// restarted on other ports, and whatever calls them would be calling someone
// else. `gaps` are the indices below the count that are not in use.

/** The gaps that mean something under `count`: whole, unique, in 1..count-1, sorted. */
function cleanGaps(gaps, count) {
  var out = []
  var list = Array.isArray(gaps) ? gaps : []
  for (var i = 0; i < list.length; i++) {
    var n = Number(list[i])
    if (n === Math.floor(n) && n >= 1 && n < count && out.indexOf(n) === -1) out.push(n)
  }
  return out.sort(function(a, b) { return a - b })
}

/**
 * The count and gaps once `index` is taken out. The first server cannot be.
 * Taking out the top index lowers the count, past any gap left under it.
 * @returns {{count: number, gaps: number[]}}
 */
function withoutIndex(count, gaps, index) {
  var c = Math.max(1, parseInt(count, 10) || 1)
  var g = cleanGaps(gaps, c)
  var n = Number(index)
  if (!(n >= 1 && n < c) || g.indexOf(n) !== -1) return { count: c, gaps: g }
  g.push(n)
  while (c > 1 && g.indexOf(c - 1) !== -1) { g.splice(g.indexOf(c - 1), 1); c-- }
  return { count: c, gaps: cleanGaps(g, c) }
}

/**
 * The count and gaps with one more instance: the lowest free index is used
 * again before a new one is made. `index` is -1 when there is no room.
 * @returns {{count: number, gaps: number[], index: number}}
 */
function withAdded(count, gaps) {
  var c = Math.max(1, parseInt(count, 10) || 1)
  var g = cleanGaps(gaps, c)
  if (g.length > 0) return { count: c, gaps: g.slice(1), index: g[0] }
  if (c >= MAX_INSTANCES) return { count: c, gaps: g, index: -1 }
  return { count: c + 1, gaps: g, index: c }
}

/**
 * Unit names for the indices a shrunken count no longer covers, up to the
 * cap. Lowering the count while the shell is running destroys those runners,
 * which stop their own servers -- but lowering it between sessions leaves
 * nothing to notice them: no runner is created for an index that is gone, so
 * a server from the previous, larger configuration keeps a port and its share
 * of VRAM with nothing in the panel that mentions it. These are the units to
 * sweep once at startup.
 *
 * Index 0 is never included: it is the primary, which is adopted rather than
 * swept.
 *
 * @param {object} input
 * @param {string} input.pluginId
 * @param {string} input.backendId
 * @param {number} input.count      the current instance count
 * @param {function} input.unitName Backends.unitName
 * @param {number} [input.max]
 * @param {number[]} [input.gaps]   indices under the count that are not in use
 * @returns {string[]}
 */
function staleUnits(input) {
  var cfg = input || {}
  var unitName = typeof cfg.unitName === "function" ? cfg.unitName : null
  if (unitName === null) return []
  var from = parseInt(cfg.count, 10)
  if (!isFinite(from) || from < 1) from = 1
  var max = isFinite(cfg.max) && cfg.max > 0 ? cfg.max : MAX_INSTANCES
  var gaps = cleanGaps(cfg.gaps, from)
  var out = []
  for (var i = 1; i < max; i++)
    if (i >= from || gaps.indexOf(i) !== -1)
      // A unit carries its engine's name, and what the index ran on before it
      // went is not known here: every engine it could have been.
      for (var e = 0; e < EXTRA_ENGINES.length; e++)
        out.push(unitName(cfg.pluginId, EXTRA_ENGINES[e], i))
  return out
}

// ---- Liveness ----
//
// Every poller used to swallow a failure ("keep the last known state"), and
// the only watch on the unit was started by the launch path alone. A server
// that was adopted and then died -- crashed, OOM-killed, stopped by hand --
// therefore stayed "running, idle" in the panel for as long as the shell ran.
// That is the bug this answers: a failure is evidence, it just is not proof,
// so it takes a few of them in a row.

// One poll in three may legitimately miss: curl's one-second timeout is short,
// and a server that is busy decoding on a loaded machine can be slow to
// answer /health. Three consecutive misses at the poll interval is a server
// that is actually gone.
var FAILURES_BEFORE_GONE = 3

/**
 * What consecutive poll failures mean for an instance believed to be up.
 *
 * "alive"  -- a poll answered.
 * "grace"  -- it did not, but not often enough to call it gone.
 * "gone"   -- it has missed FAILURES_BEFORE_GONE in a row; the caller tears
 *             the instance's state down and reports it stopped.
 *
 * A starting instance is never "gone" on this evidence: it has not answered
 * yet by definition, and the startup timeout is what bounds that wait.
 *
 * @param {object} state
 * @param {boolean} state.running
 * @param {boolean} [state.starting]
 * @param {number}  state.failures   consecutive failed polls
 * @param {number}  [state.threshold]
 * @returns {"alive"|"grace"|"gone"}
 */
function healthVerdict(state) {
  var s = state || {}
  var threshold = isFinite(s.threshold) && s.threshold > 0 ? s.threshold : FAILURES_BEFORE_GONE
  var failures = parseInt(s.failures, 10)
  if (!isFinite(failures) || failures <= 0) return "alive"
  if (!s.running || s.starting) return "grace"
  return failures >= threshold ? "gone" : "grace"
}

// ---- Rate decay ----
//
// tokensPerSec was only ever cleared by a stop or a restart, so after one
// generation the bar and the Server page kept showing that rate for as long as
// the server ran -- a number that described a request finished an hour ago. It
// is held briefly after a generation ends (the final rate is the interesting
// one) and then released, so "idle" means idle.

var RATE_LINGER_MS = 4000

/**
 * The rate to display given how long it has been since the last token.
 *
 * @param {number} rate
 * @param {number} idleForMs  ms since the last decode sample / timing line
 * @param {number} [lingerMs]
 * @returns {number}
 */
function rateAfterIdle(rate, idleForMs, lingerMs) {
  var r = Number(rate)
  if (!isFinite(r) || r <= 0) return 0
  var idle = Number(idleForMs)
  var linger = isFinite(lingerMs) && lingerMs >= 0 ? lingerMs : RATE_LINGER_MS
  if (!isFinite(idle) || idle < 0) return r
  return idle > linger ? 0 : r
}

// ---- Presentation ----

/**
 * The one-word state of an instance, in the order the user needs it: what is
 * happening to it beats what it is doing.
 *
 * @param {object} inst
 * @returns {string}
 */
function stateLabel(inst) {
  var s = inst || {}
  if (s.stopping) return "stopping…"
  if (s.switching) return "restarting…"
  if (s.starting) return "starting…"
  if (!s.running) return s.failed ? "crashed" : "stopped"
  if (s.ppActive) {
    var pp = Number(s.ppTokensPerSec) || 0
    // Negative: ingesting, but the build does not say how far (ik_llama.cpp).
    if (Number(s.ppPercent) < 0) return pp > 0 ? "reading · " + pp.toFixed(0) + " t/s" : "reading prompt…"
    var pct = Math.round(Number(s.ppPercent) || 0) + "%"
    return pp > 0 ? pct + " · " + pp.toFixed(0) + " t/s" : pct
  }
  var tg = Number(s.tokensPerSec) || 0
  if (tg > 0) return tg.toFixed(1) + " t/s"
  return "idle"
}

/**
 * Who is in charge of an instance, which is what decides whether Unload can
 * do anything. "external" is a server on that port this widget did not start
 * and cannot stop.
 */
function ownerLabel(inst) {
  var s = inst || {}
  if (!s.running && !s.starting) return ""
  if (s.adopted && !s.ownsUnit) return "external"
  if (s.adopted) return "adopted"
  return "this widget"
}

/**
 * Total generation rate across the instances that are actually producing
 * tokens. The bar shows one number for the whole widget, and with several
 * servers decoding at once the sum is what the machine is doing.
 */
function aggregateRate(list) {
  var items = list || []
  var total = 0
  for (var i = 0; i < items.length; i++) {
    var inst = items[i] || {}
    if (!inst.running) continue
    var r = Number(inst.tokensPerSec)
    if (isFinite(r) && r > 0) total += r
  }
  return total
}

/**
 * The instance whose prompt ingestion the bar should show while no generation
 * is running, or null. Ingestion is a single-prompt event, so the furthest
 * along is the one worth reporting rather than a sum.
 */
function leadingPrompt(list) {
  var items = list || []
  var best = null
  for (var i = 0; i < items.length; i++) {
    var inst = items[i] || {}
    if (!inst.running || !inst.ppActive) continue
    if (best === null || (Number(inst.ppPercent) || 0) > (Number(best.ppPercent) || 0)) best = inst
  }
  return best
}

// ---- What a running server is, measured ----
//
// The settings say what the widget would launch; an adopted server is whatever
// answers on the port. So the row is filled from the process itself: its
// binary, its memory, the context it reports.

// Arguments: host, then a port and a model path per server. One line per
// server that listens: port, pid, binary, RSS kB, VRAM MiB (-1: no nvidia-smi),
// context, model file bytes.
// shortcut: only the listening process is measured, so PolyStrata's engine
// (a child of its Python front) is not counted; sum the cgroup if that matters.
var STATS_SCRIPT =
  'host=$1; shift; gpu=; has=0; tree=$(ps -eo pid=,ppid= 2>/dev/null)\n' +
  'command -v nvidia-smi >/dev/null 2>&1 && has=1 && ' +
  'gpu=$(nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>/dev/null)\n' +
  'while [ $# -ge 2 ]; do\n' +
  '  port=$1; model=$2; shift 2\n' +
  '  pid=$(ss -ltnpH "sport = :$port" 2>/dev/null | grep -o "pid=[0-9]*" | head -n1 | cut -d= -f2)\n' +
  '  [ -n "$pid" ] || continue\n' +
  '  exe=$(basename "$(readlink /proc/$pid/exe 2>/dev/null)")\n' +
  // The listener may be a Python front; include its engine/vision children.
  '  pids=$(printf "%s\\n" "$tree" | awk -v root="$pid" \'{c[NR]=$1;p[NR]=$2} END{found[root]=1; do{more=0;for(i=1;i<=NR;i++)if(found[p[i]]&&!found[c[i]]){found[c[i]]=1;more=1}}while(more);for(id in found)printf "%s ",id}\')\n' +
  '  rss=0; swap=0; cpu=0\n' +
  '  for child in $pids; do\n' +
  '    status=/proc/$child/status; [ -r "$status" ] || continue\n' +
  '    r=$(awk \'/^VmRSS:/{print $2}\' "$status" 2>/dev/null); rss=$((rss + ${r:-0}))\n' +
  '    s=$(awk \'/^VmSwap:/{print $2}\' "$status" 2>/dev/null); swap=$((swap + ${s:-0}))\n' +
  // utime + stime in clock ticks; the name in parentheses may hold spaces.
  '    t=$(awk \'{sub(/.*\\) /,""); print $12+$13}\' /proc/$child/stat 2>/dev/null); cpu=$((cpu + ${t:-0}))\n' +
  '  done\n' +
  '  vram=-1; [ $has = 1 ] && vram=$(printf "%s\\n" "$gpu" | awk -F", *" -v pids=" $pids " \'index(pids," "$1" "){s+=$2} END{print s+0}\')\n' +
  '  ctx=$(curl -s --max-filesize 4194304 -m 1 "http://$host:$port/props" 2>/dev/null | grep -o \'"n_ctx"[[:space:]]*:[[:space:]]*[0-9]*\' | head -n1 | sed \'s/.*:[[:space:]]*//\')\n' +
  '  [ -n "$ctx" ] || ctx=$(curl -s --max-filesize 4194304 -m 1 "http://$host:$port/health" 2>/dev/null | grep -o \'"max_context"[[:space:]]*:[[:space:]]*[0-9]*\' | head -n1 | sed \'s/.*:[[:space:]]*//\')\n' +
  // Strata's model is a run-config JSON; resolve its actual weight file for the
  // same placement comparison used by GGUF-based backends.
  '  weights=$model; case "$model" in *.json) weights=$(python3 -c \'import json,os,sys; d=json.load(open(sys.argv[1])); a=d.get("args",[]); p=d.get("model_path"); p=p if p and os.path.isfile(p) else ""; p=p or next((a[i+1] for i,x in enumerate(a[:-1]) if x in ("--native","--model") and os.path.isfile(a[i+1])), ""); print(p)\' "$model" 2>/dev/null) ;; esac\n' +
  '  size=$(stat -Lc %s -- "$weights" 2>/dev/null)\n' +
  '  printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$port" "$pid" "${exe:-?}" "$rss" "$vram" "${ctx:-0}" "${size:-0}" "$swap" "$cpu"\n' +
  'done\n'

/** STATS_SCRIPT's output as a map: port -> what that server measures. */
function parseStats(text) {
  var out = {}
  var lines = String(text || "").split("\n")
  for (var i = 0; i < lines.length; i++) {
    var f = lines[i].split("\t")
    if (f.length < 7 || !/^\d+$/.test(f[0])) continue
    out[f[0]] = {
      pid: parseInt(f[1], 10) || 0,
      exe: f[2].replace(/ \(deleted\)$/, ""),
      rssMb: (parseInt(f[3], 10) || 0) / 1024,
      vramMb: parseInt(f[4], 10),
      ctx: parseInt(f[5], 10) || 0,
      fileBytes: Number(f[6]) || 0,
      swapMb: (parseInt(f[7], 10) || 0) / 1024,
      cpuTicks: parseInt(f[8], 10) || 0
    }
  }
  return out
}

/** The engine behind a server, from its binary; `fallback` when it tells nothing. */
function engineName(exe, fallback) {
  var e = String(exe || "").toLowerCase()
  if (e.indexOf("rustingstrata") !== -1) return "RustingStrata"
  if (e.indexOf("strata-poly") !== -1 || e.indexOf("polystrata") !== -1) return "PolyStrata"
  // Upstream Strata's own launcher; after the two forks, whose paths also
  // carry "strata".
  if (e.indexOf("strata") !== -1) return "Strata"
  if (e.indexOf("ollama") !== -1) return "Ollama"
  if (e.indexOf("llama") !== -1) return "llama.cpp"
  return String(fallback || "")
}

// A process that only opened the GPU holds a few hundred MiB there (192 for a
// CPU-only llama-server on this driver), so less than this is no offload.
var VRAM_FLOOR_MB = 512

/**
 * Where the model sits, from the VRAM the process holds against the size of
 * its file: "GPU", "CPU", "GPU + CPU", or "" when the GPU cannot be read.
 */
function placement(vramMb, fileBytes) {
  var v = Number(vramMb)
  if (!isFinite(v) || v < 0) return ""
  if (v < VRAM_FLOOR_MB) return "CPU"
  var fileMb = Number(fileBytes) / 1048576
  return fileMb > 0 && v < fileMb * 0.9 ? "GPU + CPU" : "GPU"
}

/**
 * The part of a model that sits on the GPU, 0..1, or -1 when it cannot be
 * told. The launch setting wins when it is a real count (layers on the GPU
 * over the model's layers); with "auto" (-1) or no layer count, it is what
 * the process holds in VRAM against the size of the model's file.
 */
function gpuShare(ngl, layers, vramMb, fileBytes) {
  var n = parseInt(ngl, 10), l = Number(layers) || 0
  if (isFinite(n) && n >= 0 && l > 0) return Math.min(1, n / l)
  var v = Number(vramMb), fileMb = Number(fileBytes) / 1048576
  if (!isFinite(v) || v < 0 || !(fileMb > 0)) return -1
  return v < VRAM_FLOOR_MB ? 0 : Math.min(1, v / fileMb)
}

/**
 * How much of the machine's processors a server used between two samples of
 * STATS_SCRIPT, 0..1 over all cores; -1 without an earlier sample of the
 * same process.
 */
function cpuShare(prev, cur, dtMs, cores) {
  if (!prev || !cur || prev.pid !== cur.pid || !(dtMs > 0)) return -1
  // shortcut: 100 ticks a second (USER_HZ on every Linux this runs on), read getconf CLK_TCK if that ever differs
  var seconds = (cur.cpuTicks - prev.cpuTicks) / 100
  return Math.max(0, Math.min(1, seconds / (dtMs / 1000) / Math.max(1, Number(cores) || 1)))
}

function formatMem(mb) {
  var m = Number(mb) || 0
  return m >= 1000 ? (m / 1024).toFixed(1) + " GB" : Math.round(m) + " MB"
}

/**
 * The ruled rows of a server's sheet: one fact a line, label left, detail right.
 *
 * @param {object} inst      an instance snapshot
 * @param {object} [stat]    its parseStats entry, when it listens
 * @param {number} [lastRate] the last generation rate seen, tokens/s
 * @param {number} [lastPrompt] the last prompt evaluation rate seen, tokens/s (after host)
 * @param {string} [host]     the address the servers listen on
 * @returns {{label: string, detail: string}[]}
 */
function facts(inst, stat, lastRate, host, lastPrompt) {
  var s = inst || {}
  var rows = []
  var owner = ownerLabel(s)
  rows.push({ label: "Address", detail: (s.port > 0 ? (host ? host + ":" : "") + s.port : "no port") +
    (owner === "" ? "" : " · " + (owner === "this widget" ? "started here" : owner)) })
  if (s.build) rows.push({ label: "Build", detail: String(s.build) })
  if (s.running && stat) {
    var where = placement(stat.vramMb, stat.fileBytes)
    if (where !== "") rows.push({ label: "Runs on", detail: where })
    var mem = []
    if (stat.vramMb > 0) mem.push(formatMem(stat.vramMb) + " VRAM")
    if (stat.rssMb > 0) mem.push(formatMem(stat.rssMb) + " RAM")
    if (mem.length) rows.push({ label: "Memory", detail: mem.join(" · ") })
    // An idle server the kernel has paged out answers slowly the first time:
    // its small RAM figure would otherwise read as "this model is tiny".
    if (stat.swapMb >= 64) rows.push({ label: "Swapped out", detail: formatMem(stat.swapMb) })
    if (stat.ctx > 0)
      rows.push({ label: "Context", detail: String(stat.ctx).replace(/\B(?=(\d{3})+$)/g, ",") + " tokens" })
  }
  // Generation and prompt evaluation are two rates of one server: a line each.
  var tg = Number(s.tokensPerSec) || 0
  var last = Number(lastRate) || 0
  if (s.running && (tg > 0 || last > 0))
    rows.push({ label: "Generation", detail: tg > 0 ? tg.toFixed(1) + " t/s" : "last " + last.toFixed(1) + " t/s" })
  var pp = Number(s.ppTokensPerSec) || 0
  var lastP = Number(lastPrompt) || 0
  if (s.running && (s.ppActive || pp > 0 || lastP > 0)) {
    var pct = Number(s.ppPercent)
    var now = pp > 0 ? pp.toFixed(1) + " t/s" : (s.ppActive ? "evaluating" : "last " + lastP.toFixed(1) + " t/s")
    rows.push({ label: "Prompt", detail: s.ppActive && pct >= 0 ? now + " · " + pct.toFixed(0) + "%" : now })
  }
  return rows
}

/** One server's live rates on a line: "tg 21.0 · pp 58.4 t/s", "" when idle. */
function rateLine(inst) {
  var s = inst || {}
  var tg = Number(s.tokensPerSec) || 0
  var pp = Number(s.ppTokensPerSec) || 0
  var pct = Number(s.ppPercent)
  var parts = []
  if (tg > 0) parts.push("tg " + tg.toFixed(1))
  if (pp > 0) parts.push("pp " + pp.toFixed(1))
  if (parts.length === 0) return s.ppActive ? "pp" + (pct >= 0 ? " " + pct.toFixed(0) + "%" : "…") : ""
  return parts.join(" · ") + " t/s" + (s.ppActive && pct >= 0 ? " · " + pct.toFixed(0) + "%" : "")
}

/** How many instances are up, for the "2/3 running" summary. */
function runningCount(list) {
  var items = list || []
  var n = 0
  for (var i = 0; i < items.length; i++) if (items[i] && items[i].running) n++
  return n
}

if (typeof module !== "undefined") {
  module.exports = {
    MAX_INSTANCES: MAX_INSTANCES,
    FAILURES_BEFORE_GONE: FAILURES_BEFORE_GONE,
    RATE_LINGER_MS: RATE_LINGER_MS,
    supportsMultiple: supportsMultiple,
    backendOf: backendOf,
    EXTRA_ENGINES: EXTRA_ENGINES,
    clampCount: clampCount,
    portFor: portFor,
    plan: plan,
    staleUnits: staleUnits,
    cleanGaps: cleanGaps,
    withoutIndex: withoutIndex,
    withAdded: withAdded,
    healthVerdict: healthVerdict,
    rateAfterIdle: rateAfterIdle,
    stateLabel: stateLabel,
    ownerLabel: ownerLabel,
    aggregateRate: aggregateRate,
    leadingPrompt: leadingPrompt,
    runningCount: runningCount,
    STATS_SCRIPT: STATS_SCRIPT,
    parseStats: parseStats,
    engineName: engineName,
    placement: placement,
    formatMem: formatMem,
    facts: facts,
    rateLine: rateLine,
    gpuShare: gpuShare,
    cpuShare: cpuShare
  }
}
