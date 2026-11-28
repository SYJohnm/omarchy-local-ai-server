// ModelsIni.js — Parser, serializer, and model profile manager using models.ini.
//
// Structure in models.ini:
//
// [models."/path/to/model.gguf"]
// model_alias = qwen-3.8-35b
// preferred_build = /path/to/llama-server
// gpu_layers = -1
// threads = 4
//
// [models."/path/to/model.gguf"::turboquant]
// cache_type_k = turbo4
// cache_type_v = turbo3
// ctx_size = 95000
//
// A section with no backend named is llama.cpp's, which is what every file
// written before this held and why it stays the spelling with nothing extra
// in it. The other backends take their id after `models.`:
//
// [models.rustingstrata."/path/to/model.gguf"]
// ctx_size = 32768
// expert_ram = 9000
// mmproj_mode = auto
//
// [models.systemone."/path/to/decider.gguf"::/home/u/.local/bin/llama-server]
// threads = 4
//
// Every backend whose model is a file on disk is in here, which is the whole
// set bar ollama -- see BACKENDS_OUT below for why that one is not.

var Profiles = (typeof require !== "undefined") ? require("./Profiles.js") : null

// Derives a clean default model alias from a filename or path.
// Examples:
//   "Qwen3.8-35B-A3B-Q4_K_M.gguf" -> "qwen3.8-35b-a3b"
//   "LFM3-Omni-2B-Q8_0.gguf" -> "lfm3-omni-2b"
//   "DeepSeek-R1-Distill-Qwen-14B-IQ4_NL.gguf" -> "deepseek-r1-distill-qwen-14b"
function deriveDefaultAlias(pathOrName) {
  var str = String(pathOrName || "").trim()
  if (!str) return ""
  var idx = str.lastIndexOf("/")
  if (idx >= 0) str = str.slice(idx + 1)
  // Strip .gguf or other extension
  str = str.replace(/\.gguf$/i, "").replace(/\.[a-z0-9]+$/i, "")
  // Strip common quantization suffixes
  str = str.replace(/[-_](?:(?:Q[0-9]_[K0-9A-Z_]+)|(?:IQ[0-9]_[A-Z0-9_]+)|(?:BF16)|(?:F16)|(?:F32))$/i, "")
  // Convert to clean lower-case identifier
  // The fallback used to be the raw name, which handed back exactly the
  // characters the cleaning exists to remove -- a file called "[[[.gguf"
  // cleans to nothing and came back as "[[[".
  return safeAlias(str) || "model"
}

// An alias becomes an INI section name and the route a client asks for, so it
// cannot carry characters the INI parser reads as structure. Returns "" when
// nothing usable is left, so the caller can fall back.
function safeAlias(alias) {
  return String(alias || "").trim().toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

// Convert camelCase key to snake_case for INI
function toSnakeCase(str) {
  return String(str || "").replace(/[A-Z]/g, function(letter) {
    return "_" + letter.toLowerCase()
  })
}

// Convert snake_case key to camelCase for JS
function toCamelCase(str) {
  return String(str || "").replace(/_([a-z0-9])/g, function(g) {
    return g[1].toUpperCase()
  })
}

// The backend this file does not describe.
//
// ollama's profile is environment variables rather than flags, and the thing
// it loads is a tag ("qwen3:8b"), not a path -- so a section keyed by a file
// would be a lie about both. It would also be a hazard: toRouterIni walks
// `models` and emits one preset section per key, so a tag landing in there
// becomes a router entry pointing at a model llama.cpp cannot open.
var BACKENDS_OUT = ["ollama"]

// Sections with no backend named belong to this one, so it is never written
// with a prefix and a file from before this existed keeps its meaning.
var DEFAULT_BACKEND = "llamacpp"

function backendIncluded(backend) {
  return String(backend || "") !== "" && BACKENDS_OUT.indexOf(String(backend)) === -1
}

// Where one (backend, model) pair's data sits in a parsed structure.
//
// llama.cpp keeps the shape every other reader in the plugin already walks --
// `models[path].common` and `.forks` -- so router mode, resolveModelTuning and
// withModels are untouched by any of this. The rest hang off the same entry
// under `backends`, which those readers simply do not look at.
function slotFor(models, modelPath, backend, create) {
  var entry = models[modelPath]
  if (!entry) {
    if (!create) return null
    entry = models[modelPath] = { common: {}, forks: {} }
  }
  if (String(backend || DEFAULT_BACKEND) === DEFAULT_BACKEND) return entry
  if (!entry.backends) {
    if (!create) return null
    entry.backends = {}
  }
  var sub = entry.backends[backend]
  if (!sub) {
    if (!create) return null
    sub = entry.backends[backend] = { common: {}, forks: {} }
  }
  return sub
}

// Parse models.ini content into an object structure
function parse(content) {
  var lines = String(content || "").split(/\r?\n/)
  var result = {
    models: {}
  }
  var current = null
  var currentFork = null

  for (var i = 0; i < lines.length; i++) {
    var rawLine = lines[i]
    var line = rawLine.trim()
    if (!line || line.startsWith("#") || line.startsWith(";")) continue

    // Section header, with the backend optional before the quoted path:
    //   [models."/path"]                    llama.cpp, common
    //   [models."/path"::fork]              llama.cpp, that build
    //   [models.rustingstrata."/path"]      that backend, common
    //   [models.polystrata."/path"::fork]   that backend, that build
    var secMatch = line.match(/^\[models\.(?:([A-Za-z0-9_]+)\.)?"([^"]+)"(?:::([a-zA-Z0-9._\-\/]+))?\]$/)
    if (secMatch) {
      var backend = secMatch[1] || DEFAULT_BACKEND
      currentFork = secMatch[3] || ""
      // An unknown or excluded backend is skipped rather than stored: a
      // section nothing can launch would otherwise be carried forward and
      // written back out for ever. currentFork is already set, so the keys
      // under it fall on the floor with it.
      current = backendIncluded(backend) ? slotFor(result.models, secMatch[2], backend, true) : null
      continue
    }

    // Key-value pair
    if (current) {
      var eqIdx = line.indexOf("=")
      if (eqIdx !== -1) {
        var key = line.slice(0, eqIdx).trim()
        var val = line.slice(eqIdx + 1).trim()

        // Unquote string if quoted
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1)
        }

        // Convert value type
        var parsedVal = val
        if (val === "true") parsedVal = true
        else if (val === "false") parsedVal = false
        else if (val.startsWith("[") && val.endsWith("]")) {
          try {
            parsedVal = JSON.parse(val)
          } catch (e) {
            parsedVal = val
          }
        }

        var propName = toCamelCase(key)
        var target = currentFork ? (current.forks[currentFork] = current.forks[currentFork] || {})
                                 : current.common
        target[propName] = parsedVal
      }
    }
  }

  return result
}

// Serialize models object structure into INI content
function serialize(data) {
  var lines = [
    "# Local AI Server — Models and Fork Tuning Configuration",
    "# Auto-generated & editable by hand. Supports per-model and per-fork tuning.",
    ""
  ]

  var models = (data && data.models) ? data.models : {}
  var modelPaths = Object.keys(models).sort()

  // One (backend, model) pair: its common section, then one per build.
  // `head` is the section name up to the build suffix.
  function writeSlot(head, slot) {
    var common = slot.common || {}
    var commonKeys = Object.keys(common).sort()
    var forks = slot.forks || {}
    var forkNames = Object.keys(forks).sort()
    // A header with nothing under it and no builds beside it describes no
    // tuning at all. Writing it anyway is how a model that only has, say, a
    // RustingStrata profile would come back carrying an empty llama.cpp one
    // too -- enough for the panel to offer to reset a profile that holds
    // nothing.
    if (commonKeys.length === 0 && forkNames.length === 0) return
    lines.push("[" + head + "]")
    for (var k = 0; k < commonKeys.length; k++)
      lines.push(toSnakeCase(commonKeys[k]) + " = " + serializeValue(common[commonKeys[k]]))
    lines.push("")

    for (var f = 0; f < forkNames.length; f++) {
      var forkObj = forks[forkNames[f]]
      lines.push("[" + head + "::" + forkNames[f] + "]")
      var forkKeys = Object.keys(forkObj).sort()
      for (var fk = 0; fk < forkKeys.length; fk++)
        lines.push(toSnakeCase(forkKeys[fk]) + " = " + serializeValue(forkObj[forkKeys[fk]]))
      lines.push("")
    }
  }

  for (var i = 0; i < modelPaths.length; i++) {
    var modelPath = modelPaths[i]
    var item = models[modelPath]
    // llama.cpp first and unprefixed, so a file this version writes is one an
    // older one still reads for the backend it knew about.
    writeSlot("models.\"" + modelPath + "\"", item)

    var perBackend = item.backends || {}
    var ids = Object.keys(perBackend).sort()
    for (var b = 0; b < ids.length; b++) {
      if (!backendIncluded(ids[b])) continue
      writeSlot("models." + ids[b] + ".\"" + modelPath + "\"", perBackend[ids[b]])
    }
  }

  return lines.join("\n")
}

function serializeValue(val) {
  if (typeof val === "boolean") return val ? "true" : "false"
  if (Array.isArray(val) || (val && typeof val === "object")) return JSON.stringify(val)
  var s = String(val === undefined || val === null ? "" : val)
  // If string contains special characters, quote it
  if (s.indexOf("=") !== -1 || s.indexOf("#") !== -1 || s.indexOf(";") !== -1 || s.startsWith(" ") || s.endsWith(" ")) {
    return JSON.stringify(s)
  }
  return s
}

// ---- One field for the model's name ----
//
// There were two. `alias` was models.ini's own invention, written for every
// model from the file name; `modelAlias` is what the panel's "Model alias" row
// writes and what every launch path passes to --alias. Nothing reconciled
// them, so toRouterIni read `alias` and the direct launch read `modelAlias`:
// a name typed in the row reached a direct llama-server and router mode
// answered to the derived one instead, with nothing saying so.
//
// `modelAlias` is the one that stays, because it is the one with a control.
// An old key migrates into it -- unless it is only what the file name derives
// to, which is what the old code wrote for every model and decides nothing.
// Pinning that would make a renamed file keep answering to its old name.
function adoptLegacyAlias(target, value, modelPath) {
  var legacy = String(value === undefined || value === null ? "" : value).trim()
  if (legacy === "" || legacy === deriveDefaultAlias(modelPath)) return
  if (String(target.modelAlias || "").trim() !== "") return
  target.modelAlias = legacy
}

// Convert existing profiles (from settings.json) into models.ini structure.
//
// Every backend whose model is a path gets a section, not just llama.cpp:
// hand-editing this file is how the README invites a model to be tuned, and
// until this covered the other backends an edit made there reached the
// llama.cpp profile and silently nothing else.
function fromProfiles(profilesStore, defaultModel) {
  var res = { models: {} }
  if (!profilesStore || typeof profilesStore !== "object") return res

  for (var rawKey in profilesStore) {
    var val = profilesStore[rawKey]
    if (!val || typeof val !== "object") continue

    // Key formats:
    // <backend>::<modelPath>
    // <backend>::<modelPath>::build::<buildPath>
    var parts = rawKey.split("::")
    if (parts.length < 2) continue
    var backend = parts[0]
    if (!backendIncluded(backend)) continue
    var modelPath = parts[1]
    if (modelPath === "") continue

    var slot = slotFor(res.models, modelPath, backend, true)

    if (parts.length === 2) {
      for (var prop in val) {
        // preferred_build reads better in a file than llamaBuild, and it is
        // the same field on the way back.
        if (prop === "llamaBuild") {
          if (val[prop]) slot.common.preferredBuild = val[prop]
        } else if (prop === "alias") {
          adoptLegacyAlias(slot.common, val[prop], modelPath)
        } else {
          slot.common[prop] = val[prop]
        }
      }
    } else if (parts.length === 4 && parts[2] === "build") {
      var forkKey = parts[3]
      var forkObj = slot.forks[forkKey] || {}
      for (var fProp in val) forkObj[fProp] = val[fProp]
      slot.forks[forkKey] = forkObj
    }
  }

  return res
}

// Convert models.ini structure back into profiles store for compatibility
function toProfiles(iniData) {
  var store = {}
  if (!iniData || !iniData.models) return store

  function emit(backend, modelPath, slot) {
    var commonKey = backend + "::" + modelPath
    var commonObj = {}
    if (slot.common) {
      for (var k in slot.common) {
        if (k === "preferredBuild") commonObj.llamaBuild = slot.common[k]
        // A file written by an older version, or by hand from its example.
        else if (k === "alias") adoptLegacyAlias(commonObj, slot.common[k], modelPath)
        else commonObj[k] = slot.common[k]
      }
    }
    store[commonKey] = commonObj

    if (slot.forks) {
      for (var forkKey in slot.forks)
        store[commonKey + "::build::" + forkKey] = Object.assign({}, slot.forks[forkKey])
    }
  }

  for (var modelPath in iniData.models) {
    var item = iniData.models[modelPath]
    var perBackend = item.backends || {}
    // An empty llama.cpp slot is emitted -- as {}, which clears that
    // profile. Emptying a section by hand is how the file says "this model
    // has no tuning", and a reader that skipped it would make the deletion
    // appear to do nothing until the next save put the old values back.
    //
    // Unless the section exists only to carry the sub-sections under it: a
    // model tuned on RustingStrata alone would otherwise be handed an empty
    // llama.cpp profile, which the next save writes back out with an alias,
    // which parses to another empty slot. The file would gain a section and
    // a write on each of the first few rounds before settling.
    if (Object.keys(perBackend).length === 0 ||
        Object.keys(item.common || {}).length > 0 ||
        Object.keys(item.forks || {}).length > 0)
      emit(DEFAULT_BACKEND, modelPath, item)
    for (var id in perBackend) {
      if (!backendIncluded(id)) continue
      emit(id, modelPath, perBackend[id])
    }
  }

  return store
}

// Get the resolved tuning for a model, considering preferred_build and fork override
function resolveModelTuning(iniData, modelPath, chosenBuild) {
  var modelEntry = (iniData && iniData.models && iniData.models[modelPath]) ? iniData.models[modelPath] : null
  if (!modelEntry) return null

  var common = Object.assign({}, modelEntry.common || {})
  var build = chosenBuild || common.preferredBuild || ""
  var forkTuning = null

  if (build && modelEntry.forks) {
    // Try exact build path match
    if (modelEntry.forks[build]) {
      forkTuning = modelEntry.forks[build]
    } else {
      // Try matching by base name / keyword (e.g. "turboquant")
      for (var f in modelEntry.forks) {
        if (build.indexOf(f) !== -1 || f.indexOf(build) !== -1) {
          forkTuning = modelEntry.forks[f]
          break
        }
      }
    }
  }

  var merged = Object.assign({}, common)
  if (forkTuning) {
    for (var key in forkTuning) {
      merged[key] = forkTuning[key]
    }
  }

  // The name this model answers to: the row's field, the legacy key, then
  // what the file name derives to. Reported under `alias` because that is
  // the question being answered -- the stored field is modelAlias.
  var alias = String(merged.modelAlias || "").trim() ||
              String(merged.alias || "").trim() ||
              deriveDefaultAlias(modelPath)

  return {
    tuning: merged,
    preferredBuild: common.preferredBuild || "",
    alias: alias
  }
}

// ---- llama-server native router (--models-preset) ----
//
// llama.cpp's own INI format differs from this plugin's models.ini: keys are
// long flags without leading dashes ("gpu-layers = 8"), and an unknown key
// aborts the launch. The data handed in here comes from fromProfiles(), whose
// keys are camelCase (the serialized models.ini snake_case is a file-only
// spelling). Section names become the model ids clients see: the alias.

// Router argv: the preset INI is the entire model catalogue; the binary acts
// as the router when it gets --models-preset and no --model.
function routerLaunchArgs(binary, host, port, presetPath, cfg) {
  cfg = cfg || {}
  var args = [
    binary,
    "--host", host,
    "--port", String(port),
    "--models-preset", presetPath,
    // Prometheus endpoint, so Stats keeps working as in single-model mode.
    "--metrics"
  ]
  if (cfg.modelsMax > 0) args.push("--models-max", String(cfg.modelsMax))
  if (cfg.extraPieces) args = args.concat(cfg.extraPieces)
  return args
}

// camelCase tuning field -> llama.cpp INI key (see `llama-server --help`).
var ROUTER_KEY_MAP = {
  contextSize: "ctx-size",
  gpuLayers: "gpu-layers",
  threads: "threads",
  batchSize: "batch-size",
  ubatchSize: "ubatch-size",
  cacheRam: "cache-ram",
  cacheTypeK: "cache-type-k",
  cacheTypeV: "cache-type-v",
  loadMode: "load-mode",
  parallel: "parallel",
  nCpuMoe: "n-cpu-moe",
  keepAlive: "keep-alive",
  temperature: "temperature",
  flashAttn: "flash-attn"
}

// Flags with no value. Only emitted when true: llama.cpp rejects a bare
// "--cpu-moe"-style key without a negation existing.
var ROUTER_BOOL_KEYS = {
  cpuMoe: "cpu-moe",
  noRepack: "no-repack"
}

// Tri-state defaults that mean "let llama.cpp decide".
var ROUTER_SKIP_VALUES = ["", "auto", "none", "default"]
// Numeric "auto" sentinels: 0/"" leave the flag out.
var ROUTER_ZERO_IS_DEFAULT = {
  threads: true, batchSize: true, ubatchSize: true, contextSize: true,
  nCpuMoe: true, cacheRam: true, parallel: true
}

// Renders the plugin data ("fromProfiles" output shape) as a llama.cpp router
// preset INI, one section per model keyed by its alias.
//
// opts.binary is the build the router is launched with. Tuning is stored per
// build as well as per model -- that is where context, batch and cache types
// usually live, since builds differ in what they accept -- and the router
// runs every model on that one binary, so its per-build tuning is exactly the
// tuning that applies. Without it a model tuned only per build reached the
// router with llama.cpp's defaults. Tuning kept for another build stays out:
// an option this binary does not know stops the model from loading.
// opts.cacheTypes, when given, is what that build accepts for the KV cache; a
// type from another fork is dropped the same way.
function toRouterIni(iniData, opts) {
  var out = "version = 1\n"
  if (!iniData || !iniData.models) return out
  var binary = String((opts && opts.binary) || "")
  var cacheTypes = opts && opts.cacheTypes && opts.cacheTypes.length ? opts.cacheTypes : null

  var seenAliases = {}
  for (var modelPath in iniData.models) {
    var entry = iniData.models[modelPath]
    var tuning = {}
    var common = entry.common || {}
    for (var ck in common) tuning[ck] = common[ck]
    var perBuild = binary !== "" && entry.forks ? entry.forks[binary] : null
    if (perBuild) for (var fk in perBuild) tuning[fk] = perBuild[fk]
    if (cacheTypes) {
      if (cacheTypes.indexOf(String(tuning.cacheTypeK)) === -1) delete tuning.cacheTypeK
      if (cacheTypes.indexOf(String(tuning.cacheTypeV)) === -1) delete tuning.cacheTypeV
    }
    // An alias set by hand in models.ini -- which the README invites -- went
    // in untouched, so "my model" or "gemma[v2]" produced a section an INI
    // parser reads differently or rejects, and that model answered to no name
    // at all in router mode.
    // modelAlias is the field the panel's row writes, and the one the direct
    // launch passes to --alias. Reading `alias` instead is why a name typed
    // in that row was honoured by a direct llama-server and ignored here.
    // `alias` stays as the legacy spelling, for a file written before the two
    // were reconciled and for data built by hand.
    var alias = safeAlias(tuning.modelAlias) || safeAlias(tuning.alias) ||
                deriveDefaultAlias(modelPath)
    // The default alias is the file's base name, so two real models with the
    // same name in different folders collide. Skipping the second dropped it
    // from the preset entirely -- it became unreachable by any name in router
    // mode, with nothing saying so. A collision is suffixed instead.
    if (seenAliases[alias]) {
      var n = 2
      while (seenAliases[alias + "-" + n]) n++
      alias = alias + "-" + n
    }
    seenAliases[alias] = true
    out += "\n[" + alias + "]\n"
    out += "model = " + modelPath + "\n"

    // Projector. The mode decides, which it did not before: mmprojPath sat in
    // ROUTER_KEY_MAP, so the generic loop below emitted "mmproj = <path>"
    // whenever a path was stored -- next to "no-mmproj = true" under mode
    // "off" (contradictory), and under mode "auto" it emitted the custom path
    // the user had already switched away from.
    //
    // "auto" means "the projector beside the model", which only the caller can
    // resolve, so it is passed in as autoMmproj; without it auto emits nothing
    // and llama.cpp applies its own default.
    var mmprojMode = String(tuning.mmprojMode || "auto")
    var projector = ""
    if (mmprojMode === "custom") projector = String(tuning.mmprojPath || "").trim()
    else if (mmprojMode === "auto") projector = String(entry.autoMmproj || "").trim()

    if (mmprojMode === "off") out += "no-mmproj = true\n"
    else if (projector !== "") out += "mmproj = " + projector + "\n"

    if (mmprojMode !== "off" && projector !== "") {
      if (String(tuning.mmprojOffload) === "on") out += "mmproj-offload = true\n"
      else out += "no-mmproj-offload = true\n"
    }

    // INI booleans take true/false, so the tri-state on/off flags become the
    // flag itself or its --no- counterpart.
    if (String(tuning.reasoningPreserve) === "on") out += "reasoning-preserve = true\n"
    else if (String(tuning.reasoningPreserve) === "off") out += "no-reasoning-preserve = true\n"

    for (var field in ROUTER_KEY_MAP) {
      var value = tuning[field]
      if (value === undefined || value === null) continue
      var str = String(value).trim()
      if (ROUTER_SKIP_VALUES.indexOf(str) !== -1) continue
      if (ROUTER_ZERO_IS_DEFAULT[field] && (str === "0" || str === "-1")) continue
      if (field === "gpuLayers" && str === "auto") continue
      out += ROUTER_KEY_MAP[field] + " = " + str + "\n"
    }

    for (var boolField in ROUTER_BOOL_KEYS) {
      if (tuning[boolField] === true) out += ROUTER_BOOL_KEYS[boolField] + " = true\n"
    }

    // Extra args are stored as raw llama.cpp tokens ("--flag value"); re-emit
    // them as INI pairs so a value still lands on the right flag.
    // Semicolons separate fragments here as they do everywhere else in the
    // plugin (Model.splitExtraArgs). Splitting on whitespace alone turned
    // "--temp 0.5; --no-warmup" into the value "0.5;" and a bare ";" into
    // its own "; = true" key.
    var pieces = String(tuning.extraArgs || "").split(/[\t ;]+/).filter(Boolean)
    for (var i = 0; i < pieces.length; i++) {
      var token = String(pieces[i])
      if (token === "--") continue
      if (token.slice(0, 2) === "--") {
        var next = pieces[i + 1]
        if (next !== undefined && String(next).slice(0, 2) !== "--") {
          out += token.slice(2) + " = " + next + "\n"
          i++
        } else
          out += token.slice(2) + " = true\n"
      } else if (token.slice(0, 1) === "-") {
        // Short flag without a long form: cannot be expressed as an INI key.
        continue
      } else {
        out += token + " = true\n"
      }
    }

  }

  return out
}

// The preset is the router's whole catalogue, and fromProfiles() only knows
// models somebody has tuned. A model that was scanned but never touched had no
// section, so the router answered 404 for it and the panel could not load it.
// Every scanned model gets a section; an untuned one runs on llama.cpp's
// defaults.
function withModels(iniData, modelPaths) {
  var res = iniData && iniData.models ? iniData : { models: {} }
  var paths = modelPaths || []
  for (var i = 0; i < paths.length; i++) {
    var p = String(paths[i] || "")
    if (p === "" || res.models[p]) continue
    res.models[p] = { common: { alias: deriveDefaultAlias(p) }, forks: {} }
  }
  return res
}

// Reads the router's /v1/models answer into what the panel keys on: paths.
// The running server is the only authority on which id a path answers to --
// the preset on disk may have been rewritten since launch -- and it lists
// every entry's argv, loaded or not, so the id of a path is always there.
function routerCatalogue(raw) {
  var res = { ids: {}, loaded: [], loading: [], failed: {} }
  var data
  try { data = JSON.parse(String(raw || "")) } catch (e) { return null }
  var list = (data && data.data) || []
  for (var i = 0; i < list.length; i++) {
    var id = String(list[i].id || "")
    var status = list[i].status || {}
    var args = status.args || []
    var idx = args.indexOf("--model")
    var path = idx !== -1 && idx + 1 < args.length ? String(args[idx + 1]) : id
    if (path === "" || id === "") continue
    res.ids[path] = id
    if (status.value === "loaded") res.loaded.push(path)
    else if (status.value === "loading") res.loading.push(path)
    // A model whose process died goes back to "unloaded" with the exit code
    // beside it; that code is the only sign the load was tried and failed.
    else if (status.failed === true) res.failed[path] = Number(status.exit_code) || 0
  }
  return res
}

if (typeof module !== "undefined") {
  module.exports = {
    withModels: withModels,
    routerCatalogue: routerCatalogue,
    deriveDefaultAlias: deriveDefaultAlias,
    parse: parse,
    serialize: serialize,
    fromProfiles: fromProfiles,
    toProfiles: toProfiles,
    resolveModelTuning: resolveModelTuning,
    routerLaunchArgs: routerLaunchArgs,
    toRouterIni: toRouterIni
  }
}
