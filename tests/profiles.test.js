const test = require("node:test")
const assert = require("node:assert")
const Profiles = require("../Profiles.js")

// The live property object Panel.qml snapshots from.
function live(overrides) {
  return Object.assign({
    gpuLayers: "-1", threads: "7", contextSize: "80000",
    batchSize: "1024", ubatchSize: "512",
    cacheTypeK: "turbo4", cacheTypeV: "turbo3", cacheRam: "", temperature: "0.6",
    cpuMoe: true, nCpuMoe: "", noRepack: true,
    loadMode: "mmap", flashAttn: "on", specType: "draft-mtp", specTypeUserSet: true,
    extraArgs: "-np 1", keepAlive: "",
    hiddenBuiltins: ["threads"], builtinStash: { threads: "4" },
    customParams: [{ key: "--parallel", value: "2" }]
  }, overrides || {})
}

test("a profile is keyed by backend as well as model", () => {
  // The same weights reachable both ways still need two profiles: one is argv
  // flags, the other environment variables.
  assert.notStrictEqual(
    Profiles.key("llamacpp", "qwen3:8b"),
    Profiles.key("ollama", "qwen3:8b"))
  // No model, no key -- the caller stores against the defaults instead.
  assert.strictEqual(Profiles.key("llamacpp", ""), "")
})

test("rekey moves a System One profile to the model it now keys on", () => {
  const from = live()
  const store = Profiles.set({}, "systemone", "/m/chat.gguf", from)

  const moved = Profiles.rekey(store, "systemone", "/m/chat.gguf", "/m/decision.gguf")
  assert.deepStrictEqual(Profiles.get(moved, "systemone", "/m/decision.gguf"), Profiles.resolve(from))
  assert.strictEqual(Profiles.get(moved, "systemone", "/m/chat.gguf"), null)

  // A target that already has a profile wins; the other one is left alone.
  const both = Profiles.set(moved, "systemone", "/m/chat.gguf", live({ threads: "9" }))
  const kept = Profiles.rekey(both, "systemone", "/m/chat.gguf", "/m/decision.gguf")
  assert.strictEqual(Profiles.get(kept, "systemone", "/m/decision.gguf"),
                     Profiles.get(both, "systemone", "/m/decision.gguf"))
  assert.notStrictEqual(Profiles.get(kept, "systemone", "/m/chat.gguf"), null)

  // Nothing to move, or nowhere to move it.
  assert.strictEqual(Profiles.rekey(both, "systemone", "", "/m/x.gguf"), both)
  assert.strictEqual(Profiles.rekey(both, "systemone", "/m/chat.gguf", ""), both)
})

test("snapshot copies structured fields rather than aliasing them", () => {
  const source = live()
  const snap = Profiles.snapshot(source)
  source.customParams.push({ key: "--threads-http", value: "4" })
  source.hiddenBuiltins.push("ngl")
  source.builtinStash.threads = "99"
  assert.deepStrictEqual(snap.customParams, [{ key: "--parallel", value: "2" }])
  assert.deepStrictEqual(snap.hiddenBuiltins, ["threads"])
  assert.deepStrictEqual(snap.builtinStash, { threads: "4" })
})

test("resolve fills fields a stored profile predates", () => {
  // A profile written before the plugin gained a field must not leave that
  // field holding whatever the previously selected model set it to.
  const resolved = Profiles.resolve({ contextSize: "4096" })
  assert.strictEqual(resolved.contextSize, "4096")
  assert.strictEqual(resolved.flashAttn, "auto")
  assert.strictEqual(resolved.cpuMoe, false)
  assert.deepStrictEqual(resolved.customParams, [])
})

test("set and remove return new stores, leaving the old one intact", () => {
  // QML re-evaluates bindings on assignment, not mutation.
  const empty = {}
  const one = Profiles.set(empty, "llamacpp", "/models/qwen.gguf", live())
  assert.deepStrictEqual(empty, {})
  assert.strictEqual(Profiles.has(one, "llamacpp", "/models/qwen.gguf"), true)

  const gone = Profiles.remove(one, "llamacpp", "/models/qwen.gguf")
  assert.strictEqual(Profiles.has(gone, "llamacpp", "/models/qwen.gguf"), false)
  assert.strictEqual(Profiles.has(one, "llamacpp", "/models/qwen.gguf"), true)
})

test("one model's tuning does not reach another", () => {
  let store = {}
  store = Profiles.set(store, "llamacpp", "/models/qwen35b.gguf", live({ contextSize: "80000", cpuMoe: true }))
  store = Profiles.set(store, "llamacpp", "/models/minicpm.gguf", live({ contextSize: "8192", cpuMoe: false }))
  assert.strictEqual(Profiles.get(store, "llamacpp", "/models/qwen35b.gguf").contextSize, "80000")
  assert.strictEqual(Profiles.get(store, "llamacpp", "/models/minicpm.gguf").contextSize, "8192")
  assert.strictEqual(Profiles.get(store, "llamacpp", "/models/qwen35b.gguf").cpuMoe, true)
  assert.strictEqual(Profiles.get(store, "llamacpp", "/models/minicpm.gguf").cpuMoe, false)
})

test("a model with no profile reports none rather than an empty one", () => {
  assert.strictEqual(Profiles.get({}, "llamacpp", "/models/unknown.gguf"), null)
  assert.strictEqual(Profiles.has({}, "llamacpp", "/models/unknown.gguf"), false)
  // Which is what lets the panel fall back to resolve(null).
})



test("migrating a pre-profile settings file keeps the tuned model tuned", () => {
  // The one flat tuning set in an older file was tuned for the model it names,
  // so it becomes that model's profile.
  const parsed = { version: 2, backend: "llamacpp", selectedModel: "/models/minicpm.gguf" }
  const { profiles } = Profiles.fromSettings(parsed, Profiles.snapshot(live()))
  assert.strictEqual(Profiles.get(profiles, "llamacpp", "/models/minicpm.gguf").cacheTypeK, "turbo4")
  // The profile is seeded from the live values, not a separate defaults store.
  assert.strictEqual(Profiles.get(profiles, "llamacpp", "/models/minicpm.gguf").contextSize, "80000")
})

test("migrating a file with no selected model writes no profile", () => {
  const { profiles } = Profiles.fromSettings(
    { version: 2, backend: "llamacpp" }, Profiles.snapshot(live()))
  assert.deepStrictEqual(profiles, {})
})

test("a v3 file round-trips", () => {
  const parsed = {
    version: 3,
    backend: "ollama",
    profiles: { "llamacpp::/models/qwen.gguf": { contextSize: "80000" } }
  }
  const { profiles } = Profiles.fromSettings(parsed, Profiles.snapshot(live({ contextSize: "8192" })))
  assert.strictEqual(Profiles.get(profiles, "llamacpp", "/models/qwen.gguf").contextSize, "80000")
})

test("build profiles inherit the common profile and override it field by field", () => {
  const build = "/h/turbo/build/bin/llama-server"
  let store = Profiles.set({}, "llamacpp", "/m/q.gguf", Profiles.resolve(live({ contextSize: "4096" })))
  store = Profiles.setFor(store, "llamacpp", "/m/q.gguf", build, { cacheTypeK: "turbo4", contextSize: "8192" })

  assert.strictEqual(Profiles.getFor(store, "llamacpp", "/m/q.gguf", build).cacheTypeK, "turbo4")
  const resolved = Profiles.resolveFor(store, "llamacpp", "/m/q.gguf", build)
  assert.strictEqual(resolved.cacheTypeK, "turbo4")
  assert.strictEqual(resolved.contextSize, "8192")
  assert.strictEqual(resolved.threads, "7", "a field absent from the build profile still comes from common")

  const other = Profiles.resolveFor(store, "llamacpp", "/m/q.gguf", "/h/main/llama-server")
  assert.strictEqual(other.cacheTypeK, "turbo4", "a build with no profile shares the common tuning")
  assert.strictEqual(other.contextSize, "4096")
})

test("setField pins a build without materializing the common tuning", () => {
  const store = Profiles.setField({}, "llamacpp", "/m/q.gguf", "llamaBuild", "/h/turbo/llama-server")
  assert.deepStrictEqual(Object.keys(store), ["llamacpp::/m/q.gguf"])
  assert.strictEqual(store["llamacpp::/m/q.gguf"].llamaBuild, "/h/turbo/llama-server")
  const resolved = Profiles.resolveFor(store, "llamacpp", "/m/q.gguf", "/h/turbo/llama-server")
  assert.strictEqual(resolved.contextSize, "0")
})

test("removeFor drops one build and keeps common and the other build", () => {
  const build = "/h/turbo/llama-server"
  let store = Profiles.set({}, "llamacpp", "/m/q.gguf", { contextSize: "4096" })
  store = Profiles.setFor(store, "llamacpp", "/m/q.gguf", build, { contextSize: "8192" })
  store = Profiles.removeFor(store, "llamacpp", "/m/q.gguf", build)
  assert.strictEqual(Profiles.getFor(store, "llamacpp", "/m/q.gguf", build), null)
  assert.strictEqual(Profiles.get(store, "llamacpp", "/m/q.gguf").contextSize, "4096")
})

test("setFieldFor writes where the build reads the field from", () => {
  const P = require("../Profiles.js")
  let store = P.setField({}, "llamacpp", "/m/a.gguf", "contextSize", "4096")
  // No build profile: the model's own.
  store = P.setFieldFor(store, "llamacpp", "/m/a.gguf", "/b/llama", "contextSize", "8192")
  assert.strictEqual(P.get(store, "llamacpp", "/m/a.gguf").contextSize, "8192")
  assert.strictEqual(P.getFor(store, "llamacpp", "/m/a.gguf", "/b/llama"), null)
  // The build overrides the field: written there, or the edit would not show.
  store = P.setFor(store, "llamacpp", "/m/a.gguf", "/b/llama", { contextSize: "2048", threads: "4" })
  store = P.setFieldFor(store, "llamacpp", "/m/a.gguf", "/b/llama", "contextSize", "16384")
  assert.strictEqual(P.resolveFor(store, "llamacpp", "/m/a.gguf", "/b/llama").contextSize, "16384")
  assert.strictEqual(P.resolveFor(store, "llamacpp", "/m/a.gguf", "/b/llama").threads, "4")
  assert.strictEqual(P.get(store, "llamacpp", "/m/a.gguf").contextSize, "8192")
})

test("a second edit on a model with no build keeps the rest of its profile", () => {
  const P = require("../Profiles.js")
  const live = Object.assign(P.snapshot({}), { contextSize: "131072", cacheTypeK: "q4", modelAlias: "mine" })
  let store = P.touch({}, "rustingstrata", "/m/q.gguf", "", live)
  // the next edit (the MTP switch the panel makes on its own, or one by hand)
  store = P.touch(store, "rustingstrata", "/m/q.gguf", "", Object.assign({}, live, { specType: "draft-mtp" }))
  const p = P.get(store, "rustingstrata", "/m/q.gguf")
  assert.strictEqual(p.contextSize, "131072")
  assert.strictEqual(p.cacheTypeK, "q4")
  assert.strictEqual(p.modelAlias, "mine")
  assert.strictEqual(p.specType, "draft-mtp")

  // on a build, only what differs from the common profile is stored there
  store = P.touch(store, "llamacpp", "/m/q.gguf", "", live)
  store = P.touch(store, "llamacpp", "/m/q.gguf", "/b/llama", Object.assign({}, live, { threads: "4" }))
  assert.deepStrictEqual(P.getFor(store, "llamacpp", "/m/q.gguf", "/b/llama"), { threads: "4" })
  assert.strictEqual(P.get(store, "llamacpp", "/m/q.gguf").contextSize, "131072")
})
