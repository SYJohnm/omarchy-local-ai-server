// Basalt: the backend spec, the run config the plugin writes at launch, the
// launch line, and the health reply that tells it apart from the others.
//
// Basalt is the one engine here whose models are not GGUFs: a .basalt pack on
// disk, named in a JSON config the front reads. A wrong key or flag name in
// that config is a server that refuses to start with no sign of why on the
// page, which is what these cover.
import { test } from "node:test"
import assert from "node:assert"
import Backends from "../Backends.js"

const FRONT = "/home/u/basalt/bin/basalt"
const PACK = "/home/u/models-local/basalt/qwen4-stq-8gb.basalt"

function argOf(args, flag) {
  const i = args.indexOf(flag)
  return i === -1 ? null : args[i + 1]
}

test("Basalt is a backend of its own, told apart by its health service field", () => {
  const spec = Backends.get("basalt")
  assert.equal(spec.label, "Basalt")
  assert.equal(spec.healthKey, "service")
  assert.equal(spec.metricsMode, "strata")
  assert.equal(spec.modelKind, "file")
  assert.equal(spec.defaultPort, 8090)

  assert.ok(Backends.isOwnServerReply("basalt",
    '{"status":"ok","service":"basalt","model":"qwen4-stq-8gb"}\n200'))
  // The same server must not be adopted as another backend, which would then
  // watch it with the wrong metrics and be unable to stop it.
  for (const id of ["llamacpp", "rustingstrata", "polystrata", "strata", "ollama", "systemone"])
    assert.ok(!Backends.isOwnServerReply(id,
      '{"status":"ok","service":"basalt"}\n200'), id + " must not claim Basalt")
  // And Basalt must not claim a Strata or llama.cpp server.
  assert.ok(!Backends.isOwnServerReply("basalt", '{"status":"ok","service":"strata"}\n200'))
  assert.ok(!Backends.isOwnServerReply("basalt", '{"status":"ok"}\n200'))

  // Its models are packs, not GGUFs, and its tuning page has no layer control.
  assert.ok(!Backends.supports("basalt", "ngl"))
  assert.ok(!Backends.supports("basalt", "slotKv"))
  assert.ok(Backends.supports("basalt", "ctxSize"))

  assert.deepEqual(Backends.basaltBinaryCandidates("/home/u"), [
    "/home/u/basalt/bin/basalt", "/home/u/.local/bin/basalt",
    "/usr/local/bin/basalt", "/usr/bin/basalt"
  ])
  assert.deepEqual(Backends.basaltModelDirs("/home/u"), [
    "/home/u/models-local/basalt", "/home/u/models/basalt"
  ])
})

test("Basalt: the run config names the pack, the flags and the port", () => {
  const cfg = Backends.basaltRunConfig({
    model: PACK, alias: "qwen4-stq-8gb", contextSize: "131072",
    threads: "8", gpu: true, port: 8090
  })
  assert.equal(cfg.version, 2)
  assert.equal(cfg.models.length, 1)
  const entry = cfg.models[0]
  assert.equal(entry.model, PACK)
  assert.equal(entry.alias, "qwen4-stq-8gb")
  // The values the 8 GB STQ pack runs with; a pack without one of the named
  // components is refused at start, with a clear error.
  assert.equal(entry.kv, "int8")
  assert.equal(entry.drafter, "mtp")
  assert.equal(entry["ple-io"], "direct")
  assert.equal(entry.vision, "dynamic")
  assert.equal(entry["max-context"], 131072)
  // The engine has no --threads flag: a threads key would stop the start, so
  // the config must not carry one whatever the page holds.
  assert.ok(!("threads" in entry))
  assert.equal(entry.gpu, 0)
  assert.equal(cfg.server.port, 8090)
})

test("Basalt: blank tuning leaves the engine's defaults out of the config", () => {
  const cfg = Backends.basaltRunConfig({ model: PACK, gpu: false, port: 0 })
  const entry = cfg.models[0]
  assert.ok(!("max-context" in entry))
  assert.ok(!("gpu" in entry))
  // A nonsense port falls back to the backend's own rather than 0.
  assert.equal(cfg.server.port, 8090)
})

test("Basalt: the front is launched on the panel's endpoint, pasted args last", () => {
  const args = Backends.basaltLaunchArgs(FRONT, "/state/basalt.json", "127.0.0.1", 8090,
                                         ["--temperature", "0.7"])
  assert.deepEqual(args, [
    FRONT, "serve",
    "--config", "/state/basalt.json",
    "--host", "127.0.0.1",
    "--port", "8090",
    "--temperature", "0.7"
  ])
  // No pasted args: nothing extra on the line.
  assert.deepEqual(Backends.basaltLaunchArgs(FRONT, "/state/basalt.json", "127.0.0.1", 8090), [
    FRONT, "serve",
    "--config", "/state/basalt.json",
    "--host", "127.0.0.1",
    "--port", "8090"
  ])
})

test("Basalt: the installed backend list only offers it once the front exists", () => {
  const ids = found => Backends.installedBackends(found, true).map(function(b) { return b.id })
  assert.ok(ids({ basalt: FRONT }).includes("basalt"))
  // With other engines installed, it stays out until its front is found.
  assert.ok(!ids({ llamacpp: "/usr/bin/llama-server" }).includes("basalt"))
  // Nothing at all installed keeps everything, so the settings stay reachable.
  assert.ok(ids({}).includes("basalt"))
})