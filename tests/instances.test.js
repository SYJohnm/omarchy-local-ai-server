"use strict"

const test = require("node:test")
const assert = require("node:assert")
const Instances = require("../Instances.js")
const Backends = require("../Backends.js")

const PLUGIN = "io.github.syjohnm.local-ai-server"

function planFor(overrides) {
  return Instances.plan(Object.assign({
    pluginId: PLUGIN,
    backendId: "llamacpp",
    portBase: 8080,
    count: 1,
    reserved: [],
    unitName: Backends.unitName,
    procMarker: Backends.procMarker
  }, overrides || {}))
}

// ---- clampCount ----

test("only llama.cpp runs several instances", () => {
  assert.strictEqual(Instances.clampCount(4, "llamacpp"), 4)
  // ollama is one daemon configured by environment; a second on another port
  // would serve the same store with the same settings.
  assert.strictEqual(Instances.clampCount(4, "ollama"), 1)
  assert.strictEqual(Instances.clampCount(4, "systemone"), 1)
})

test("a router already answers for every model, so it stays one process", () => {
  assert.strictEqual(Instances.clampCount(3, "llamacpp", true), 1)
  assert.strictEqual(Instances.clampCount(3, "llamacpp", false), 3)
})

test("an unusable count reads as one rather than none", () => {
  for (const bad of [0, -2, "", null, undefined, "abc", NaN]) {
    assert.strictEqual(Instances.clampCount(bad, "llamacpp"), 1, `count ${String(bad)}`)
  }
})

test("the count is capped so a typo cannot launch a hundred servers", () => {
  assert.strictEqual(Instances.clampCount(999, "llamacpp"), Instances.MAX_INSTANCES)
})

test("a decimal count truncates instead of producing a fractional index", () => {
  assert.strictEqual(Instances.clampCount("2.9", "llamacpp"), 2)
})

// ---- portFor ----

test("ports are allocated from the base upwards", () => {
  assert.strictEqual(Instances.portFor(8080, 0), 8080)
  assert.strictEqual(Instances.portFor(8080, 3), 8083)
  assert.strictEqual(Instances.portFor("8080", 1), 8081)
})

test("a port that would not fit in 16 bits is refused, not wrapped", () => {
  assert.strictEqual(Instances.portFor(65535, 1), 0)
  assert.strictEqual(Instances.portFor(65534, 2), 0)
  assert.strictEqual(Instances.portFor(65534, 1), 65535)
})

test("a reserved port is skipped, so the decision companion is never collided with", () => {
  // System One defaults to 8081, which is exactly what chat instance 1 would
  // otherwise be handed from a base of 8080 -- and both would bind it.
  assert.strictEqual(Instances.portFor(8080, 0, [8081]), 8080)
  assert.strictEqual(Instances.portFor(8080, 1, [8081]), 8082)
  assert.strictEqual(Instances.portFor(8080, 2, [8081]), 8083)
  // Several reserved ports, in any order.
  assert.strictEqual(Instances.portFor(8080, 1, [8083, 8081]), 8082)
  assert.strictEqual(Instances.portFor(8080, 2, [8083, 8081]), 8084)
})

test("the base port is never skipped, even if it is reserved", () => {
  // Index 0 is the server the page has always managed; moving it would orphan
  // whatever is already running on it.
  assert.strictEqual(Instances.portFor(8080, 0, [8080]), 8080)
  assert.strictEqual(Instances.portFor(8080, 1, [8080]), 8081)
})

test("reserved ports are ignored when they are not ports", () => {
  assert.strictEqual(Instances.portFor(8080, 1, ["", null, "abc", 0, -1]), 8081)
  assert.strictEqual(Instances.portFor(8080, 1, undefined), 8081)
})

test("the plan routes around the companion's port", () => {
  const rows = planFor({ count: 3, reserved: [8081] })
  assert.deepStrictEqual(rows.map(r => r.port), [8080, 8082, 8083])
})

test("a nonsense base yields no port", () => {
  assert.strictEqual(Instances.portFor("", 0), 0)
  assert.strictEqual(Instances.portFor(0, 0), 0)
  assert.strictEqual(Instances.portFor("abc", 0), 0)
})

// ---- plan ----

test("one instance keeps the names an older version launched under", () => {
  const [first] = planFor({ count: 1 })
  // Index 0 carries no suffix, so a server left running by a previous build
  // of the widget is still found by its unit and its marker.
  assert.strictEqual(first.unitName, "io-github-syjohnm-local-ai-server-llamacpp")
  assert.strictEqual(first.procMarker, "io-github-syjohnm-local-ai-server-llamacpp-proc")
  assert.strictEqual(first.port, 8080)
  assert.strictEqual(first.primary, true)
})

test("each extra instance gets its own unit, marker and port", () => {
  const rows = planFor({ count: 3 })
  assert.strictEqual(rows.length, 3)
  assert.deepStrictEqual(rows.map(r => r.port), [8080, 8081, 8082])
  assert.deepStrictEqual(rows.map(r => r.unitName), [
    "io-github-syjohnm-local-ai-server-llamacpp",
    "io-github-syjohnm-local-ai-server-llamacpp-1",
    "io-github-syjohnm-local-ai-server-llamacpp-2"
  ])
  // Distinct markers are what keep one instance's orphan sweep off another's
  // process.
  assert.strictEqual(new Set(rows.map(r => r.procMarker)).size, 3)
  assert.deepStrictEqual(rows.map(r => r.primary), [true, false, false])
})

test("the plan stops at the last index that has a usable port", () => {
  const rows = planFor({ count: 4, portBase: 65534 })
  assert.deepStrictEqual(rows.map(r => r.port), [65534, 65535])
})

test("the primary is still listed when its own port is unusable", () => {
  // The page has to be able to say why nothing can start, which it cannot do
  // for a row that is not there.
  const rows = planFor({ count: 2, portBase: "nonsense" })
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].port, 0)
})

test("a non-llama.cpp backend plans exactly one instance", () => {
  const rows = planFor({ backendId: "ollama", portBase: 11434, count: 4 })
  assert.strictEqual(rows.length, 1)
  assert.strictEqual(rows[0].port, 11434)
})

// ---- healthVerdict ----

test("an answering poll is alive", () => {
  assert.strictEqual(Instances.healthVerdict({ running: true, failures: 0 }), "alive")
})

test("a single missed poll is not a dead server", () => {
  // curl's timeout is one second and a busy server can be slower than that.
  assert.strictEqual(Instances.healthVerdict({ running: true, failures: 1 }), "grace")
  assert.strictEqual(Instances.healthVerdict({ running: true, failures: 2 }), "grace")
})

test("misses in a row are what call a running server gone", () => {
  assert.strictEqual(
    Instances.healthVerdict({ running: true, failures: Instances.FAILURES_BEFORE_GONE }), "gone")
  assert.strictEqual(Instances.healthVerdict({ running: true, failures: 99 }), "gone")
})

test("a starting server is never declared gone by a failed poll", () => {
  // It has not answered yet by definition; the startup timeout bounds the wait.
  assert.strictEqual(
    Instances.healthVerdict({ running: false, starting: true, failures: 99 }), "grace")
  assert.strictEqual(
    Instances.healthVerdict({ running: true, starting: true, failures: 99 }), "grace")
})

test("the threshold is adjustable for a slower poll", () => {
  assert.strictEqual(Instances.healthVerdict({ running: true, failures: 1, threshold: 1 }), "gone")
})

// ---- rateAfterIdle ----

test("a rate shows while tokens are still arriving", () => {
  assert.strictEqual(Instances.rateAfterIdle(24.5, 0), 24.5)
  assert.strictEqual(Instances.rateAfterIdle(24.5, 1000), 24.5)
})

test("a rate is released once the server has been quiet", () => {
  // The old behaviour kept the last rate for the life of the process, so the
  // bar reported a request that had finished an hour earlier.
  assert.strictEqual(Instances.rateAfterIdle(24.5, Instances.RATE_LINGER_MS + 1), 0)
})

test("the linger is configurable and a zero linger releases at once", () => {
  assert.strictEqual(Instances.rateAfterIdle(24.5, 10, 5), 0)
  assert.strictEqual(Instances.rateAfterIdle(24.5, 10, 50), 24.5)
})

test("an absent rate stays absent", () => {
  assert.strictEqual(Instances.rateAfterIdle(0, 0), 0)
  assert.strictEqual(Instances.rateAfterIdle(NaN, 0), 0)
  assert.strictEqual(Instances.rateAfterIdle(-3, 0), 0)
})

test("an unknown idle time holds the rate rather than inventing an idle", () => {
  assert.strictEqual(Instances.rateAfterIdle(24.5, NaN), 24.5)
})

// ---- stateLabel ----

test("what is happening to an instance beats what it is doing", () => {
  assert.strictEqual(
    Instances.stateLabel({ running: true, stopping: true, tokensPerSec: 20 }), "stopping…")
  assert.strictEqual(
    Instances.stateLabel({ running: true, switching: true, tokensPerSec: 20 }), "restarting…")
  assert.strictEqual(
    Instances.stateLabel({ running: false, starting: true }), "starting…")
})

test("a stopped instance says whether it fell over", () => {
  assert.strictEqual(Instances.stateLabel({ running: false }), "stopped")
  assert.strictEqual(Instances.stateLabel({ running: true, ppActive: true, ppPercent: -1 }), "reading prompt…")
  assert.strictEqual(Instances.stateLabel({ running: true, ppActive: true, ppPercent: -1, ppTokensPerSec: 120.4 }),
    "reading · 120 t/s")
  assert.strictEqual(Instances.stateLabel({ running: false, failed: true }), "crashed")
})

test("ingestion reports how far along and how fast at once", () => {
  assert.strictEqual(
    Instances.stateLabel({ running: true, ppActive: true, ppPercent: 52.4, ppTokensPerSec: 63.2 }),
    "52% · 63 t/s")
  // No rate yet: the percentage is still the answer.
  assert.strictEqual(
    Instances.stateLabel({ running: true, ppActive: true, ppPercent: 52.4 }), "52%")
})

test("a running instance reports its rate, or that it is idle", () => {
  assert.strictEqual(Instances.stateLabel({ running: true, tokensPerSec: 24.47 }), "24.5 t/s")
  assert.strictEqual(Instances.stateLabel({ running: true, tokensPerSec: 0 }), "idle")
  assert.strictEqual(Instances.stateLabel({}), "stopped")
})

// ---- ownerLabel ----

test("a server this widget cannot stop says so", () => {
  assert.strictEqual(Instances.ownerLabel({ running: true, adopted: true, ownsUnit: false }), "external")
  assert.strictEqual(Instances.ownerLabel({ running: true, adopted: true, ownsUnit: true }), "adopted")
  assert.strictEqual(Instances.ownerLabel({ running: true }), "this widget")
  assert.strictEqual(Instances.ownerLabel({ running: false }), "")
})

// ---- aggregates ----

test("the bar adds up what every instance is generating", () => {
  const live = [
    { running: true, tokensPerSec: 20 },
    { running: true, tokensPerSec: 4.5 },
    { running: false, tokensPerSec: 99 },
    { running: true, tokensPerSec: 0 }
  ]
  assert.strictEqual(Instances.aggregateRate(live), 24.5)
  assert.strictEqual(Instances.aggregateRate([]), 0)
  assert.strictEqual(Instances.aggregateRate(undefined), 0)
})

test("ingestion is one prompt, so the furthest along is reported, not a sum", () => {
  const live = [
    { running: true, ppActive: true, ppPercent: 12 },
    { running: true, ppActive: true, ppPercent: 71 },
    { running: false, ppActive: true, ppPercent: 99 }
  ]
  assert.strictEqual(Instances.leadingPrompt(live).ppPercent, 71)
  assert.strictEqual(Instances.leadingPrompt([{ running: true }]), null)
})

test("the running tally counts only what is up", () => {
  assert.strictEqual(Instances.runningCount([
    { running: true }, { running: false }, { running: true }
  ]), 2)
  assert.strictEqual(Instances.runningCount([]), 0)
})

// ---- staleUnits ----

test("the indices a lowered count dropped are named for a sweep", () => {
  const units = Instances.staleUnits({
    pluginId: PLUGIN, backendId: "llamacpp", count: 2, unitName: Backends.unitName, max: 4
  })
  // whatever engine the index ran on: its unit carries that engine's name
  assert.deepStrictEqual(units, [
    "io-github-syjohnm-local-ai-server-llamacpp-2",
    "io-github-syjohnm-local-ai-server-rustingstrata-2",
    "io-github-syjohnm-local-ai-server-polystrata-2",
    "io-github-syjohnm-local-ai-server-strata-2",
    "io-github-syjohnm-local-ai-server-llamacpp-3",
    "io-github-syjohnm-local-ai-server-rustingstrata-3",
    "io-github-syjohnm-local-ai-server-polystrata-3",
    "io-github-syjohnm-local-ai-server-strata-3"
  ])
})

test("the primary is never swept, whatever the count says", () => {
  // Index 0 is adopted, not torn down: it is the server the page manages.
  for (const count of [1, 0, -5, "", null]) {
    const units = Instances.staleUnits({
      pluginId: PLUGIN, backendId: "llamacpp", count, unitName: Backends.unitName, max: 3
    })
    assert.ok(!units.some(u => u === "io-github-syjohnm-local-ai-server-llamacpp"),
      `count ${String(count)} must not sweep the primary`)
  }
})

test("a count at the cap leaves nothing to sweep", () => {
  assert.deepStrictEqual(Instances.staleUnits({
    pluginId: PLUGIN, backendId: "llamacpp",
    count: Instances.MAX_INSTANCES, unitName: Backends.unitName
  }), [])
})

test("without a namer there is nothing to sweep rather than an exception", () => {
  assert.deepStrictEqual(Instances.staleUnits({ count: 1 }), [])
  assert.deepStrictEqual(Instances.staleUnits(), [])
})

// ---- extra instances beside a Strata engine ----

test("beside RustingStrata the extra instances are llama.cpp servers", () => {
  assert.strictEqual(Instances.supportsMultiple("rustingstrata", false), true)
  // Upstream Strata serves one run config per process too, so it belongs
  // beside them; without it the panel hides the add/remove instance buttons.
  assert.strictEqual(Instances.supportsMultiple("strata", false), true)
  // It is also an engine an extra instance can be given.
  assert.ok(Instances.EXTRA_ENGINES.indexOf("strata") !== -1)
  assert.strictEqual(Instances.backendOf("llamacpp", 1, { "1": "strata" }), "strata")
  assert.strictEqual(Instances.supportsMultiple("ollama", false), false)
  const seen = []
  const out = Instances.plan({
    pluginId: "p", backendId: "rustingstrata", portBase: 8080, count: 2, reserved: [8081],
    unitName: (id, backend, i) => { seen.push(backend); return id + "-" + backend + "-" + i },
    procMarker: (id, backend, i) => id + "-" + backend + "-" + i + "-proc"
  })
  assert.strictEqual(out.length, 2)
  assert.strictEqual(out[0].unitName, "p-rustingstrata-0")
  assert.strictEqual(out[1].unitName, "p-llamacpp-1")
  assert.strictEqual(out[1].port, 8082)        // 8081 is the decision model's
})

// ---- What a running server is, measured ----

test("a server's sheet is filled from what its process measures", () => {
  const stats = Instances.parseStats(
    "8080\t1515655\trustingstrata\t1211140\t6172\t65536\t15000000000\n" +
    "8082\t1549369\tllama-server (deleted)\t1306996\t192\t4096\t1100000000\n" +
    "garbage\n")
  assert.deepStrictEqual(Object.keys(stats), ["8080", "8082"])
  assert.strictEqual(stats["8082"].exe, "llama-server")
  assert.strictEqual(Instances.engineName(stats["8080"].exe, "llama.cpp"), "RustingStrata")
  assert.strictEqual(Instances.engineName("llama-server", ""), "llama.cpp")
  assert.strictEqual(Instances.engineName("python3.13", "PolyStrata"), "PolyStrata")
  assert.strictEqual(Instances.engineName("/home/u/.local/bin/strata", "Strata"), "Strata")

  const inst = { port: 8080, running: true, adopted: true, ownsUnit: true, tokensPerSec: 0 }
  assert.deepStrictEqual(Instances.facts(inst, stats["8080"], 12.34, "127.0.0.1"), [
    { label: "Address", detail: "127.0.0.1:8080 · adopted" },
    { label: "Runs on", detail: "GPU + CPU" },
    { label: "Memory", detail: "6.0 GB VRAM · 1.2 GB RAM" },
    { label: "Context", detail: "65,536 tokens" },
    { label: "Generation", detail: "last 12.3 t/s" }
  ])
  // Generation and prompt evaluation: a line each, for each server on its own.
  const busy = { port: 8082, running: true, tokensPerSec: 21, ppActive: true, ppTokensPerSec: 58.44, ppPercent: 42 }
  assert.deepStrictEqual(Instances.facts(busy, null, 0, "h", 0).slice(1), [
    { label: "Generation", detail: "21.0 t/s" },
    { label: "Prompt", detail: "58.4 t/s · 42%" }
  ])
  assert.deepStrictEqual(Instances.facts({ port: 1, running: true }, null, 0, "h", 700).slice(1),
    [{ label: "Prompt", detail: "last 700.0 t/s" }])
  assert.strictEqual(Instances.rateLine(busy), "tg 21.0 · pp 58.4 t/s · 42%")
  assert.strictEqual(Instances.rateLine({ ppActive: true, ppPercent: -1 }), "pp…")
  assert.strictEqual(Instances.rateLine({ running: true }), "")
  // Paged out by the kernel: said on its own line, an eighth column.
  const swapped = Instances.parseStats("8082\t7\tllama-server\t11168\t0\t8192\t1100000000\t986000\n")["8082"]
  assert.deepStrictEqual(
    Instances.facts({ port: 8082, running: true }, swapped, 0, "h").filter(r => r.label === "Swapped out"),
    [{ label: "Swapped out", detail: "963 MB" }])
  // Stopped: only what the settings know.
  assert.deepStrictEqual(Instances.facts({ port: 8082, build: "b12602" }, stats["8082"], 5),
    [{ label: "Address", detail: "8082" }, { label: "Build", detail: "b12602" }])
})

test("placement reads the VRAM a process holds against its model file", () => {
  assert.strictEqual(Instances.placement(192, 1.1e9), "CPU")
  assert.strictEqual(Instances.placement(6172, 15e9), "GPU + CPU")
  assert.strictEqual(Instances.placement(5000, 4.5e9), "GPU")
  assert.strictEqual(Instances.placement(5000, 0), "GPU")
  assert.strictEqual(Instances.placement(-1, 4.5e9), "")
})

test("the part of a model on the GPU: the layer setting, else what the process holds", () => {
  assert.strictEqual(Instances.gpuShare("0", 16, 176, 1.1e9), 0)        // told to stay on the CPU
  assert.strictEqual(Instances.gpuShare("8", 32, 0, 0), 0.25)
  assert.strictEqual(Instances.gpuShare("999", 32, 0, 0), 1)
  // auto: 6172 MiB held of a 15 GB file
  assert.ok(Math.abs(Instances.gpuShare("-1", 40, 6172, 15e9) - 0.431) < 0.01)
  assert.strictEqual(Instances.gpuShare("-1", 0, 194, 1.5e9), 0)        // a CUDA context, not a model
  assert.strictEqual(Instances.gpuShare("-1", 0, -1, 1.5e9), -1)        // no nvidia-smi
})

test("a server's processor use is the ticks spent between two samples", () => {
  const a = Instances.parseStats("8082\t7\tllama-server\t1\t0\t8192\t1\t0\t1000\n")["8082"]
  const b = Instances.parseStats("8082\t7\tllama-server\t1\t0\t8192\t1\t0\t5000\n")["8082"]
  assert.strictEqual(a.cpuTicks, 1000)
  assert.strictEqual(Instances.cpuShare(a, b, 5000, 16), 0.5)          // 40 s of CPU in 5 s on 16 cores
  assert.strictEqual(Instances.cpuShare(null, b, 5000, 16), -1)
  assert.strictEqual(Instances.cpuShare({ pid: 9, cpuTicks: 0 }, b, 5000, 16), -1)   // another process
})

// ---- Taking one instance out, whichever it is ----

test("an instance taken out of the middle leaves the ones above their number and port", () => {
  const all = Instances.plan({ pluginId: "p", backendId: "llamacpp", portBase: 8080, count: 4, reserved: [8081],
    unitName: (id, b, i) => "u-" + b + "-" + i, procMarker: () => "m" })
  const cut = Instances.plan({ pluginId: "p", backendId: "llamacpp", portBase: 8080, count: 4, gaps: [1], reserved: [8081],
    unitName: (id, b, i) => "u-" + b + "-" + i, procMarker: () => "m" })
  assert.deepStrictEqual(cut.map(p => p.index), [0, 2, 3])
  for (const p of cut) assert.deepStrictEqual(p, all[p.index])   // same port, same unit as before
})

test("removing: the top index lowers the count, any other one leaves a gap", () => {
  assert.deepStrictEqual(Instances.withoutIndex(4, [], 3), { count: 3, gaps: [] })
  assert.deepStrictEqual(Instances.withoutIndex(4, [], 1), { count: 4, gaps: [1] })
  // the top one goes, and the gap under it goes with it
  assert.deepStrictEqual(Instances.withoutIndex(4, [2], 3), { count: 2, gaps: [] })
  assert.deepStrictEqual(Instances.withoutIndex(3, [1], 2), { count: 1, gaps: [] })
  // the first server, an index that is not there, one already out: nothing changes
  assert.deepStrictEqual(Instances.withoutIndex(3, [], 0), { count: 3, gaps: [] })
  assert.deepStrictEqual(Instances.withoutIndex(3, [], 7), { count: 3, gaps: [] })
  assert.deepStrictEqual(Instances.withoutIndex(3, [1], 1), { count: 3, gaps: [1] })
})

test("adding uses the lowest free number before making a new one", () => {
  assert.deepStrictEqual(Instances.withAdded(4, [2, 1]), { count: 4, gaps: [2], index: 1 })
  assert.deepStrictEqual(Instances.withAdded(2, []), { count: 3, gaps: [], index: 2 })
  assert.strictEqual(Instances.withAdded(Instances.MAX_INSTANCES, []).index, -1)
  // gaps that mean nothing under the count are dropped
  assert.deepStrictEqual(Instances.cleanGaps([0, 5, 2, 2, "x", 1.5], 4), [2])
})

test("the unit of an index taken out is swept like one above the count", () => {
  const units = Instances.staleUnits({ pluginId: "p", backendId: "llamacpp", count: 3, gaps: [1], max: 5,
    unitName: (id, b, i) => "u-" + i })
  assert.deepStrictEqual([...new Set(units)], ["u-1", "u-3", "u-4"])
})

test("an extra instance runs on the engine chosen for it, llama.cpp when none is", () => {
  const engines = { "1": "rustingstrata", "2": "ollama", "3": "polystrata" }
  assert.strictEqual(Instances.backendOf("llamacpp", 0, engines), "llamacpp")      // the first server is not theirs to set
  assert.strictEqual(Instances.backendOf("llamacpp", 1, engines), "rustingstrata")
  assert.strictEqual(Instances.backendOf("llamacpp", 2, engines), "llamacpp")      // ollama is one daemon
  assert.strictEqual(Instances.backendOf("rustingstrata", 3, engines), "polystrata")
  assert.strictEqual(Instances.backendOf("rustingstrata", 4, engines), "llamacpp")
  assert.strictEqual(Instances.backendOf("rustingstrata", 1), "llamacpp")
  // and its unit says so
  const out = Instances.plan({ pluginId: PLUGIN, backendId: "llamacpp", portBase: 8080, count: 2, engines,
    unitName: Backends.unitName, procMarker: Backends.procMarker })
  assert.strictEqual(out[1].unitName, "io-github-syjohnm-local-ai-server-rustingstrata-1")
})
