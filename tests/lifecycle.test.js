const test = require("node:test")
const assert = require("node:assert")
const fs = require("node:fs")
const http = require("node:http")
const net = require("node:net")
const os = require("node:os")
const path = require("node:path")
const { spawn, execFileSync } = require("node:child_process")
const Backends = require("../Backends.js")
const Model = require("../Model.js")

// ---- Pure helpers ----

test("installedBackends offers only backends with a binary", () => {
  const ids = (list) => list.map((b) => b.id)
  assert.deepStrictEqual(ids(Backends.installedBackends({ llamacpp: true, ollama: false }, true)), ["llamacpp"])
  assert.deepStrictEqual(ids(Backends.installedBackends({ llamacpp: false, ollama: true }, true)), ["ollama"])
  assert.deepStrictEqual(
    ids(Backends.installedBackends({ llamacpp: false, rustingstrata: true, polystrata: true }, true)),
    ["rustingstrata", "polystrata"])
  // Not probed yet: nothing is known, so nothing is hidden.
  assert.deepStrictEqual(ids(Backends.installedBackends({}, false)), Backends.ids())
  // Nothing installed: keep all, so the binary settings still make sense.
  assert.deepStrictEqual(ids(Backends.installedBackends({}, true)), Backends.ids())
})

test("statusLabel names the restart wait", () => {
  assert.strictEqual(Model.statusLabel(true, false, 0, "draining", 1), "Restarting · waiting for 1 request")
  assert.strictEqual(Model.statusLabel(true, false, 0, "draining", 2), "Restarting · waiting for 2 requests")
  assert.strictEqual(Model.statusLabel(true, false, 0, "", 0), "Running")
  assert.strictEqual(Model.statusLabel(false, true, 3, "", 0), "Starting… 3s")
})

test("stopPlan never reports an external server as stopped", () => {
  // Adopted root service: running, but not ours to stop.
  assert.strictEqual(Model.stopPlan(true, false, false, true, "/m/a.gguf", false), "blocked")
  // Ours, slots enabled, model known: save the cache first.
  assert.strictEqual(Model.stopPlan(true, false, true, true, "/m/a.gguf", false), "save")
  // Ours without a slot cache, or before a model is known.
  assert.strictEqual(Model.stopPlan(true, false, true, false, "/m/a.gguf", false), "stop")
  assert.strictEqual(Model.stopPlan(true, false, true, true, "", false), "stop")
  // Still loading (serverProc already exited) and the pre-launch wrapper.
  assert.strictEqual(Model.stopPlan(false, true, false, true, "/m/a.gguf", false), "stop")
  assert.strictEqual(Model.stopPlan(false, false, false, true, "/m/a.gguf", true), "stop")
  // Nothing running.
  assert.strictEqual(Model.stopPlan(false, false, false, true, "/m/a.gguf", false), "none")
})

test("slotPrefix keeps the file name and is unique per full path", () => {
  const a = Backends.slotPrefix("/m/a/Qwen 3.6 (Q4).gguf")
  const b = Backends.slotPrefix("/m/b/Qwen 3.6 (Q4).gguf")
  assert.ok(a.startsWith("Qwen_3.6__Q4_.gguf-"))
  assert.strictEqual(a.indexOf("/"), -1)
  assert.notStrictEqual(a, b)
  assert.strictEqual(Backends.slotPrefix(""), "")
})

test("unitName and procMarker support instance indexing", () => {
  assert.strictEqual(Backends.unitName("io.github.test", "llamacpp"), "io-github-test-llamacpp")
  assert.strictEqual(Backends.unitName("io.github.test", "llamacpp", 0), "io-github-test-llamacpp")
  assert.strictEqual(Backends.unitName("io.github.test", "llamacpp", 1), "io-github-test-llamacpp-1")
  assert.strictEqual(Backends.unitName("io.github.test", "llamacpp", 2), "io-github-test-llamacpp-2")
  assert.strictEqual(Backends.procMarker("io.github.test", "llamacpp", 1), "io-github-test-llamacpp-1-proc")
})

test("systemoneLaunchArgs appends extra pieces once and keeps env out of argv", () => {
  const args = Backends.systemoneLaunchArgs(
    "/bin/llama-server", "/m/model.gguf", "127.0.0.1", 8081, "/slots", {
      ngl: "99", cacheTypeK: "q8_0", cacheTypeV: "q8_0", loadMode: "mmap",
      threads: 8, cpuMoe: false, nCpuMoe: "", parallel: "2", systemoneCtx: "4096",
      extraPieces: ["--temp", "0.5", "--foo"], envPrefix: "A='b'"
    })

  assert.deepStrictEqual(args.slice(0, 8), [
    "/bin/llama-server", "--model", "/m/model.gguf", "--host", "127.0.0.1",
    "--port", "8081", "--slot-save-path"
  ])
  assert.strictEqual(args.filter((x) => x === "--temp").length, 1)
  assert.strictEqual(args.filter((x) => x === "0.5").length, 1)
  assert.strictEqual(args.filter((x) => x === "--foo").length, 1)
  assert.strictEqual(args.filter((x) => x.indexOf("A=") === 0).length, 0)
})

// ---- slot_kv.py against a fake llama-server ----

const SLOT_KV = path.join(__dirname, "..", "slot_kv.py")
const FAKE = path.join(__dirname, "fixtures", "fake_backend.py")

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function post(port, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/completion", method: "POST" }, (res) => {
      res.resume()
      res.on("end", resolve)
    })
    req.on("error", reject)
    req.end(JSON.stringify(body || {}))
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startFake(t, name, slotDir, extraEnv) {
  const port = await freePort()
  const proc = spawn("python3", [FAKE, String(port)],
    { env: { ...process.env, NAME: name, SLOT_DIR: slotDir, ...(extraEnv || {}) }, stdio: ["ignore", "pipe", "pipe"] })
  t.after(() => proc.kill("SIGTERM"))
  for (let i = 0; i < 50; i++) {
    const up = await new Promise((resolve) => {
      http.get({ host: "127.0.0.1", port, path: "/health" }, (res) => { res.resume(); resolve(res.statusCode === 200) })
        .on("error", () => resolve(false))
    })
    if (up) break
    await sleep(100)
  }
  return { port, stop: () => proc.kill("SIGTERM") }
}

// `url` overrides the endpoint built from the port, for the cases that are
// about the URL itself rather than about a server answering on it.
function slotKv(action, port, dir, prefix, url) {
  const endpoint = url !== undefined ? url : "http://127.0.0.1:" + port
  return execFileSync("python3", [SLOT_KV, action, "--url", endpoint,
    "--dir", dir, "--prefix", prefix], { encoding: "utf8" }).trim()
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lai-slotkv-"))
}

test("save writes one file per non-empty slot and no stray .tmp", async (t) => {
  const dir = tmpDir()
  const srv = await startFake(t, "A", dir)
  await post(srv.port)
  const out = slotKv("save", srv.port, dir, "A.gguf")
  assert.match(out, /^saved 100 tokens/)
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ["A.gguf.slot0.bin"])
})

// ik_llama.cpp writes "<file>.checkpoints" beside the save. Left under the
// .tmp name it is not found on restore, and the whole prompt is reprocessed.
test("save carries a server's companion files through the rename", async (t) => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, "A.gguf.slot0.bin.stale"), "from another build")
  const srv = await startFake(t, "A", dir, { SIDECAR: "1" })
  await post(srv.port)
  slotKv("save", srv.port, dir, "A.gguf")
  assert.deepStrictEqual(fs.readdirSync(dir).sort(),
    ["A.gguf.slot0.bin", "A.gguf.slot0.bin.checkpoints"])
})

test("a saved cache and its directory are private", async (t) => {
  const dir = tmpDir()
  const srv = await startFake(t, "A", dir)
  await post(srv.port)
  slotKv("save", srv.port, dir, "A.gguf")
  const file = path.join(dir, "A.gguf.slot0.bin")
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700)
})

test("an oversized response is refused instead of read into memory", async (t) => {
  const dir = tmpDir()
  const srv = await startFake(t, "A", dir, { HUGE_SLOTS: "2000000" })
  const out = slotKv("save", srv.port, dir, "A.gguf")
  assert.match(out, /^save failed: response too large/)
  assert.deepStrictEqual(fs.readdirSync(dir), [])
})

test("restore brings a saved cache back into a fresh server", async (t) => {
  const dir = tmpDir()
  const first = await startFake(t, "A", dir)
  await post(first.port)
  await post(first.port)
  slotKv("save", first.port, dir, "A.gguf")
  first.stop()
  const second = await startFake(t, "A", dir)
  assert.match(slotKv("restore", second.port, dir, "A.gguf"), /^restored 200 tokens/)
})

test("an empty save never overwrites a good cache", async (t) => {
  const dir = tmpDir()
  const first = await startFake(t, "A", dir)
  await post(first.port)
  slotKv("save", first.port, dir, "A.gguf")
  first.stop()
  const second = await startFake(t, "A", dir)
  // Nothing processed yet: slot 0 is empty, so the 100-token file must survive.
  assert.match(slotKv("save", second.port, dir, "A.gguf"), /^saved 0 tokens/)
  assert.match(slotKv("restore", second.port, dir, "A.gguf"), /^restored 100 tokens/)
})

test("restore falls back to the old single-file name for slot 0", async (t) => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, "A.gguf.slot.bin"), JSON.stringify({ model: "A", tokens: 42 }))
  const srv = await startFake(t, "A", dir)
  assert.match(slotKv("restore", srv.port, dir, "A.gguf"), /slot 0 <- A\.gguf\.slot\.bin: 42 tokens/)
})

test("a cache the server rejects is reported, not fatal", async (t) => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, "A.gguf.slot0.bin"), JSON.stringify({ model: "B", tokens: 5 }))
  const srv = await startFake(t, "A", dir)
  assert.match(slotKv("restore", srv.port, dir, "A.gguf"), /slot 0 rejected/)
})

test("a non-http endpoint is refused before anything is opened", () => {
  // The URL is built by the widget from host:port, so this is defence in
  // depth: urlopen also speaks file:, and a scheme arriving from a settings
  // file copied between machines would make the helper read a local file.
  const dir = tmpDir()
  assert.match(slotKv("save", null, dir, "A.gguf", "file:///etc/passwd"),
               /^save failed: endpoint must be http or https/)
  assert.match(slotKv("restore", null, dir, "A.gguf", "notaurl"),
               /^restore failed: endpoint must be http or https/)
  assert.deepStrictEqual(fs.readdirSync(dir), [])
})

test("nothing saved and nothing reachable both exit cleanly", async (t) => {
  const dir = tmpDir()
  const srv = await startFake(t, "A", dir)
  assert.strictEqual(slotKv("restore", srv.port, dir, "A.gguf"), "no saved cache for A.gguf")
  const dead = await freePort()
  assert.match(slotKv("save", dead, dir, "A.gguf"), /^save failed: /)
})

// ---- llama.cpp builds ----

const BASE = { path: "/h/llama.cpp/build/bin/llama-server", real: "/h/llama.cpp/build/bin/llama-server",
  fork: "llama.cpp", commit: "662a0b0", date: "2026-08-31", gpu: "CUDA",
  cacheTypes: ["f32", "f16", "q8_0", "q4_0"] }
const TURBO = { path: "/h/tq/build/bin/llama-server", real: "/h/tq/build/bin/llama-server",
  fork: "llama-cpp-turboquant-cuda", commit: "424c3361e", date: "2026-09-02", gpu: "CUDA",
  cacheTypes: ["f32", "f16", "q8_0", "q4_0", "turbo4", "vbr"] }

test("auto picks the first build that accepts the cache types", () => {
  assert.strictEqual(Backends.resolveBuild([BASE, TURBO], "", "f16", "f16"), BASE)
  assert.strictEqual(Backends.resolveBuild([BASE, TURBO], "", "turbo4", "turbo4"), TURBO)
  assert.strictEqual(Backends.resolveBuild([BASE, TURBO], "", "q8_0", "vbr"), TURBO)
  // Nothing accepts it: still launchable on the first build, which reports why.
  assert.strictEqual(Backends.resolveBuild([BASE, TURBO], "", "nope", "f16"), BASE)
  assert.strictEqual(Backends.resolveBuild([], "", "f16", "f16"), null)
})

test("an explicit build wins, matched by path or real path", () => {
  assert.strictEqual(Backends.resolveBuild([BASE, TURBO], TURBO.path, "f16", "f16"), TURBO)
  const linked = Object.assign({}, TURBO, { path: "/h/.local/bin/llama-server" })
  assert.strictEqual(Backends.resolveBuild([BASE, linked], TURBO.real, "f16", "f16"), linked)
  // A build that has since disappeared falls back to auto.
  assert.strictEqual(Backends.resolveBuild([BASE], "/gone/llama-server", "f16", "f16"), BASE)
})

test("cache types follow the chosen build; auto offers every build's", () => {
  assert.deepStrictEqual(Backends.buildCacheTypes([BASE, TURBO], BASE.path), BASE.cacheTypes)
  assert.deepStrictEqual(Backends.buildCacheTypes([BASE, TURBO], ""),
    ["f32", "f16", "q8_0", "q4_0", "turbo4", "vbr"])
})

test("a build with an unreadable --help is not ruled out", () => {
  const blind = { path: "/x", cacheTypes: [] }
  assert.ok(Backends.buildSupports(blind, ["turbo4"]))
  assert.strictEqual(Backends.resolveBuild([blind, TURBO], "", "turbo4", "turbo4"), blind)
})

test("buildLabel names fork, short commit, date and GPU", () => {
  assert.strictEqual(Backends.buildLabel(TURBO), "llama-cpp-turboquant-cuda · 424c336 · 2026-09-02 · CUDA")
  assert.strictEqual(Backends.buildLabel({ fork: "llama.cpp (system package)", gpu: "CPU" }),
    "llama.cpp (system package) · CPU")
})

test("systemoneLaunchArgs gives the companion a physical batch of 1024 unless extra args set one", () => {
  const plain = Backends.systemoneLaunchArgs("/x/llama-server", "/m.gguf", "127.0.0.1", 8081, "/s", {})
  assert.strictEqual(plain[plain.indexOf("--ubatch-size") + 1], "1024")
  const own = Backends.systemoneLaunchArgs("/x/llama-server", "/m.gguf", "127.0.0.1", 8081, "/s", { extraPieces: ["-ub", "768"] })
  assert.ok(!own.includes("--ubatch-size") && own.includes("768"))
  const builds = [{ path: "/ik/llama-server", real: "/ik/llama-server", flags: ["--threads"] }]
  assert.ok(!Backends.systemoneLaunchArgs("/ik/llama-server", "/m.gguf", "127.0.0.1", 8081, "/s", { builds }).includes("--ubatch-size"))
})

test("systemoneLaunchArgs drops a flag the companion's build does not list", () => {
  const builds = [{ path: "/ik/llama-server", real: "/ik/llama-server", flags: ["--threads", "--gpu-layers"] }]
  const cfg = { loadMode: "auto", cacheTypeK: "f16", threads: 4, builds }
  const ik = Backends.systemoneLaunchArgs("/ik/llama-server", "/m.gguf", "127.0.0.1", 8081, "/s", cfg)
  assert.ok(!ik.includes("--load-mode") && !ik.includes("--cache-type-k"))
  assert.ok(ik.includes("--threads"))
  // An unknown build keeps everything, as before.
  const other = Backends.systemoneLaunchArgs("/x/llama-server", "/m.gguf", "127.0.0.1", 8081, "/s", cfg)
  assert.strictEqual(other[other.indexOf("--load-mode") + 1], "mmap+mlock")   // the companion stays in RAM
})
