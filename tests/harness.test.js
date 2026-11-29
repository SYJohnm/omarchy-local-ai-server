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
