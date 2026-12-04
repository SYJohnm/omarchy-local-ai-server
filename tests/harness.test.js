const test = require("node:test")
const assert = require("node:assert")
const Harness = require("../Harness.js")

const server = { baseUrl: "http://127.0.0.1:8080/v1", port: 8080, model: "qwen36-35b-iq3-rustingstrata", ctx: 65536, label: "RustingStrata" }

test("pi: the provider at this address is updated and keeps what is its own", () => {
  const before = JSON.stringify({ providers: {
    "local-llama": { name: "Local", baseUrl: "http://127.0.0.1:8080/v1/", apiKey: "k", compat: { thinkingFormat: "qwen" },
      models: [{ id: "Old-Name", name: "Old-Name", reasoning: true, contextWindow: 4096, maxTokens: 8192, cost: { input: 0.15 } }, { id: "router-leftover" }] },
    cloud: { baseUrl: "https://example.test/v1", apiKey: "secret", models: [{ id: "x" }] } } })
  const out = JSON.parse(Harness.write("pi", before, server).text)
  const p = out.providers["local-llama"]
  assert.deepStrictEqual(p.models.map(m => m.id), ["qwen36-35b-iq3-rustingstrata"])
  assert.strictEqual(p.models[0].contextWindow, 65536)
  assert.strictEqual(p.models[0].maxTokens, 8192)
  assert.strictEqual(p.models[0].reasoning, true)              // kept
  assert.strictEqual(p.compat.thinkingFormat, "qwen")          // kept
  assert.deepStrictEqual(out.providers.cloud, { baseUrl: "https://example.test/v1", apiKey: "secret", models: [{ id: "x" }] })
})

test("pi: a server nothing points at yet gets a provider of its own", () => {
  const sub = { baseUrl: "http://127.0.0.1:8082/v1", port: 8082, model: "lfm3-sub", ctx: 8192, label: "llama.cpp" }
  const out = JSON.parse(Harness.write("pi", "", sub).text)
  assert.strictEqual(out.providers["local-8082"].baseUrl, "http://127.0.0.1:8082/v1")
  assert.strictEqual(out.providers["local-8082"].models[0].id, "lfm3-sub")
  assert.strictEqual(out.providers["local-8082"].models[0].maxTokens, 8192)
  assert.ok(Harness.write("pi", "{ not json", sub).error)
})

test("Hermes: only the model block changes", () => {
  const before = "model:\n  default: Old\n  provider: custom\n  base_url: http://127.0.0.1:9999/v1\nproviders:\n  local-llama:\n    base_url: http://keep/v1\nagent:\n  reasoning_effort: minimal\n"
  assert.strictEqual(Harness.write("hermes", before, server).text,
    "model:\n  context_length: 65536\n  default: qwen36-35b-iq3-rustingstrata\n  provider: custom\n  base_url: http://127.0.0.1:8080/v1\nproviders:\n  local-llama:\n    base_url: http://keep/v1\nagent:\n  reasoning_effort: minimal\n")
  assert.ok(Harness.write("hermes", "agent:\n  x: 1\n", server).error)
  assert.strictEqual(Harness.write("hermes", "", server).error, "not found")
})

test("dsh: the llamacpp entry of the patch layer, comments and other entries untouched", () => {
  const before = "# note\n- id: llamacpp\n  config:\n    baseURL: http://old/v1\n    model: /a/path.gguf\n# next\n- id: llm-pi-ai\n  config:\n    model: keep-me\n"
  assert.strictEqual(Harness.write("dsh", before, server).text,
    "# note\n- id: llamacpp\n  config:\n    baseURL: http://127.0.0.1:8080/v1\n    model: qwen36-35b-iq3-rustingstrata\n# next\n- id: llm-pi-ai\n  config:\n    model: keep-me\n")
  assert.ok(Harness.write("dsh", "- id: other\n", server).error)
})

test("a server that names no model is not written anywhere", () => {
  assert.ok(Harness.write("pi", "{}", { baseUrl: "http://h/v1", model: "" }).error)
})

const small = { baseUrl: "http://127.0.0.1:8082/v1", port: 8082, model: "lfm3-sub", ctx: 16384, label: "llama.cpp" }

test("omp: the provider is created, then replaced in place beside the others", () => {
  const first = Harness.write("omp", "", small)
  assert.match(first.text, /^providers:\n  local-8082:\n    baseUrl: http:\/\/127\.0\.0\.1:8082\/v1\n/)
  assert.match(first.text, /contextWindow: 16384/)

  const before = "providers:\n  other:\n    baseUrl: x\n  local-8082:\n    baseUrl: old\n    models:\n      - id: a\nfoo: 1\n"
  const out = Harness.write("omp", before, small).text
  assert.ok(!out.includes("baseUrl: old"), "the old entry was left beside the new one")
  assert.ok(out.includes("  other:\n    baseUrl: x\nfoo: 1\n"), "another provider or key was lost")
  assert.equal(Harness.write("omp", out, small).text, out, "writing twice changed the file")
})

test("OpenCode and crush: a provider is added and the rest of the file is kept", () => {
  const before = JSON.stringify({ theme: "system", plugins: ["p"], providers: { mine: { name: "kept" } } })
  for (const id of ["opencode", "crush"]) {
    const data = JSON.parse(Harness.write(id, before, small).text)
    assert.equal(data.theme, "system")
    assert.deepEqual(data.plugins, ["p"])
    assert.equal(data.providers.mine.name, "kept")
    assert.ok(data.providers["local-8082"], id + " has no provider for the server")
  }
  const oc = JSON.parse(Harness.write("opencode", "", small).text).providers["local-8082"]
  assert.equal(oc.settings.baseURL, small.baseUrl)
  assert.equal(oc.models["lfm3-sub"].limit.context, 16384)
  // A file with comments is not rewritten blind: its comments would be lost.
  assert.ok(Harness.write("opencode", "{ // mine\n}", small).error)
})

test("a harness with no file is created only where that is safe", () => {
  assert.equal(Harness.write("hermes", "", small).error, "not found")
  assert.equal(Harness.write("dsh", "", small).error, "not found")
  // Every listed harness has a command and a file for the install probe.
  for (const h of Harness.LIST) assert.ok(h.bin && h.path, h.id)
  assert.ok(Harness.probeScript().includes("command -v omp"))
})

test("pi: a provider named after another engine takes the name of the one that answers", () => {
  const strata = Object.assign({ engine: "rustingstrata" }, server)
  const before = JSON.stringify({ providers: {
    first: { baseUrl: "https://a.test/v1" },
    llamacpp: { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "k", models: [{ id: "old", reasoning: true }] },
    last: { baseUrl: "https://b.test/v1" } } })
  const r = Harness.write("pi", before, strata)
  const out = JSON.parse(r.text)
  assert.deepStrictEqual(Object.keys(out.providers), ["first", "rustingstrata", "last"])   // same place, new name
  assert.strictEqual(out.providers.rustingstrata.name, "RustingStrata")
  assert.strictEqual(out.providers.rustingstrata.apiKey, "k")                               // carried over
  assert.strictEqual(out.providers.rustingstrata.models[0].reasoning, true)
  assert.match(r.note, /was llamacpp/)
  // written again, nothing moves
  assert.deepStrictEqual(Object.keys(JSON.parse(Harness.write("pi", r.text, strata).text).providers), ["first", "rustingstrata", "last"])

  // the engine's name already taken by a provider somewhere else: neither is lost
  const taken = JSON.stringify({ providers: {
    rustingstrata: { baseUrl: "http://127.0.0.1:9000/v1" }, ollama: { baseUrl: "http://127.0.0.1:8080/v1" } } })
  const two = JSON.parse(Harness.write("pi", taken, strata).text).providers
  assert.strictEqual(two.rustingstrata.baseUrl, "http://127.0.0.1:9000/v1")
  assert.strictEqual(two["rustingstrata-8080"].baseUrl, "http://127.0.0.1:8080/v1")

  // a name of the user's own names no engine: the key stays, only what it is called follows
  const own = JSON.stringify({ providers: { "local-llama": { name: "Local llama-server", baseUrl: "http://127.0.0.1:8080/v1" } } })
  const kept = JSON.parse(Harness.write("pi", own, strata).text).providers
  assert.deepStrictEqual(Object.keys(kept), ["local-llama"])
  assert.strictEqual(kept["local-llama"].name, "RustingStrata")
})
