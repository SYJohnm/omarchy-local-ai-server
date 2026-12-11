const test = require("node:test")
const assert = require("node:assert")
const Harness = require("../Harness.js")

const server = { baseUrl: "http://127.0.0.1:8080/v1", port: 8080, model: "qwen36-35b-iq3-rustingstrata", ctx: 65536, label: "RustingStrata", engine: "rustingstrata" }

test("pi: the provider at this address is carried over under the engine's name", () => {
  const before = JSON.stringify({ providers: {
    "local-llama": { name: "Local", baseUrl: "http://127.0.0.1:8080/v1/", apiKey: "k", compat: { thinkingFormat: "qwen" },
      models: [{ id: "Old-Name", name: "Old-Name", reasoning: true, contextWindow: 4096, maxTokens: 8192, cost: { input: 0.15 } }, { id: "router-leftover" }] },
    cloud: { baseUrl: "https://example.test/v1", apiKey: "secret", models: [{ id: "x" }] } } })
  const out = JSON.parse(Harness.write("pi", before, server).text)
  assert.deepStrictEqual(Object.keys(out.providers), ["rustingstrata", "cloud"])
  const p = out.providers.rustingstrata
  assert.strictEqual(p.apiKey, "k")                            // kept
  assert.deepStrictEqual(p.models.map(m => m.id), ["qwen36-35b-iq3-rustingstrata"])
  assert.strictEqual(p.models[0].contextWindow, 65536)
  assert.strictEqual(p.models[0].maxTokens, 8192)
  assert.strictEqual(p.models[0].reasoning, true)              // kept
  assert.strictEqual(p.compat.thinkingFormat, "qwen")          // kept
  assert.deepStrictEqual(out.providers.cloud, { baseUrl: "https://example.test/v1", apiKey: "secret", models: [{ id: "x" }] })
})

test("pi: a server nothing points at yet gets a provider of its own", () => {
  const sub = { baseUrl: "http://127.0.0.1:8082/v1", port: 8082, model: "lfm3-sub", ctx: 8192, label: "llama.cpp", engine: "llamacpp" }
  const out = JSON.parse(Harness.write("pi", "", sub).text)
  assert.strictEqual(out.providers.llamacpp.baseUrl, "http://127.0.0.1:8082/v1")
  assert.strictEqual(out.providers.llamacpp.models[0].id, "lfm3-sub")
  assert.strictEqual(out.providers.llamacpp.models[0].maxTokens, 8192)
  // an engine nobody named still gets a provider
  assert.ok(JSON.parse(Harness.write("pi", "", Object.assign({}, sub, { engine: "" })).text).providers["local-8082"])
  assert.ok(Harness.write("pi", "{ not json", sub).error)
})

test("Hermes: the server is added as a provider, and the model it starts on is left alone", () => {
  // started on a cloud model: the local server becomes one more provider to switch to
  const cloud = "model:\n  default: gpt-x\n  provider: openai\nproviders:\n  local-llama:\n    base_url: http://keep/v1\nagent:\n  reasoning_effort: minimal\n"
  assert.strictEqual(Harness.write("hermes", cloud, server).text,
    "model:\n  default: gpt-x\n  provider: openai\nproviders:\n  rustingstrata:\n    name: RustingStrata\n    base_url: http://127.0.0.1:8080/v1\n  local-llama:\n    base_url: http://keep/v1\nagent:\n  reasoning_effort: minimal\n")

  // already started on this server: what it says about it is kept true
  const before = "model:\n  default: Old\n  provider: custom\n  base_url: http://127.0.0.1:8080/v1\nagent:\n  x: 1\n"
  const once = Harness.write("hermes", before, server).text
  assert.strictEqual(once,
    "model:\n  context_length: 65536\n  default: qwen36-35b-iq3-rustingstrata\n  provider: rustingstrata\n  base_url: http://127.0.0.1:8080/v1\nagent:\n  x: 1\nproviders:\n  rustingstrata:\n    name: RustingStrata\n    base_url: http://127.0.0.1:8080/v1\n")
  // written again: the same file, not a second entry
  assert.strictEqual(Harness.write("hermes", once, server).text, once)

  // the engine's name held by a provider somewhere else is not taken over
  const held = Harness.write("hermes", "providers:\n  rustingstrata:\n    base_url: http://elsewhere/v1\n", server).text
  assert.ok(held.includes("  rustingstrata-8080:\n") && held.includes("    base_url: http://elsewhere/v1"), held)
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

const small = { baseUrl: "http://127.0.0.1:8082/v1", port: 8082, model: "lfm3-sub", ctx: 16384, label: "llama.cpp", engine: "llamacpp" }

test("omp: the provider is created, then replaced in place beside the others", () => {
  const first = Harness.write("omp", "", small)
  assert.match(first.text, /^providers:\n  llamacpp:\n    baseUrl: http:\/\/127\.0\.0\.1:8082\/v1\n/)
  assert.match(first.text, /contextWindow: 16384/)

  // the entry written before the providers were called after engines
  const before = "providers:\n  other:\n    baseUrl: x\n  local-8082:\n    baseUrl: http://127.0.0.1:8082/v1\n    models:\n      - id: a\nfoo: 1\n"
  const out = Harness.write("omp", before, small).text
  assert.ok(!out.includes("local-8082") && !out.includes("- id: a"), "the old entry was left beside the new one")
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
    assert.ok(data.providers.llamacpp, id + " has no provider for the server")
  }
  const oc = JSON.parse(Harness.write("opencode", "", small).text).providers.llamacpp
  assert.equal(oc.settings.baseURL, small.baseUrl)
  assert.equal(oc.models["lfm3-sub"].limit.context, 16384)
  // the provider written under the old name is the one replaced, not kept beside
  const old = JSON.stringify({ providers: { "local-8082": { base_url: small.baseUrl }, llamacpp: { base_url: "http://elsewhere/v1" } } })
  assert.deepEqual(Object.keys(JSON.parse(Harness.write("crush", old, small).text).providers), ["llamacpp-8082", "llamacpp"])
  // A file with comments is not rewritten blind: its comments would be lost.
  assert.ok(Harness.write("opencode", "{ // mine\n}", small).error)
})

test("image input is declared where the server was launched with a projector", () => {
  const vis = Object.assign({}, small, { vision: true })
  const oc = JSON.parse(Harness.write("opencode", "", vis).text).providers.llamacpp
  assert.deepEqual(oc.models["lfm3-sub"].capabilities.input, ["text", "image"])
  assert.match(Harness.write("omp", "", vis).text, /input: \[text, image\]/)
  assert.deepEqual(JSON.parse(Harness.write("pi", "{}", vis).text).providers.llamacpp.models[0].input,
    ["text", "image"])
  // without a projector, every one stays text-only
  assert.deepEqual(JSON.parse(Harness.write("opencode", "", small).text).providers.llamacpp.models["lfm3-sub"].capabilities.input, ["text"])
  assert.match(Harness.write("omp", "", small).text, /input: \[text\]/)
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

  // a name of the user's own moves as well: every provider is called after its engine
  const own = JSON.stringify({ providers: { "local-llama": { name: "Local llama-server", baseUrl: "http://127.0.0.1:8080/v1" } } })
  const moved = Harness.write("pi", own, strata)
  assert.deepStrictEqual(Object.keys(JSON.parse(moved.text).providers), ["rustingstrata"])
  assert.strictEqual(moved.was, "local-llama")
  assert.strictEqual(moved.key, "rustingstrata")
  // nothing to follow when the name did not change
  assert.strictEqual(Harness.write("pi", moved.text, strata).was, "")
})

test("pi: its settings follow the provider to its new name", () => {
  const settings = JSON.stringify({ steeringMode: "all", defaultProvider: "local-llama", defaultModel: "m",
    modelThinkingLevels: { "local-llama/m": "off", "local-llama/n": "low", "rustingstrata/n": "high", "openai/gpt-x": "high" } })
  const out = JSON.parse(Harness.follow("pi", settings, "local-llama", "rustingstrata"))
  assert.strictEqual(out.defaultProvider, "rustingstrata")
  assert.deepStrictEqual(out.modelThinkingLevels,
    { "rustingstrata/m": "off", "rustingstrata/n": "high", "openai/gpt-x": "high" })   // the one already there wins
  assert.strictEqual(out.steeringMode, "all")
  // nothing names the old provider, or nothing was renamed, or the file is not JSON: left alone
  assert.strictEqual(Harness.follow("pi", JSON.stringify({ defaultProvider: "openai" }), "local-llama", "rustingstrata"), "")
  assert.strictEqual(Harness.follow("pi", settings, "", "rustingstrata"), "")
  assert.strictEqual(Harness.follow("pi", "{ not json", "a", "b"), "")
  assert.strictEqual(Harness.follow("crush", settings, "local-llama", "rustingstrata"), "")
})

// ---- Reading the server's reply and the user's files on one stream ----

// The checksum READ_SCRIPT gives a file, `-` when there is none.
function sumOf(file) {
  const fs = require("node:fs"), { spawnSync } = require("node:child_process")
  return fs.existsSync(file) ? spawnSync("cksum", { input: fs.readFileSync(file), encoding: "utf8" }).stdout.replace(/\n$/, "") : "-"
}

test("a server reply cannot pass part of itself off as the harness's file", () => {
  const mark = "0123456789abcdef0123456789abcdef", sep = "\n" + mark + "\n"
  const ok = '{"data":[{"id":"m"}]}'
  // the reply, what the server says of itself, the server's command line, the two files, and the word that every read worked
  const whole = (reply, props, cmdline, file) => mark + "\n" + reply + sep + props + sep + cmdline + sep + file + sep + sep + "ok\n1 4\n-"
  assert.deepStrictEqual(Harness.splitRead(whole(ok, "", "", "file\n")),
    { model: "m", thinks: false, efforts: [], ctx: 0, vision: false, file: "file\n", follow: "", fileSum: "1 4", followSum: "-" })
  // the old separator stays inside the reply, which is then not JSON
  assert.strictEqual(Harness.splitRead(whole(ok + "\n\x1e\n{}", "", "", "file")), null)
  // a reply that did guess the mark makes one part too many, in either answer
  assert.strictEqual(Harness.splitRead(whole(ok + sep + "evil", "", "", "file")), null)
  assert.strictEqual(Harness.splitRead(whole(ok, "{}" + sep + "evil", "", "file")), null)
  assert.strictEqual(Harness.splitRead(ok), null)
  assert.strictEqual(Harness.splitRead(whole("{}", "", "", "file")), null)             // no model listed
  // a read that failed
  assert.strictEqual(Harness.splitRead(whole(ok, "", "", "").replace(/ok\n1 4\n-$/, "failed\n1 4\n-")), null)
  assert.strictEqual(Harness.splitRead(whole(ok, "", "", "").replace(/\n1 4\n-$/, "")), null)   // no checksums: nothing to write against
  // the command line says whether the server takes images: a projector that
  // was loaded, not one turned off with "none", and not one absent
  assert.strictEqual(Harness.splitRead(whole(ok, "", "serve\n--model\nm\n--mmproj\n/x/mmproj.gguf\n", "file")).vision, true)
  assert.strictEqual(Harness.splitRead(whole(ok, "", "serve\n--model\nm\n--mmproj\nnone\n", "file")).vision, false)
  assert.strictEqual(Harness.splitRead(whole(ok, "", "serve\n--model\nm\n", "file")).vision, false)
})

test("a file that is there and cannot be read stops the write; one that is absent does not", async () => {
  const { execFile } = require("node:child_process")
  const http = require("node:http"), fs = require("node:fs"), os = require("node:os"), path = require("node:path")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lai-read-"))
  const file = path.join(dir, "f")
  const srv = http.createServer((q, r) => r.end(JSON.stringify({ data: [{ id: "m" }] })))
  await new Promise(done => srv.listen(0, "127.0.0.1", done))
  const read = () => new Promise(done =>
    execFile("sh", ["-c", Harness.READ_SCRIPT, "_", "127.0.0.1", String(srv.address().port), file, ""],
      (err, out) => done(Harness.splitRead(out))))
  try {
    assert.deepStrictEqual(await read(), { model: "m", thinks: false, efforts: [], ctx: 0, vision: false, file: "", follow: "",
      fileSum: "-", followSum: "-" })                                              // absent: an empty file to fill
    fs.writeFileSync(file, "mine\n")
    assert.deepStrictEqual(await read(), { model: "m", thinks: false, efforts: [], ctx: 0, vision: false, file: "mine\n", follow: "",
      fileSum: sumOf(file), followSum: "-" })
    fs.chmodSync(file, 0o000)
    assert.strictEqual(await read(), null)                                         // there, unreadable: nothing written
  } finally { srv.close(); fs.rmSync(dir, { recursive: true }) }
})

test("nothing is written over a file whose copy could not be made", () => {
  const { spawnSync } = require("node:child_process")
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lai-write-"))
  const file = path.join(dir, "f"), bak = file + ".bak-local-ai"
  const write = (text = "new") => {
    const s = spawnSync("sh", ["-c", Harness.STAGE_SCRIPT, "_", file, sumOf(file)], { input: text, encoding: "utf8" })
    if (s.status !== 0) return s.status
    return spawnSync("sh", ["-c", Harness.PUBLISH_SCRIPT, "_", file].concat(s.stdout.split("\n").slice(0, 3))).status
  }
  const names = () => fs.readdirSync(dir).sort()
  try {
    assert.strictEqual(write(), 0)                                   // no file yet: nothing to copy
    assert.deepStrictEqual(names(), ["f"])
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)
    fs.writeFileSync(file, "old"); fs.chmodSync(file, 0o640)
    assert.strictEqual(write(), 0)
    assert.strictEqual(fs.readFileSync(bak, "utf8"), "old")
    assert.strictEqual(fs.readFileSync(file, "utf8"), "new")
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o640)        // the file keeps its mode
    assert.deepStrictEqual(names(), ["f", "f.bak-local-ai"])         // nothing staged is left behind

    // a link sitting where the copy goes is replaced; what it pointed at is not written
    const other = path.join(dir, "other"); fs.writeFileSync(other, "unrelated")
    fs.rmSync(bak); fs.symlinkSync(other, bak)
    assert.strictEqual(write("newer"), 0)
    assert.strictEqual(fs.readFileSync(other, "utf8"), "unrelated")
    assert.strictEqual(fs.lstatSync(bak).isSymbolicLink(), false)
    assert.strictEqual(fs.readFileSync(bak, "utf8"), "new")

    // the copy cannot be made (a folder sits there): the file stays as it is
    fs.rmSync(bak); fs.mkdirSync(bak)
    assert.notStrictEqual(write("lost"), 0)
    assert.strictEqual(fs.readFileSync(file, "utf8"), "newer")
    assert.deepStrictEqual(names(), ["f", "f.bak-local-ai", "other"])
    fs.rmdirSync(bak)

    // the file is itself a link: it stays one, and the file it names is replaced
    const real = path.join(dir, "real"); fs.renameSync(file, real); fs.symlinkSync(real, file)
    assert.strictEqual(write("through"), 0)
    assert.strictEqual(fs.lstatSync(file).isSymbolicLink(), true)
    assert.strictEqual(fs.readFileSync(real, "utf8"), "through")
    assert.strictEqual(fs.readFileSync(bak, "utf8"), "newer")
  } finally { fs.rmSync(dir, { recursive: true }) }
})

test("a write of two files that fails on the second puts the first back", () => {
  const { spawnSync } = require("node:child_process")
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lai-pair-"))
  const one = path.join(dir, "a", "models.json"), two = path.join(dir, "b", "settings.json")
  const stage = (file, text, sum = sumOf(file)) => {
    const s = spawnSync("sh", ["-c", Harness.STAGE_SCRIPT, "_", file, sum], { input: text, encoding: "utf8" })
    assert.strictEqual(s.status, 0)
    return [file].concat(s.stdout.split("\n").slice(0, 3))
  }
  const publish = args => spawnSync("sh", ["-c", Harness.PUBLISH_SCRIPT, "_"].concat(args), { encoding: "utf8" })
  try {
    fs.mkdirSync(path.dirname(one)); fs.mkdirSync(path.dirname(two))
    fs.writeFileSync(one, "old one"); fs.writeFileSync(two, "old two")
    // both staged, then the second's staged text is gone when it is moved in
    let args = stage(one, "new one").concat(stage(two, "new two"))
    fs.rmSync(args[6])
    let r = publish(args)
    assert.strictEqual(r.status, 1)
    assert.match(r.stdout, new RegExp("failed " + two))
    assert.match(r.stdout, new RegExp("restored " + one))
    assert.strictEqual(fs.readFileSync(one, "utf8"), "old one")
    assert.strictEqual(fs.readFileSync(two, "utf8"), "old two")
    assert.deepStrictEqual(fs.readdirSync(path.dirname(one)).sort(), ["models.json", "models.json.bak-local-ai"])
    assert.deepStrictEqual(fs.readdirSync(path.dirname(two)).sort(), ["settings.json", "settings.json.bak-local-ai"])  // nothing staged left
    assert.strictEqual(fs.readFileSync(two + ".bak-local-ai", "utf8"), "old two")     // its copy is its current text

    // a first file that was not there before is removed again
    fs.rmSync(one); fs.rmSync(one + ".bak-local-ai")
    args = stage(one, "new one").concat(stage(two, "new two"))
    fs.rmSync(args[6])
    r = publish(args)
    assert.strictEqual(r.status, 1)
    assert.strictEqual(fs.existsSync(one), false)

    // a file saved by someone else after it was read: not staged at all (exit 3), nothing left behind
    fs.rmSync(one + ".bak-local-ai", { force: true })
    const readSum = sumOf(one)
    fs.writeFileSync(one, "saved after the read")
    const s3 = spawnSync("sh", ["-c", Harness.STAGE_SCRIPT, "_", one, readSum], { input: "new one", encoding: "utf8" })
    assert.strictEqual(s3.status, 3)
    assert.strictEqual(fs.readFileSync(one, "utf8"), "saved after the read")
    assert.deepStrictEqual(fs.readdirSync(path.dirname(one)), ["models.json"])
    // and one that appeared after it was read as absent
    assert.strictEqual(spawnSync("sh", ["-c", Harness.STAGE_SCRIPT, "_", one, "-"], { input: "x" }).status, 3)

    // a file saved by someone else after staging: nothing is published, nothing staged is left
    fs.writeFileSync(one, "old one"); fs.rmSync(one + ".bak-local-ai", { force: true })
    args = stage(one, "new one").concat(stage(two, "new two"))
    fs.writeFileSync(one, "saved by the editor")
    r = publish(args)
    assert.strictEqual(r.status, 1)
    assert.match(r.stdout, new RegExp("conflict " + one))
    assert.strictEqual(fs.readFileSync(one, "utf8"), "saved by the editor")
    assert.strictEqual(fs.readFileSync(two, "utf8"), "old two")
    assert.deepStrictEqual(fs.readdirSync(path.dirname(one)), ["models.json"])     // no copy moved in, nothing staged left

    // the first saved by someone else while the second fails: the newer save is kept, not rolled back
    const bin = path.join(dir, "bin"); fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "mv"), '#!/bin/sh\nfor a; do last=$a; done\n' +
      'if [ "$last" = "$SECOND" ]; then echo "saved meanwhile" > "$FIRST"; exit 1; fi\nexec /usr/bin/mv "$@"\n', { mode: 0o755 })
    args = stage(one, "new one").concat(stage(two, "new two"))
    r = spawnSync("sh", ["-c", Harness.PUBLISH_SCRIPT, "_"].concat(args),
      { encoding: "utf8", env: Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH, FIRST: one, SECOND: fs.realpathSync(two) }) })
    assert.strictEqual(r.status, 1)
    assert.match(r.stdout, new RegExp("failed " + two))
    assert.match(r.stdout, new RegExp("conflict " + one))
    assert.doesNotMatch(r.stdout, /restored/)
    assert.strictEqual(fs.readFileSync(one, "utf8"), "saved meanwhile\n")
    assert.strictEqual(fs.readFileSync(one + ".bak-local-ai", "utf8"), "saved by the editor")    // its text before this write
    assert.strictEqual(fs.readFileSync(two, "utf8"), "old two")

    // a save that lands between the last check and the replacement: the exchange
    // takes it out, sees it is not the text that was read, and puts it back
    fs.writeFileSync(path.join(bin, "mv"), '#!/bin/sh\nfor a; do last=$a; done\n' +
      'if [ "$1" = "--exchange" ] && [ "$last" = "$FIRST" ] && [ ! -e "$FIRST.done" ]; then : > "$FIRST.done"; echo "late save" > "$FIRST"; fi\n' +
      'exec /usr/bin/mv "$@"\n', { mode: 0o755 })
    fs.writeFileSync(one, "before"); fs.rmSync(one + ".bak-local-ai", { force: true })
    args = stage(one, "new one").concat(stage(two, "new two"))
    r = spawnSync("sh", ["-c", Harness.PUBLISH_SCRIPT, "_"].concat(args),
      { encoding: "utf8", env: Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH, FIRST: fs.realpathSync(one) }) })
    fs.rmSync(fs.realpathSync(one) + ".done")
    assert.strictEqual(r.status, 1)
    assert.match(r.stdout, new RegExp("conflict " + one))
    assert.doesNotMatch(r.stdout, /kept/)                                            // what came back out was this write's own text
    assert.strictEqual(fs.readFileSync(one, "utf8"), "late save\n")
    assert.strictEqual(fs.readFileSync(two, "utf8"), "old two")                      // the second was never touched
    assert.deepStrictEqual(fs.readdirSync(path.dirname(one)).sort(), ["models.json", "models.json.bak-local-ai"])

    // both go through: both published, both copies kept
    args = stage(one, "new one").concat(stage(two, "new two"))
    assert.strictEqual(publish(args).status, 0)
    assert.strictEqual(fs.readFileSync(one, "utf8"), "new one")
    assert.strictEqual(fs.readFileSync(two, "utf8"), "new two")
    assert.strictEqual(fs.readFileSync(two + ".bak-local-ai", "utf8"), "old two")
  } finally { fs.rmSync(dir, { recursive: true }) }
})

test("omp is given the thinking switch only for a model the server says reasons", () => {
  const mark = "0123456789abcdef0123456789abcdef", sep = "\n" + mark + "\n"
  // models, props, the command line slot (empty), the two file slots, the word
  const read = (models, props) => Harness.splitRead(mark + "\n" + models + sep + props + sep + sep + sep + sep + "ok\n-\n-")
  const plain = '{"data":[{"id":"m"}]}'
  // RustingStrata lists effort levels with the model; llama.cpp shows its template
  assert.strictEqual(read('{"data":[{"id":"m","meta":{"reasoning_effort":["off","low"]}}]}', "").thinks, true)
  assert.strictEqual(read(plain, '{"chat_template":"{% if enable_thinking %}<think>"}').thinks, true)
  assert.strictEqual(read(plain, '{"chat_template":"plain"}').thinks, false)
  assert.strictEqual(read(plain, "not json").thinks, false)          // no /props: nothing fails
  assert.strictEqual(read('{"data":[{"id":"m","meta":{"reasoning_effort":[]}}]}', "").thinks, false)

  const server = { baseUrl: "http://127.0.0.1:8080/v1", port: 8080, model: "m", ctx: 65536, engine: "rustingstrata" }
  const on = Harness.write("omp", "", Object.assign({ thinks: true }, server)).text
  assert.match(on, /compat:\n      supportsDeveloperRole: false\n      thinkingFormat: qwen-chat-template\n      supportsReasoningEffort: false\n    models:/)
  assert.match(on, /reasoning: true/)
  const off = Harness.write("omp", "", server).text
  // pi: the server's own levels become pi's, xhigh included; the rest are hidden
  const listed = read('{"data":[{"id":"m","meta":{"n_ctx":131072,"reasoning_effort":["off","low","high","xhigh"]}}]}', "")
  assert.strictEqual(listed.ctx, 131072)
  const pm = JSON.parse(Harness.write("pi", "", Object.assign({}, server, { efforts: listed.efforts })).text).providers.rustingstrata.models[0]
  assert.strictEqual(pm.reasoning, true)
  assert.deepStrictEqual(pm.thinkingLevelMap, { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null })
  assert.deepStrictEqual(pm.compat, { thinkingFormat: "openai", supportsReasoningEffort: true })
  assert.strictEqual(JSON.parse(Harness.write("pi", "", server).text).providers.rustingstrata.models[0].reasoning, false)
  assert.doesNotMatch(off, /thinkingFormat/)
  assert.match(off, /reasoning: false/)
})
