const test = require("node:test")
const assert = require("node:assert")
const ModelsIni = require("../ModelsIni.js")

test("deriveDefaultAlias cleans common quantization and model names", () => {
  assert.strictEqual(
    ModelsIni.deriveDefaultAlias("/path/to/Qwen3.8-35B-A3B-Q4_K_M.gguf"),
    "qwen3.8-35b-a3b"
  )
  assert.strictEqual(
    ModelsIni.deriveDefaultAlias("LFM3-Omni-2B-Q8_0.gguf"),
    "lfm3-omni-2b"
  )
  assert.strictEqual(
    ModelsIni.deriveDefaultAlias("DeepSeek-R1-Distill-Qwen-14B-IQ4_NL.gguf"),
    "deepseek-r1-distill-qwen-14b"
  )
  assert.strictEqual(
    ModelsIni.deriveDefaultAlias("Mistral-7B-Instruct-v0.3.BF16.gguf"),
    "mistral-7b-instruct-v0.3"
  )
})

test("parse and serialize round-trips model and fork sections", () => {
  const iniText = `# Comment
[models."/m/qwen.gguf"]
alias = qwen-custom
preferred_build = /bin/llama-turbo
threads = 4
gpu_layers = -1
cpu_moe = false

[models."/m/qwen.gguf"::turboquant]
cache_type_k = turbo4
cache_type_v = turbo3
ctx_size = 95000
cpu_moe = true
`
  const parsed = ModelsIni.parse(iniText)
  assert.ok(parsed.models["/m/qwen.gguf"])
  assert.strictEqual(parsed.models["/m/qwen.gguf"].common.alias, "qwen-custom")
  assert.strictEqual(parsed.models["/m/qwen.gguf"].common.preferredBuild, "/bin/llama-turbo")
  assert.strictEqual(parsed.models["/m/qwen.gguf"].common.threads, "4")
  assert.strictEqual(parsed.models["/m/qwen.gguf"].common.cpuMoe, false)

  assert.ok(parsed.models["/m/qwen.gguf"].forks.turboquant)
  assert.strictEqual(parsed.models["/m/qwen.gguf"].forks.turboquant.cacheTypeK, "turbo4")
  assert.strictEqual(parsed.models["/m/qwen.gguf"].forks.turboquant.cpuMoe, true)

  const serialized = ModelsIni.serialize(parsed)
  const roundTripped = ModelsIni.parse(serialized)
  assert.deepStrictEqual(parsed, roundTripped)
})

test("resolveModelTuning merges common and fork overrides and fills alias", () => {
  const iniText = `
[models."/m/test.gguf"]
gpu_layers = -1
threads = 2
preferred_build = /bin/turbo

[models."/m/test.gguf"::/bin/turbo]
threads = 8
cache_type_k = turbo4
`
  const parsed = ModelsIni.parse(iniText)
  const resolved = ModelsIni.resolveModelTuning(parsed, "/m/test.gguf", "/bin/turbo")
  assert.strictEqual(resolved.alias, "test")
  assert.strictEqual(resolved.tuning.gpuLayers, "-1")
  assert.strictEqual(resolved.tuning.threads, "8")
  assert.strictEqual(resolved.tuning.cacheTypeK, "turbo4")
  assert.strictEqual(resolved.preferredBuild, "/bin/turbo")
})

test("fromProfiles converts legacy profiles store", () => {
  const legacy = {
    "llamacpp::/m/model.gguf": {
      threads: "4",
      llamaBuild: "/bin/turbo"
    },
    "llamacpp::/m/model.gguf::build::/bin/turbo": {
      cacheTypeK: "turbo4"
    }
  }
  const iniObj = ModelsIni.fromProfiles(legacy)
  assert.ok(iniObj.models["/m/model.gguf"])
  assert.strictEqual(iniObj.models["/m/model.gguf"].common.threads, "4")
  assert.strictEqual(iniObj.models["/m/model.gguf"].common.preferredBuild, "/bin/turbo")
  assert.strictEqual(iniObj.models["/m/model.gguf"].forks["/bin/turbo"].cacheTypeK, "turbo4")
})

test("toRouterIni cleans an alias set by hand", () => {
  // models.ini is documented as editable by hand, so the alias arrives
  // unchecked. It becomes an INI section name: "[my model]" and "[a]b]" are
  // read differently or rejected, and the model answers to no name at all.
  const ini = ModelsIni.toRouterIni({
    models: {
      "/m/one.gguf": { common: { alias: "my model" } },
      "/m/two.gguf": { common: { alias: "gemma[v2]" } }
    }
  })
  assert.ok(ini.includes("[my-model]"), ini)
  assert.ok(ini.includes("[gemma-v2]"), ini)
  assert.ok(!/\[[^\]\n]*[ \[]/.test(ini), "a section name still carries a space or a bracket: " + ini)
})

test("a file name that cleans to nothing still gets a usable alias", () => {
  // The fallback used to hand back the raw name, which is exactly the
  // characters the cleaning exists to remove.
  const ini = ModelsIni.toRouterIni({ models: { "/m/[[[.gguf": { common: {} } } })
  assert.ok(ini.includes("[model]"), ini)
})

// ---- Every backend whose model is a file, not just llama.cpp ----
//
// models.ini is the watched, hand-editable source of per-model tuning. It
// carried llama.cpp sections only, so an edit meant for RustingStrata or the
// decision model reached the llama.cpp profile and silently nothing else.

const MULTI = {
  "llamacpp::/m/a.gguf": { threads: "4", llamaBuild: "/bin/turbo", cpuMoe: true },
  "llamacpp::/m/a.gguf::build::/bin/turbo": { cacheTypeK: "turbo4" },
  "rustingstrata::/m/a.gguf": { contextSize: "32768", expertRam: "9000", modelAlias: "qwen36" },
  "polystrata::/m/b.gguf": { contextSize: "16384", cacheTypeK: "q8_0" },
  "systemone::/m/d.gguf": { threads: "4" },
  "systemone::/m/d.gguf::build::/bin/llama-server": { threads: "2" }
}

test("a profile for any file-backed backend survives the round trip", () => {
  const back = ModelsIni.toProfiles(ModelsIni.parse(ModelsIni.serialize(ModelsIni.fromProfiles(MULTI, ""))))
  // Same model, two backends, two sets of values that must not bleed together.
  assert.strictEqual(back["rustingstrata::/m/a.gguf"].contextSize, "32768")
  assert.strictEqual(back["rustingstrata::/m/a.gguf"].expertRam, "9000")
  assert.strictEqual(back["llamacpp::/m/a.gguf"].threads, "4")
  assert.strictEqual(back["llamacpp::/m/a.gguf"].contextSize, undefined)
  // preferred_build reads better in the file; it is llamaBuild on the way back.
  assert.strictEqual(back["llamacpp::/m/a.gguf"].llamaBuild, "/bin/turbo")
  assert.strictEqual(back["llamacpp::/m/a.gguf::build::/bin/turbo"].cacheTypeK, "turbo4")
  assert.strictEqual(back["polystrata::/m/b.gguf"].cacheTypeK, "q8_0")
  // Per-build sections work for a backend other than llama.cpp too: the
  // decision model is the one that has builds of its own.
  assert.strictEqual(back["systemone::/m/d.gguf::build::/bin/llama-server"].threads, "2")
  // A model tuned on one backend only must not be handed an empty profile on
  // another: that is a profile the panel then offers to reset, holding nothing.
  assert.strictEqual(back["llamacpp::/m/b.gguf"], undefined)
})

test("the file the plugin writes is the file it reads back, first time", () => {
  // flushSettings writes models.ini and watchChanges reads it straight back
  // into the profiles it came from. A conversion that is not idempotent turns
  // that into a write on every round: the first version of this gained an
  // invented alias section per pass before settling.
  const first = ModelsIni.serialize(ModelsIni.fromProfiles(MULTI, ""))
  const second = ModelsIni.serialize(ModelsIni.fromProfiles(ModelsIni.toProfiles(ModelsIni.parse(first)), ""))
  assert.strictEqual(second, first)
})

test("a file written before backends had sections still reads as llama.cpp", () => {
  const old = [
    '[models."/m/old.gguf"]',
    'alias = old',
    'threads = 8',
    '',
    '[models."/m/old.gguf"::/bin/turbo]',
    'cache_type_k = turbo4'
  ].join("\n")
  const back = ModelsIni.toProfiles(ModelsIni.parse(old))
  assert.strictEqual(back["llamacpp::/m/old.gguf"].threads, "8")
  assert.strictEqual(back["llamacpp::/m/old.gguf::build::/bin/turbo"].cacheTypeK, "turbo4")
  // And nothing else was invented for it.
  assert.deepStrictEqual(Object.keys(back).sort(),
    ["llamacpp::/m/old.gguf", "llamacpp::/m/old.gguf::build::/bin/turbo"])
})

test("emptying a section by hand still clears that profile", () => {
  // The header with no keys under it is how the file says "no tuning here".
  // Reading it as "nothing to say" would leave the old values in place and
  // put them back on the next save.
  assert.deepStrictEqual(ModelsIni.toProfiles(ModelsIni.parse('[models."/m/z.gguf"]\n')),
                         { "llamacpp::/m/z.gguf": {} })
  assert.deepStrictEqual(ModelsIni.toProfiles(ModelsIni.parse('[models.rustingstrata."/m/z.gguf"]\n')),
                         { "rustingstrata::/m/z.gguf": {} })
})

test("ollama is left out of models.ini, in both directions", () => {
  // Its profile is environment variables, and what it loads is a tag, not a
  // path -- so a section keyed by a file would misdescribe both. It would
  // also reach toRouterIni, which emits one preset entry per key: a tag there
  // is a router section naming a model llama.cpp cannot open.
  const data = ModelsIni.fromProfiles({
    "ollama::qwen3:8b": { keepAlive: "5m", contextSize: "8192" },
    "llamacpp::/m/a.gguf": { threads: "4" }
  }, "")
  assert.deepStrictEqual(Object.keys(data.models), ["/m/a.gguf"])
  assert.ok(!ModelsIni.serialize(data).includes("ollama"))
  // And a section someone adds by hand is dropped rather than carried forward.
  const back = ModelsIni.toProfiles(ModelsIni.parse(
    '[models.ollama."qwen3:8b"]\nkeep_alive = 5m\n'))
  assert.deepStrictEqual(back, {})
})

test("another backend's tuning stays out of the router preset", () => {
  // Router mode is llama.cpp's own; it walks `models` and would otherwise
  // read whatever sits on the entry.
  const data = ModelsIni.fromProfiles({
    "llamacpp::/m/a.gguf": { alias: "a", contextSize: "4096" },
    "rustingstrata::/m/a.gguf": { contextSize: "32768", expertRam: "9000" }
  }, "")
  const ini = ModelsIni.toRouterIni(data)
  assert.ok(ini.includes("ctx-size = 4096"), ini)
  assert.ok(!ini.includes("32768"), ini)
  assert.ok(!ini.includes("expert"), ini)
})

// ---- One field for the model's name ----

test("the Model alias row reaches router mode", () => {
  // It did not. toRouterIni read `alias` -- models.ini's own invention,
  // derived from the file name -- while the row writes modelAlias and the
  // direct launch passes that to --alias. So a name typed in the row was
  // honoured by a direct llama-server and ignored behind the router, which
  // answered to the derived name with nothing saying so.
  const ini = ModelsIni.toRouterIni(ModelsIni.fromProfiles({
    "llamacpp::/m/Qwen3.8-35B-A3B-Q4_K_M.gguf": { modelAlias: "mine", contextSize: "4096" }
  }, ""))
  assert.ok(ini.includes("[mine]"), ini)
  assert.ok(!ini.includes("[qwen3.8-35b-a3b]"), ini)
})

test("a legacy alias that only repeats the file name is dropped, not pinned", () => {
  // That is what the old code wrote for every model, so it decides nothing.
  // Keeping it would pin the name into the profile, and a file renamed later
  // would go on answering to its old one.
  const back = ModelsIni.toProfiles(ModelsIni.parse(ModelsIni.serialize(ModelsIni.fromProfiles({
    "llamacpp::/m/Qwen3.8-35B-A3B-Q4_K_M.gguf": { alias: "qwen3.8-35b-a3b", threads: "4" }
  }, ""))))
  const p = back["llamacpp::/m/Qwen3.8-35B-A3B-Q4_K_M.gguf"]
  assert.strictEqual(p.alias, undefined)
  assert.ok(!p.modelAlias)
  assert.strictEqual(p.threads, "4")
  // And the name it answers to does not move: the fallback derives the same.
  assert.ok(ModelsIni.toRouterIni(ModelsIni.fromProfiles(back, "")).includes("[qwen3.8-35b-a3b]"))
})

test("a legacy alias somebody chose is migrated into the row's field", () => {
  // From a profiles store written by an older version...
  const fromStore = ModelsIni.toProfiles(ModelsIni.parse(ModelsIni.serialize(ModelsIni.fromProfiles({
    "llamacpp::/m/a.gguf": { alias: "chosen-by-hand", threads: "4" }
  }, ""))))
  assert.strictEqual(fromStore["llamacpp::/m/a.gguf"].modelAlias, "chosen-by-hand")
  assert.strictEqual(fromStore["llamacpp::/m/a.gguf"].alias, undefined)

  // ...and from a file written before the two were reconciled, or by hand
  // from the example the README used to carry.
  const fromFile = ModelsIni.toProfiles(ModelsIni.parse(
    '[models."/m/a.gguf"]\nalias = chosen-by-hand\nthreads = 4\n'))
  assert.strictEqual(fromFile["llamacpp::/m/a.gguf"].modelAlias, "chosen-by-hand")
  assert.strictEqual(fromFile["llamacpp::/m/a.gguf"].alias, undefined)

  // The row wins over the legacy key when a profile carries both.
  const both = ModelsIni.toProfiles(ModelsIni.parse(
    '[models."/m/a.gguf"]\nalias = old\nmodel_alias = new\n'))
  assert.strictEqual(both["llamacpp::/m/a.gguf"].modelAlias, "new")
})

test("an empty profile stops coming back", () => {
  // The alias was invented for every profile, so a model whose tuning was all
  // cleared still had a section, which parsed to a profile holding nothing --
  // enough for the panel to offer to reset it. Nothing is written for it now.
  const written = ModelsIni.serialize(ModelsIni.fromProfiles({ "llamacpp::/m/a.gguf": {} }, ""))
  assert.ok(!written.includes("/m/a.gguf"), written)
  assert.deepStrictEqual(ModelsIni.toProfiles(ModelsIni.parse(written)), {})
})
