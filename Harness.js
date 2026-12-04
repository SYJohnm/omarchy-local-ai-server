// Writing a running server into an agent harness's own configuration.
//
// Without a router a server is one port and one model, so pointing a harness
// at it is three facts: the address, the model's name as the server answers
// to it, and the context it was started with. Each harness keeps those in its
// own file and format; this module is the pure half -- the file's text in,
// the new text out -- so nothing here touches the disk and all of it is
// tested under Node. Only what describes the server is changed: keys, other
// providers, comments and everything else in the file stay as they were.

// `path` is under the home directory; `bin` is the command that says the
// harness is installed when it has no file yet. `create` marks a file this
// module can start from nothing; the others need the harness's own first run.
var LIST = [
  { id: "pi",       label: "pi",       bin: "pi",       path: ".pi/agent/models.json", create: true },
  { id: "omp",      label: "omp",      bin: "omp",      path: ".omp/agent/models.yml", create: true },
  { id: "opencode", label: "OpenCode", bin: "opencode", path: ".config/opencode/opencode.json", create: true },
  { id: "crush",    label: "crush",    bin: "crush",    path: ".config/crush/crush.json", create: true },
  { id: "hermes",   label: "Hermes",   bin: "hermes",   path: ".hermes/config.yaml" },
  { id: "dsh",      label: "dsh",      bin: "dsh",      path: ".dsh/profiles/tui/cordis.patch.yml" }
]

// One line per installed harness: its command is on the PATH or its file is there.
function probeScript() {
  return LIST.map(function(h) {
    return '{ command -v ' + h.bin + ' >/dev/null 2>&1 || [ -e "$HOME/' + h.path + '" ]; } && echo ' + h.id
  }).join("; ") + "; true"
}

function contextOf(s) { return Number(s.ctx) > 0 ? Number(s.ctx) : 8192 }
function outputOf(s) { return Math.min(8192, contextOf(s)) }

// A JSON config with this server under `providers["local-<port>"]`.
function writeJsonProvider(text, s, file, entry) {
  var data
  try { data = String(text || "").trim() === "" ? {} : JSON.parse(text) } catch (e) { return { error: file + " is not plain JSON" } }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: file + " is not a JSON object" }
  if (!data.providers || typeof data.providers !== "object") data.providers = {}
  var key = "local-" + s.port
  data.providers[key] = entry
  return { text: JSON.stringify(data, null, 2) + "\n", note: "provider " + key }
}

// OpenCode 2: an OpenAI-compatible provider with its one model.
function writeOpencode(text, s) {
  var models = {}
  models[s.model] = {
    name: s.model, type: "chat",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: contextOf(s), input: Math.max(1024, contextOf(s) - outputOf(s)), output: outputOf(s) }
  }
  return writeJsonProvider(text, s, "opencode.json", {
    "package": "@opencode/ai/providers/openai-compatible",
    name: (s.label || "Local server") + " :" + s.port,
    settings: { baseURL: s.baseUrl, apiKey: "local" },
    models: models
  })
}

// crush asks the server for its models itself.
function writeCrush(text, s) {
  return writeJsonProvider(text, s, "crush.json", {
    name: (s.label || "Local server") + " :" + s.port,
    base_url: s.baseUrl, type: "completions", api_key: "local", discover_models: true
  })
}

// Takes out the block that starts at the line matching `head` and runs until
// `ends` says a line belongs to something else. Returns where it was, or -1.
function dropBlock(lines, head, ends) {
  for (var i = 0; i < lines.length; i++) {
    if (!head.test(lines[i])) continue
    var j = i + 1
    while (j < lines.length && !ends(lines[j])) j++
    lines.splice(i, j - i)
    return i
  }
  return -1
}

// omp: models.yml, the provider "local-<port>" under `providers:`.
function writeOmp(text, s) {
  var lines = String(text || "").replace(/\n+$/, "").split("\n")
  if (lines.length === 1 && lines[0] === "") lines = []
  var key = "local-" + s.port
  dropBlock(lines, new RegExp("^  " + key + ":\\s*$"), function(l) { return /^ {0,2}\S/.test(l) })
  var top = -1
  for (var i = 0; i < lines.length; i++) if (/^providers:\s*$/.test(lines[i])) { top = i; break }
  if (top === -1) { lines.push("providers:"); top = lines.length - 1 }
  var name = JSON.stringify(s.model)
  lines.splice(top + 1, 0,
    "  " + key + ":",
    "    baseUrl: " + s.baseUrl,
    "    api: openai-completions",
    "    auth: none",
    "    compat:",
    "      supportsDeveloperRole: false",
    "    models:",
    "      - id: " + name,
    "        name: " + name,
    "        reasoning: false",
    "        input: [text]",
    "        contextWindow: " + contextOf(s),
    "        maxTokens: " + outputOf(s),
    "        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}")
  return { text: lines.join("\n") + "\n", note: "provider " + key }
}

function get(id) {
  for (var i = 0; i < LIST.length; i++) if (LIST[i].id === id) return LIST[i]
  return null
}

function sameUrl(a, b) {
  return String(a || "").replace(/\/+$/, "") === String(b || "").replace(/\/+$/, "")
}

// pi: models.json, one provider a server. The provider already pointing at
// this address is updated in place (it keeps its compat block and its key);
// otherwise one is added under "local-<port>".
// Provider names that claim an engine.
var ENGINE_NAMES = ["llamacpp", "llama.cpp", "llama-cpp", "ollama", "rustingstrata", "polystrata"]

function writePi(text, s) {
  var data
  try { data = String(text || "").trim() === "" ? {} : JSON.parse(text) } catch (e) { return { error: "models.json is not valid JSON" } }
  if (!data.providers || typeof data.providers !== "object") data.providers = {}
  var key = ""
  for (var k in data.providers) if (sameUrl(data.providers[k].baseUrl, s.baseUrl)) { key = k; break }
  var ctx = Number(s.ctx) || 0
  // A provider called after an engine says which engine answers, so it cannot
  // keep the name of the one that used to: `llamacpp` for a port RustingStrata
  // now serves. The entry is carried over under the engine that answers. A name
  // of the user's own (`local-llama`) names no engine and is left alone: other
  // tools may know the provider by it.
  // shortcut: pi's settings.json may still name the old key (default provider,
  // thinking levels), the note says so; follow it there if this proves common.
  var was = ""
  if (key !== "" && s.engine && key !== s.engine && ENGINE_NAMES.indexOf(key) !== -1) {
    var want = data.providers[s.engine] ? s.engine + "-" + s.port : s.engine
    if (!data.providers[want]) {
      var moved = {}
      for (var o in data.providers) moved[o === key ? want : o] = data.providers[o]
      data.providers = moved
      was = key
      key = want
    }
  }
  if (key === "") {
    key = "local-" + s.port
    data.providers[key] = { name: s.label || "Local server", baseUrl: s.baseUrl, api: "openai-completions", apiKey: "local", models: [] }
  }
  var p = data.providers[key]
  if (s.label) p.name = s.label
  var m = (p.models && p.models[0]) || { reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
  m.id = s.model
  m.name = s.model
  if (ctx > 0) m.contextWindow = ctx
  if (!m.contextWindow) m.contextWindow = 8192
  m.maxTokens = Math.min(Number(m.maxTokens) || 8192, m.contextWindow)
  // One server, one model: a list left from a router would offer names this server does not answer to.
  p.models = [m]
  return { text: JSON.stringify(data, null, 2) + "\n",
           note: "provider " + key + (was ? ", was " + was + ": point pi at the new name" : "") }
}

// Sets `key: value` in a block of YAML lines that share `indent`, between
// `from` and `to`; adds it right after `from` when the block has no such key.
function setYamlKey(lines, from, to, indent, key, value) {
  var re = new RegExp("^" + indent + key + ":")
  for (var i = from + 1; i < to; i++)
    if (re.test(lines[i])) { lines[i] = indent + key + ": " + value; return 0 }
  lines.splice(from + 1, 0, indent + key + ": " + value)
  return 1
}

// Hermes: config.yaml has one model, under the top-level `model:` key.
function writeHermes(text, s) {
  var lines = String(text || "").split("\n")
  var from = -1
  for (var i = 0; i < lines.length; i++) if (/^model:\s*$/.test(lines[i])) { from = i; break }
  if (from === -1) return { error: "no model: block in config.yaml" }
  var to = lines.length
  for (var j = from + 1; j < lines.length; j++) if (/^\S/.test(lines[j])) { to = j; break }
  var set = [["default", s.model], ["provider", "custom"], ["base_url", s.baseUrl]]
  if (Number(s.ctx) > 0) set.push(["context_length", String(s.ctx)])
  for (var k = 0; k < set.length; k++) to += setYamlKey(lines, from, to, "  ", set[k][0], set[k][1])
  return { text: lines.join("\n"), note: "model.default" }
}

// dsh: the `- id: llamacpp` entry of the profile's patch layer.
function writeDsh(text, s) {
  var lines = String(text || "").split("\n")
  var from = -1
  for (var i = 0; i < lines.length; i++) if (/^- id: llamacpp\s*$/.test(lines[i])) { from = i; break }
  if (from === -1) return { error: "no \"- id: llamacpp\" entry in cordis.patch.yml" }
  var to = lines.length
  for (var j = from + 1; j < lines.length; j++) if (/^- /.test(lines[j])) { to = j; break }
  var config = -1
  for (var c = from + 1; c < to; c++) if (/^  config:\s*$/.test(lines[c])) { config = c; break }
  if (config === -1) { lines.splice(from + 1, 0, "  config:"); config = from + 1; to++ }
  to += setYamlKey(lines, config, to, "    ", "baseURL", s.baseUrl)
  setYamlKey(lines, config, to, "    ", "model", s.model)
  return { text: lines.join("\n"), note: "entry llamacpp" }
}

/**
 * The harness's file with this server written into it.
 *
 * @param {string} id      one of LIST's ids
 * @param {string} text    the file as it is now ("" when it does not exist)
 * @param {object} server  { baseUrl, port, model, ctx, label, engine }
 * @returns {{text: string, note: string}|{error: string}}
 */
function write(id, text, server) {
  var s = server || {}
  if (!s.baseUrl || !s.model) return { error: "the server did not say which model it serves" }
  if (id === "pi") return writePi(text, s)
  if (id === "omp") return writeOmp(text, s)
  if (id === "opencode") return writeOpencode(text, s)
  if (id === "crush") return writeCrush(text, s)
  // These two are edited, not created: without the file there is nothing to edit.
  if (String(text || "").trim() === "") return { error: "not found" }
  if (id === "hermes") return writeHermes(text, s)
  if (id === "dsh") return writeDsh(text, s)
  return { error: "unknown harness" }
}

if (typeof module !== "undefined") {
  module.exports = { LIST: LIST, get: get, write: write, probeScript: probeScript }
}
