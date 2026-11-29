// Writing a running server into an agent harness's own configuration.
//
// Without a router a server is one port and one model, so pointing a harness
// at it is three facts: the address, the model's name as the server answers
// to it, and the context it was started with. Each harness keeps those in its
// own file and format; this module is the pure half -- the file's text in,
// the new text out -- so nothing here touches the disk and all of it is
// tested under Node. Only what describes the server is changed: keys, other
// providers, comments and everything else in the file stay as they were.

// `path` is under the home directory.
var LIST = [
  { id: "pi",     label: "pi",     path: ".pi/agent/models.json" },
  { id: "hermes", label: "Hermes", path: ".hermes/config.yaml" },
  { id: "dsh",    label: "dsh",    path: ".dsh/profiles/tui/cordis.patch.yml" }
]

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
function writePi(text, s) {
  var data
  try { data = String(text || "").trim() === "" ? {} : JSON.parse(text) } catch (e) { return { error: "models.json is not valid JSON" } }
  if (!data.providers || typeof data.providers !== "object") data.providers = {}
  var key = ""
  for (var k in data.providers) if (sameUrl(data.providers[k].baseUrl, s.baseUrl)) { key = k; break }
  var ctx = Number(s.ctx) || 0
  if (key === "") {
    key = "local-" + s.port
    data.providers[key] = { name: s.label || "Local server", baseUrl: s.baseUrl, api: "openai-completions", apiKey: "local", models: [] }
  }
  var p = data.providers[key]
  var m = (p.models && p.models[0]) || { reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
  m.id = s.model
  m.name = s.model
  if (ctx > 0) m.contextWindow = ctx
  if (!m.contextWindow) m.contextWindow = 8192
  m.maxTokens = Math.min(Number(m.maxTokens) || 8192, m.contextWindow)
  // One server, one model: a list left from a router would offer names this server does not answer to.
  p.models = [m]
  return { text: JSON.stringify(data, null, 2) + "\n", note: "provider " + key }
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
 * @param {string} id      "pi", "hermes" or "dsh"
 * @param {string} text    the file as it is now ("" when it does not exist)
 * @param {object} server  { baseUrl, port, model, ctx, label }
 * @returns {{text: string, note: string}|{error: string}}
 */
function write(id, text, server) {
  var s = server || {}
  if (!s.baseUrl || !s.model) return { error: "the server did not say which model it serves" }
  if (id === "pi") return writePi(text, s)
  // A missing file is a harness that is not installed: nothing to create.
  if (String(text || "").trim() === "") return { error: "not found" }
  if (id === "hermes") return writeHermes(text, s)
  if (id === "dsh") return writeDsh(text, s)
  return { error: "unknown harness" }
}

if (typeof module !== "undefined") {
  module.exports = { LIST: LIST, get: get, write: write }
}
