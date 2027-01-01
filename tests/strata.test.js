// RustingStrata and PolyStrata: the launch lines and the run config.
//
// Both engines are launched from data this module builds and nothing else, so
// a wrong flag name here is a server that refuses to start with no sign of why
// on the page. That is what these cover: the shape of the argv, the values
// each engine actually accepts, and the file PolyStrata reads instead of argv.
import { test } from "node:test"
import assert from "node:assert"
import Backends from "../Backends.js"
import Model from "../Model.js"

const RS = "/home/u/Assistant/engines/RustingStrata/target/release/rustingstrata"
const SCRIPT = "/home/u/Assistant/engines/PolyStrata/terminal/strata.py"
const MODEL = "/models/Qwen3.6-35B-A3B-Q4_K_M.gguf"

function argOf(args, flag) {
  const i = args.indexOf(flag)
  return i === -1 ? null : args[i + 1]
}

test("both engines are offered as backends of their own", () => {
  assert.equal(Backends.get("rustingstrata").label, "RustingStrata")
  assert.equal(Backends.get("polystrata").label, "PolyStrata")
  // A health check reading llama.cpp's own field, which is what the adoption
  // probe needs to tell either from anything else listening on the port.
  assert.equal(Backends.get("rustingstrata").healthKey, "status")
  assert.ok(Backends.isOwnServerReply("rustingstrata",
    '{"slots":1,"status":"ok","waiting":0}\n200'))
  assert.ok(!Backends.isOwnServerReply("rustingstrata", "<html>hello</html>\n200"))
  // Neither places layers by hand, so neither offers the control.
  assert.ok(!Backends.supports("rustingstrata", "ngl"))
  assert.ok(!Backends.supports("polystrata", "cpuMoe"))
  // Nor the prompt cache: the plugin's save/restore enumerates slots through
  // GET /slots, which RustingStrata does not have.
  assert.ok(!Backends.supports("rustingstrata", "slotKv"))
})

test("RustingStrata: one --addr, and --gpu only when there is a GPU", () => {
  const args = Backends.rustingStrataLaunchArgs(RS, MODEL, "127.0.0.1", 8080, { gpu: true })
  assert.deepEqual(args.slice(0, 2), [RS, "serve"])
  assert.equal(argOf(args, "--model"), MODEL)
  assert.equal(argOf(args, "--addr"), "127.0.0.1:8080")
  // Not --host/--port: passing llama.cpp's pair would be rejected outright.
  assert.ok(!args.includes("--host"))
  assert.ok(!args.includes("--port"))
  assert.ok(args.includes("--gpu"))

  const cpu = Backends.rustingStrataLaunchArgs(RS, MODEL, "127.0.0.1", 8080, { gpu: false })
  assert.ok(!cpu.includes("--gpu"))
})

test("RustingStrata: the tuning the page holds reaches its own flags", () => {
  const args = Backends.rustingStrataLaunchArgs(RS, MODEL, "127.0.0.1", 8080, {
    gpu: true,
    contextSize: "32768",
    threads: "12",
    cacheTypeK: "q8",
    cacheTypeV: "q4",
    cacheRam: "0",
    expertRam: "9000",
    temperature: "0.7",
    parallel: "2",
    alias: "qwen36-35b",
    extraPieces: ["--think", "false"]
  })
  assert.equal(argOf(args, "--ctx"), "32768")
  assert.equal(argOf(args, "--threads"), "12")
  assert.equal(argOf(args, "--k"), "q8")
  assert.equal(argOf(args, "--v"), "q4")
  // 0 means "keep no prompt cache", a real choice on a 16 GB machine, so it
  // has to survive the "blank means default" filter.
  assert.equal(argOf(args, "--cache-ram"), "0")
  assert.equal(argOf(args, "--max-ram"), "9000")
  assert.equal(argOf(args, "--temp"), "0.7")
  assert.equal(argOf(args, "--parallel"), "2")
  assert.equal(argOf(args, "--alias"), "qwen36-35b")
  // Pasted arguments keep the last word, so they go on the end.
  assert.deepEqual(args.slice(-2), ["--think", "false"])
})

test("RustingStrata: blank and zero tuning leaves the engine's defaults", () => {
  const args = Backends.rustingStrataLaunchArgs(RS, MODEL, "127.0.0.1", 8080, {
    gpu: true, contextSize: "0", threads: "0", expertRam: "",
    temperature: "", parallel: "", alias: ""
  })
  for (const flag of ["--ctx", "--threads", "--max-ram", "--temp", "--parallel", "--alias"])
    assert.ok(!args.includes(flag), flag + " should be left out")
})

test("RustingStrata: a KV type it does not know is dropped, not passed", () => {
  // The shared control also offers llama.cpp's set and a fork's turbo tiers.
  // Passing q4_1 would make the engine exit instead of starting.
  const args = Backends.rustingStrataLaunchArgs(RS, MODEL, "127.0.0.1", 8080, {
    cacheTypeK: "q4_1", cacheTypeV: "iq4_nl"
  })
  assert.ok(!args.includes("--k"))
  assert.ok(!args.includes("--v"))
  assert.deepEqual(Backends.cacheTypesFor("rustingstrata"),
    ["f16", "q8", "q4", "q2", "turbo4", "turbo3", "turbo2"])
  assert.deepEqual(Backends.cacheTypesFor("polystrata"), ["fp16", "q8_0", "q4_0"])
  // llama.cpp keeps the list it reads off its own build.
  assert.equal(Backends.cacheTypesFor("llamacpp"), null)
})

test("RustingStrata: the projector row decides, and 'off' is a value", () => {
  const off = Backends.rustingStrataLaunchArgs(RS, MODEL, "h", 1, {
    mmprojMode: "off", mmproj: "/models/mmproj.gguf"
  })
  assert.equal(argOf(off, "--mmproj"), "none")

  const auto = Backends.rustingStrataLaunchArgs(RS, MODEL, "h", 1, {
    mmprojMode: "auto", mmproj: "/models/mmproj.gguf"
  })
  assert.equal(argOf(auto, "--mmproj"), "/models/mmproj.gguf")

  const none = Backends.rustingStrataLaunchArgs(RS, MODEL, "h", 1, { mmprojMode: "auto", mmproj: "" })
  assert.ok(!none.includes("--mmproj"))
})

test("RustingStrata: a projector beside the model is passed, scan to argv", () => {
  // The chain this covers is the one that went wrong in the field: the file
  // sits next to the model, the scan finds it, mode is "auto" -- and the
  // launch line still said "--mmproj none". Testing the two ends together is
  // what catches a break anywhere along it.
  const dir = "/models/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive"
  const weights = dir + "/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf"
  const projector = dir + "/mmproj-Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-f16.gguf"

  // What the model scan makes of that pair: one model, one projector for the
  // directory, which is where the "auto" mode reads it from.
  const scanned = Model.classifyModelFiles([weights, projector])
  assert.deepEqual(scanned.models, [weights])
  assert.equal(scanned.visionDirs[dir], projector)

  const args = Backends.rustingStrataLaunchArgs(RS, weights, "127.0.0.1", 8080, {
    gpu: true, contextSize: "32768",
    mmprojMode: "auto",
    mmproj: scanned.visionDirs[Model.dirName(weights)]
  })
  assert.equal(argOf(args, "--mmproj"), projector)
  assert.ok(!args.includes("none"))
})

test("RustingStrata: a profile with no projector mode still loads one", () => {
  // A profile written before the Vision row existed carries no mmprojMode at
  // all. The plugin default is "auto", so the absence has to read as auto --
  // not as "off", which would silently turn vision off for that model.
  const args = Backends.rustingStrataLaunchArgs(RS, MODEL, "h", 1, {
    mmproj: "/models/mmproj.gguf"
  })
  assert.equal(argOf(args, "--mmproj"), "/models/mmproj.gguf")
})

test("RustingStrata: an added parameter takes its flag over", () => {
  const args = Backends.rustingStrataLaunchArgs(RS, MODEL, "h", 1, {
    contextSize: "32768",
    threads: "8",
    propOverridden: prop => prop === "contextSize"
  })
  // Both would otherwise be on the line, and the engine would see --ctx twice.
  assert.ok(!args.includes("--ctx"))
  assert.equal(argOf(args, "--threads"), "8")
})

test("PolyStrata: the checkout is located from the front's path", () => {
  const paths = Backends.polyStrataPaths(SCRIPT)
  assert.equal(paths.python, "/home/u/Assistant/engines/PolyStrata/terminal/.venv/bin/python")
  assert.equal(paths.engine, "/home/u/Assistant/engines/PolyStrata/engine/build-poly/strata-poly")
  assert.equal(paths.tokenizerTool, "/home/u/Assistant/engines/PolyStrata/terminal/tools/strata_tokenizer.py")
  assert.equal(paths.packs, "/home/u/Assistant/engines/PolyStrata/terminal/packs")
})

test("PolyStrata: the run config carries the engine, the model and the tuning", () => {
  const cfg = Backends.polyStrataRunConfig({
    script: SCRIPT, model: MODEL, alias: "qwen36-hauhau", port: 8090,
    contextSize: "32768", threads: "12", cacheTypeK: "q8_0", expertRam: "9000",
    extraPieces: ["--lock-experts"]
  })
  assert.equal(cfg.exe, "/home/u/Assistant/engines/PolyStrata/engine/build-poly/strata-poly")
  // Absolute, every one of them: the relative paths the project's own configs
  // use resolve against the working directory, and the server does not run
  // from the checkout.
  assert.equal(cfg.cwd, "/home/u/Assistant/engines/PolyStrata/terminal")
  assert.equal(cfg.tokenizer,
    "/home/u/Assistant/engines/PolyStrata/terminal/packs/qwen36-hauhau/tokenizer")
  assert.equal(cfg.model_name, "qwen36-hauhau")
  assert.equal(cfg.port, 8090)
  assert.deepEqual(cfg.args, [
    "--model", MODEL,
    "--max-context", "32768",
    "--threads", "12",
    "--kv", "q8_0",
    "--ram-experts-mib", "9000",
    "--lock-experts"
  ])
})

test("PolyStrata: a KV type from another engine is dropped", () => {
  // "f16" is the shared control's default and the plugin's; strata-poly spells
  // it fp16 and refuses f16.
  const cfg = Backends.polyStrataRunConfig({ script: SCRIPT, model: MODEL, cacheTypeK: "f16" })
  assert.ok(!cfg.args.includes("--kv"))
  assert.equal(cfg.model_name, "model")
})

test("PolyStrata: the front is launched on the panel's endpoint", () => {
  const args = Backends.polyStrataLaunchArgs(SCRIPT, "127.0.0.1", 8090, "/state/polystrata.json")
  assert.deepEqual(args, [
    "/home/u/Assistant/engines/PolyStrata/terminal/.venv/bin/python",
    SCRIPT, "serve",
    "--profile", "/state/polystrata.json",
    "--host", "127.0.0.1",
    "--port", "8090"
  ])
})

test("PolyStrata: the tokenizer pack is named by the alias", () => {
  // Which is what lets a pack the project's own setup already built be reused
  // rather than regenerated from the GGUF.
  assert.deepEqual(Backends.polyStrataTokenizerArgs(SCRIPT, MODEL, "qwen36-hauhau"), [
    "/home/u/Assistant/engines/PolyStrata/terminal/.venv/bin/python",
    "/home/u/Assistant/engines/PolyStrata/terminal/tools/strata_tokenizer.py",
    "--gguf", MODEL,
    "--out", "/home/u/Assistant/engines/PolyStrata/terminal/packs/qwen36-hauhau"
  ])
})

test("upstream Strata is a backend of its own, told apart by its health service field", () => {
  const spec = Backends.get("strata")
  assert.equal(spec.label, "Strata")
  // llama.cpp's health also says "status":"ok"; `service` is what tells the
  // two apart before the panel claims a port.
  assert.equal(spec.healthKey, "service")
  assert.equal(spec.metricsMode, "strata")
  assert.ok(Backends.isOwnServerReply("strata",
    '{"status":"ok","service":"strata","model":"qwen4","loaded":true}\n200'))
  assert.ok(!Backends.isOwnServerReply("strata", '{"status":"ok"}\n200'))
  // The same server must not be adopted as RustingStrata or llama.cpp, which
  // would then be unable to stop it.
  assert.ok(!Backends.isOwnServerReply("llamacpp",
    '{"status":"ok","service":"strata"}\n200'))
  assert.ok(!Backends.isOwnServerReply("rustingstrata",
    '{"status":"ok","service":"strata"}\n200'))
  assert.deepEqual(Backends.strataBinaryCandidates("/home/u"), [
    "/home/u/.local/bin/strata", "/usr/local/bin/strata", "/usr/bin/strata"
  ])
})

test("Strata: the CLI serves one run config on the panel's endpoint", () => {
  assert.deepEqual(
    Backends.strataLaunchArgs("/home/u/.local/bin/strata", "/state/strata.json", "127.0.0.1", 8080),
    ["/home/u/.local/bin/strata", "serve",
     "--profile", "/state/strata.json",
     "--host", "127.0.0.1",
     "--port", "8080"])
})

test("Strata: installed run configs are the picker's models", () => {
  const options = Backends.strataModelOptions(JSON.stringify({ models: [
    { id: "qwen4", name: "qwen4", source_config: "/install/strata-qwen4.json", context_tokens: 131072 },
    { id: "broken", name: "broken", source_config: "/install/strata-broken.json", component_status: "missing" },
    { name: "no-config" }
  ] }))
  assert.deepEqual(options, [
    { value: "/install/strata-qwen4.json", label: "qwen4", description: "131072 ctx" },
    { value: "/install/strata-broken.json", label: "broken", description: "missing" }
  ])
  // Not JSON, or a reply without models: an empty list, never a throw.
  assert.deepEqual(Backends.strataModelOptions("<html>"), [])
  assert.deepEqual(Backends.strataModelOptions('{"models":[]}'), [])
})

test("Strata: /metrics says what it is doing and how fast", () => {
  const reading = Backends.strataMetrics(JSON.stringify({
    engine: { model: "qwen4", context: 131072 },
    live: { state: "reading", prompt_read: 1024, prompt_total: 4096, prefill_tok_s_mean: 42.8 }
  }))
  assert.equal(reading.state, "reading")
  assert.equal(reading.prefill_tok_s, 42.8)
  assert.equal(reading.prompt_read, 1024)
  assert.equal(reading.model, "qwen4")

  const generating = Backends.strataMetrics(JSON.stringify({
    live: { state: "generating", tok_s: 12.5, queued: 2 }
  }))
  assert.equal(generating.tok_s, 12.5)
  assert.equal(generating.queued, 2)

  // Basalt serves the same document, but spells the prefill progress as a
  // `load` block and names the context under max_context.
  const basaltReading = Backends.strataMetrics(JSON.stringify({
    engine: { model: "qwen4-stq-8gb", max_context: 131072 },
    live: { state: "reading", load: { total: 48405, cache: 48206, processed: 48405 },
            prefill_tok_s_mean: 61.2, queued: 0 }
  }))
  assert.equal(basaltReading.state, "reading")
  assert.equal(basaltReading.prompt_total, 48405)
  assert.equal(basaltReading.prompt_read, 48405)
  assert.equal(basaltReading.prefill_tok_s, 61.2)
  assert.equal(basaltReading.context, 131072)

  // Strata's own spelling still wins when both are present.
  const both = Backends.strataMetrics(JSON.stringify({
    live: { state: "reading", prompt_read: 10, prompt_total: 20,
            load: { total: 999, processed: 999 } }
  }))
  assert.equal(both.prompt_read, 10)
  assert.equal(both.prompt_total, 20)

  assert.equal(Backends.strataMetrics('{"engine":{}}'), null)
  assert.equal(Backends.strataMetrics("not json"), null)
})

test("Strata: an adopted server is stopped through its CLI, then its listener", () => {
  const cmd = Backends.strataStopCommand("/home/u/.local/bin/strata", 8080)
  assert.ok(cmd.indexOf("'/home/u/.local/bin/strata' launch --stop") === 0)
  assert.ok(cmd.includes("fuser -k -TERM 8080/tcp"))
  // A bad port falls back to the backend's own rather than "NaN/tcp".
  assert.ok(Backends.strataStopCommand("strata", "x").includes("8080/tcp"))
})

test("a memory cap reaches the transient unit", () => {
  assert.deepEqual(Backends.memoryProperties(12), ["MemoryHigh=10.8G", "MemoryMax=12G"])
  // Blank, zero and nonsense leave the unit uncapped, which is what it was
  // before the setting existed.
  for (const value of ["", 0, -1, "abc", undefined])
    assert.deepEqual(Backends.memoryProperties(value), [])

  const command = Backends.detachedCommand(true, "unit", "run me", Backends.memoryProperties(12))
  assert.ok(command.includes("--property=MemoryMax=12G"))
  assert.ok(command.includes("--property=MemoryHigh=10.8G"))
  // The properties go before the command, or systemd-run reads them as its
  // arguments.
  assert.ok(command.indexOf("--property=MemoryMax=12G") < command.indexOf("bash"))
  assert.deepEqual(command.slice(-3), ["bash", "-lc", "umask 077; run me"])

  // Callers that pass nothing get exactly what they got before.
  assert.deepEqual(Backends.detachedCommand(true, "unit", "run me"),
                   Backends.detachedCommand(true, "unit", "run me", []))
  // No unit, no properties: the setsid fallback cannot carry them.
  assert.deepEqual(Backends.detachedCommand(false, "unit", "run me", ["MemoryMax=1G"]),
                   ["setsid", "bash", "-lc", "umask 077; run me"])
})

// The Strata engines go through the gate llama.cpp builds go through. Trusting
// the front answers where the checkout came from; it cannot answer for a file
// of that checkout another account can rewrite.
test("a Strata engine is held until trusted, and blocked by a rewritable companion", () => {
  const engine = "/home/u/Assistant/engines/PolyStrata/engine/build-poly/strata-poly"
  const held = [{ path: SCRIPT, real: SCRIPT, why: ["found by scanning"], blocked: false, needsApproval: true },
                { path: engine, real: engine, why: ["found by scanning"], blocked: false, needsApproval: true }]
  const row = Backends.engineGate(held, "PolyStrata", SCRIPT, [engine])
  assert.equal(row.needsApproval, true)
  assert.equal(row.missing, true)
  assert.equal(row.fork, "PolyStrata")

  // Trusted front: the companion's own "found by scanning" no longer matters.
  const trusted = [{ ...held[0], why: [], needsApproval: false }, held[1]]
  assert.equal(Backends.engineGate(trusted, "PolyStrata", SCRIPT, [engine]).missing, false)

  const rewritable = [trusted[0], { ...held[1], why: ["writable by others"], blocked: true, needsApproval: false }]
  const blocked = Backends.engineGate(rewritable, "PolyStrata", SCRIPT, [engine])
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.needsApproval, false)
  assert.deepEqual(blocked.why, ["strata-poly writable by others"])

  // Before the probe has answered for the front there is no verdict to show.
  assert.equal(Backends.engineGate([], "RustingStrata", RS, []), null)
})

test("a probe whose reply is kept in memory is capped in bytes, not only in seconds", () => {
  const cmd = Backends.adoptProbeCommand("llamacpp", "127.0.0.1", 8080);
  const at = cmd.indexOf("--max-filesize");
  assert.ok(at > 0 && Number(cmd[at + 1]) > 0, cmd.join(" "));
  assert.equal(cmd[cmd.length - 1], Backends.healthUrl("llamacpp", "127.0.0.1", 8080));
});

test("a launch stops when its config cannot be written, and never reads the old one", async () => {
  const { spawnSync } = await import("node:child_process")
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path")
  const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'"
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lai-cfg-"))
  const file = path.join(dir, "run.json")
  const run = () => spawnSync("sh", ["-c", Backends.writeOrStop(q, "new 100% 'x'", file) + "echo launched"])
  let r = run()
  assert.strictEqual(r.stdout.toString(), "launched\n")
  assert.strictEqual(fs.readFileSync(file, "utf8"), "new 100% 'x'")
  // the old file is readable, the write cannot happen: no launch
  fs.writeFileSync(file, "old")
  fs.chmodSync(dir, 0o500)
  r = run()
  fs.chmodSync(dir, 0o700)
  assert.strictEqual(r.status, 1)
  assert.strictEqual(r.stdout.toString(), "")
  assert.strictEqual(fs.readFileSync(file, "utf8"), "old")
  fs.rmSync(dir, { recursive: true })
})

test("a build is asked for its flags only once it may be launched", () => {
  const builds = [{ path: "/a/llama-server", real: "/r/llama-server" },
                  { path: "/b/llama-server", missing: true, needsApproval: true }]
  assert.strictEqual(Backends.catalogueAllowed("llamacpp", builds, "/a/llama-server"), true)
  assert.strictEqual(Backends.catalogueAllowed("llamacpp", builds, "/r/llama-server"), true)
  assert.strictEqual(Backends.catalogueAllowed("llamacpp", builds, "/b/llama-server"), false)   // held
  assert.strictEqual(Backends.catalogueAllowed("llamacpp", builds, "/usr/bin/llama-server"), false) // found, never probed
  assert.strictEqual(Backends.catalogueAllowed("systemone", [], "/a/llama-server"), false)
  assert.strictEqual(Backends.catalogueAllowed("llamacpp", builds, ""), false)
})
