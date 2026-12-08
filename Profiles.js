// Per-model tuning profiles.
//
// The same numbers do not suit two models: a 35B MoE wants layers on the CPU,
// a small dense 2B wants none of that, and a context that fits one spills the
// other out of VRAM. So the whole Tuning page is stored per model rather than
// once for the machine.
//
// A profile appears the first time a model's tuning is edited -- there is no
// switch to arm first. Until then the model runs on the backend's neutral
// defaults, which is what makes a profile optional: pick a model, start it,
// never open Tuning, and nothing is ever written for it.
//
// Pure logic: plain objects in, plain objects out. Panel.qml owns the live
// properties and the file.

// Simple scalar settings: copied by value.
var FIELDS = [
  "gpuLayers", "threads", "contextSize", "batchSize", "ubatchSize",
  "cacheTypeK", "cacheTypeV", "cacheRam", "temperature",
  "cpuMoe", "nCpuMoe", "noRepack",
  "loadMode", "flashAttn", "specType", "specTypeUserSet",
  // Flags the plugin used to decide on its own, or that had to be hand-written
  // into extra args to be set at all. Per model like everything else here: a
  // vision projector belongs to one model, and the slot count that suits a 35B
  // MoE is not the one a 2B dense model wants.
  "parallel", "reasoningPreserve",
  "mmprojMode", "mmprojPath", "mmprojOffload",
  "extraArgs", "keepAlive",
  // Environment for the server process -- GGML tuning knobs have no flag.
  "extraEnv",
  // Which llama-server build runs the model ("" = auto). Per model because a
  // fork is usually there for one model's sake -- its cache types, its
  // speculative decoding -- and the rest are happier on upstream.
  "llamaBuild",
  // User-defined or auto-derived model alias (e.g. for --alias and OpenAI API)
  "modelAlias",
  // Host RAM, in MB, the engine may hold for the experts that do not fit in
  // VRAM. RustingStrata and PolyStrata only: it is the one number that decides
  // whether a 21 GB MoE model runs or swaps on a 16 GB machine.
  "expertRam"
]

// Page state: the rows removed from Tuning, the optional rows added to it, the
// values a removed row held, and the parameters added. Structured, so copied deeply -- a shared
// array reference would let an edit under one model reach into another's
// profile.
var STRUCTURED = ["hiddenBuiltins", "shownOptionals", "builtinStash", "customParams"]

// What a field holds when nothing has set it. Also what a profile missing a
// field falls back to, which is how a profile written by an older build gains
// a field this one added without carrying the previous model's value into it.
var DEFAULTS = {
  gpuLayers: "-1", threads: "0",
  contextSize: "0", batchSize: "0", ubatchSize: "0",
  cacheTypeK: "f16", cacheTypeV: "f16", cacheRam: "", temperature: "",
  cpuMoe: false, nCpuMoe: "", noRepack: false,
  loadMode: "auto", flashAttn: "auto", specType: "none", specTypeUserSet: false,
  parallel: "", reasoningPreserve: "default",
  mmprojMode: "auto", mmprojPath: "", mmprojOffload: "off",
  extraArgs: "", keepAlive: "", extraEnv: "", llamaBuild: "", modelAlias: "",
  expertRam: "",
  hiddenBuiltins: [], shownOptionals: [], builtinStash: {}, customParams: []
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

// Profiles are keyed by backend as well as model.
//
// ollama names a model ("qwen3:8b") where llama.cpp takes a path, so the two
// namespaces cannot collide -- but the tuning cannot be shared even where they
// name the same weights: llama.cpp's profile is argv flags and ollama's is
// environment variables, and the added parameters in one are meaningless to
// the other.
function key(backend, model) {
  var m = String(model || "")
  if (m === "") return ""
  return String(backend || "") + "::" + m
}

// A model can be tuned once per build: a turboquant fork wants its cache
// types, upstream produces different flags. The common key stays the fallback
// for a build with no profile of its own.
function keyFor(backend, model, build) {
  var base = key(backend, model)
  if (base === "" || build === undefined || build === null || String(build) === "") return base
  return base + "::build::" + String(build)
}

function getFor(profiles, backend, model, build) {
  var k = keyFor(backend, model, build)
  if (k === "") return null
  var store = profiles || {}
  var found = store[k]
  return (found && typeof found === "object") ? found : null
}

// Common profile overlaid with the build-specific one, then filled with
// defaults. A missing build profile therefore shares everything with common.
function resolveFor(profiles, backend, model, build) {
  var merged = {}
  var common = get(profiles, backend, model)
  var specific = getFor(profiles, backend, model, build)
  if (common) for (var c in common) merged[c] = common[c]
  if (specific) for (var s in specific) merged[s] = specific[s]
  return resolve(merged)
}

function hasFor(profiles, backend, model, build) {
  return getFor(profiles, backend, model, build) !== null
}

function setFor(profiles, backend, model, build, values) {
  var k = keyFor(backend, model, build)
  var out = {}
  var store = profiles || {}
  for (var existing in store) out[existing] = store[existing]
  if (k === "") return out
  // Store only the fields this build overrides; everything else keeps coming
  // from the common model profile. A full snapshot here would pin every field
  // and make the common profile dead weight after the first edit.
  var kept = {}
  var source = values || {}
  for (var i = 0; i < FIELDS.length; i++) {
    var f = FIELDS[i]
    if (source[f] !== undefined) kept[f] = source[f]
  }
  for (var j = 0; j < STRUCTURED.length; j++) {
    var st = STRUCTURED[j]
    if (source[st] !== undefined) kept[st] = clone(source[st])
  }
  out[k] = kept
  return out
}

// Fields of `values` that differ from `base`, for writing a build profile that
// inherits the rest.
function diff(base, values) {
  var out = {}
  var b = base || {}
  var v = values || {}
  for (var i = 0; i < FIELDS.length; i++) {
    var f = FIELDS[i]
    if (JSON.stringify(v[f]) !== JSON.stringify(b[f])) out[f] = v[f]
  }
  for (var j = 0; j < STRUCTURED.length; j++) {
    var s = STRUCTURED[j]
    if (JSON.stringify(v[s]) !== JSON.stringify(b[s])) out[s] = clone(v[s])
  }
  return out
}

function removeFor(profiles, backend, model, build) {
  var k = keyFor(backend, model, build)
  var out = {}
  var store = profiles || {}
  for (var existing in store) if (existing !== k) out[existing] = store[existing]
  return out
}

// Change one field on the common profile without materializing every other
// field (used to pin a model to a build while its per-build profiles stay the
// source of truth for the tuning values).
function setField(profiles, backend, model, field, value) {
  var k = key(backend, model)
  if (k === "") return profiles || {}
  var out = {}
  var store = profiles || {}
  for (var existing in store) out[existing] = store[existing]
  var current = out[k]
  var next = (current && typeof current === "object") ? {} : {}
  if (current) for (var c in current) next[c] = current[c]
  next[field] = value
  out[k] = next
  return out
}

// One field written where it takes effect for that build: on the build's own
// profile when that already overrides the field, on the model's otherwise.
function setFieldFor(profiles, backend, model, build, field, value) {
  var specific = build ? getFor(profiles, backend, model, build) : null
  if (!specific || specific[field] === undefined) return setField(profiles, backend, model, field, value)
  var next = {}
  for (var k in specific) next[k] = specific[k]
  next[field] = value
  return setFor(profiles, backend, model, build, next)
}

// The live values as a storable object.
function snapshot(source) {
  var out = {}
  var i
  for (i = 0; i < FIELDS.length; i++) {
    var f = FIELDS[i]
    out[f] = source[f] === undefined ? DEFAULTS[f] : source[f]
  }
  for (i = 0; i < STRUCTURED.length; i++) {
    var s = STRUCTURED[i]
    out[s] = clone(source[s] === undefined ? DEFAULTS[s] : source[s])
  }
  return out
}

// A complete set of values from a partial (or absent) profile, ready to be
// written onto the live properties.
function resolve(profile) {
  var p = (profile && typeof profile === "object") ? profile : {}
  return snapshot(p)
}

// The stored profile for a model, or null when it has none. A model with no
// profile is the normal case, not a missing one: the caller falls back to the
// defaults rather than treating it as an error.
function get(profiles, backend, model) {
  var k = key(backend, model)
  if (k === "") return null
  var store = profiles || {}
  var found = store[k]
  return (found && typeof found === "object") ? found : null
}

function has(profiles, backend, model) {
  return get(profiles, backend, model) !== null
}

// Stores are replaced rather than mutated: QML only re-evaluates bindings on a
// property assignment, so an in-place edit of the object would leave the page
// showing the previous state.
function set(profiles, backend, model, values) {
  var k = key(backend, model)
  var out = {}
  var store = profiles || {}
  for (var existing in store) out[existing] = store[existing]
  if (k !== "") out[k] = snapshot(values)
  return out
}

// A user edit, `live` being every tuning value now on screen. The common
// profile is the shared baseline: seeded whole on the first edit, so another
// build inherits it; later edits on a build store only what differs from it.
// With no build (any engine but llama.cpp, or llama.cpp with none resolved)
// the edit lands on the common profile itself, so it takes the whole live set:
// a diff there would replace the profile with the one field that changed.
function touch(profiles, backend, model, build, live) {
  var existing = get(profiles, backend, model)
  var hasTuning = false
  if (existing) for (var k in existing) if (k !== "llamaBuild") hasTuning = true
  var onBuild = build !== undefined && build !== null && String(build) !== ""
  if (!hasTuning || !onBuild) profiles = set(profiles, backend, model, snapshot(live))
  if (!onBuild) return profiles
  var common = resolve(get(profiles, backend, model) || {})
  return setFor(profiles, backend, model, build, diff(common, snapshot(live)))
}

function remove(profiles, backend, model) {
  var k = key(backend, model)
  var out = {}
  var store = profiles || {}
  for (var existing in store) if (existing !== k) out[existing] = store[existing]
  return out
}

// Moves a profile from one model key to another. Used when a backend started
// keying profiles by a different model; an existing target is never overwritten.
function rekey(profiles, backend, from, to) {
  if (from === "" || to === "" || from === to) return profiles || {}
  var source = get(profiles, backend, from)
  if (source === null || get(profiles, backend, to) !== null) return profiles || {}
  return set(remove(profiles, backend, from), backend, to, source)
}



// Reads the profile store out of a settings file.
//
// A file written before profiles existed carries one flat tuning set, which
// was tuned for whichever model it names. Dropping it into `defaultTuning`
// alone would hand those values to every model; also seeding the selected
// model's own profile with them keeps that one model launching exactly as it
// did, and leaves the rest inheriting the same values only until they are
// first edited.
function fromSettings(parsed, flatValues) {
  var p = (parsed && typeof parsed === "object") ? parsed : {}
  var fallback = snapshot(flatValues || {})

  var backend = String(p.backend || "")

  if (p.profiles && typeof p.profiles === "object") {
    var store = {}
    for (var k in p.profiles) {
      var entry = p.profiles[k]
      if (entry && typeof entry === "object") store[k] = clone(entry)
    }
      return { profiles: store }
  }

  var migrated = {}
  var seeded = key(backend, p.selectedModel)
  if (seeded !== "") migrated[seeded] = clone(fallback)
  return { profiles: migrated }
}

if (typeof module !== "undefined") {
  module.exports = {
    FIELDS: FIELDS,
    key: key,
    snapshot: snapshot,
    touch: touch,
    resolve: resolve,
    get: get,
    getFor: getFor,
    resolveFor: resolveFor,
    has: has,
    hasFor: hasFor,
    set: set,
    setFor: setFor,
    setField: setField,
    setFieldFor: setFieldFor,
    diff: diff,
    remove: remove,
    removeFor: removeFor,
    rekey: rekey,
    fromSettings: fromSettings
  }
}
