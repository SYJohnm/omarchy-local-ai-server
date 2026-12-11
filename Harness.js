// Writing a running server into an agent harness's own configuration.
//
// Without a router a server is one port and one model, so pointing a harness
// at it is three facts: the address, the model's name as the server answers
// to it, and the context it was started with. Each harness keeps those in its
// own file and format; this module is the pure half -- the file's text in,
// the new text out -- so nothing here touches the disk and all of it is
// tested under Node. Only what describes the server is changed: keys, other
// providers, comments and everything else in the file stay as they were.
//
// In every harness that names its providers, the provider is called after the
// engine that answers (`rustingstrata`, `llamacpp`, `ollama`): the name is
// what a harness shows beside a model, so it is what says which engine runs it.

// `path` is under the home directory; `bin` is the command that says the
// harness is installed when it has no file yet. `create` marks a file this
// module can start from nothing; the others need the harness's own first run.
// `follows` is a second file that names the provider and has to follow a rename.
var LIST = [
  { id: "pi",       label: "pi",       bin: "pi",       path: ".pi/agent/models.json", create: true, follows: ".pi/agent/settings.json" },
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

function sameUrl(a, b) {
  return String(a || "").replace(/\/+$/, "") === String(b || "").replace(/\/+$/, "")
}

// What a provider is called: the engine that answers. `<engine>-<port>` when
// that name is held by a provider somewhere else (a second server of the same
// engine); `local-<port>` when the engine is not known.
function providerKey(s, taken) {
  var base = s.engine || ("local-" + s.port)
  return taken(base) ? base + "-" + s.port : base
}

// The provider that points at this server now, whatever it is called.
function keyAt(providers, s, urlOf) {
  for (var k in providers) if (providers[k] && sameUrl(urlOf(providers[k]), s.baseUrl)) return k
  return ""
}

// `providers` with `key: entry` where `was` stood, or at the end.
function placed(providers, was, key, entry) {
  var out = {}
  for (var k in providers) {
    if (k === was) out[key] = entry
    else if (k !== key) out[k] = providers[k]
  }
  out[key] = entry
  return out
}

function renamedNote(key, was) {
  return "provider " + key + (was && was !== key ? ", was " + was : "")
}

// A JSON config with this server under `providers[<engine>]`. The provider
// that pointed at this address before, under any name, is the one replaced.
function writeJsonProvider(text, s, file, entry, urlOf) {
  var data
  try { data = String(text || "").trim() === "" ? {} : JSON.parse(text) } catch (e) { return { error: file + " is not plain JSON" } }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: file + " is not a JSON object" }
  if (!data.providers || typeof data.providers !== "object") data.providers = {}
  var was = keyAt(data.providers, s, urlOf)
  var key = providerKey(s, function(k) { return k !== was && data.providers[k] !== undefined })
  data.providers = placed(data.providers, was, key, entry)
  return { text: JSON.stringify(data, null, 2) + "\n", note: renamedNote(key, was) }
}

// OpenCode 2: an OpenAI-compatible provider with its one model.
function writeOpencode(text, s) {
  var models = {}
  models[s.model] = {
    name: s.model, type: "chat",
    // Without image in the input list OpenCode strips attachments before the
    // request, whatever the server can do -- so it follows the projector.
    capabilities: { tools: true, input: s.vision ? ["text", "image"] : ["text"], output: ["text"] },
    limit: { context: contextOf(s), input: Math.max(1024, contextOf(s) - outputOf(s)), output: outputOf(s) }
  }
  return writeJsonProvider(text, s, "opencode.json", {
    "package": "@opencode/ai/providers/openai-compatible",
    name: (s.label || "Local server") + " :" + s.port,
    settings: { baseURL: s.baseUrl, apiKey: "local" },
    models: models
  }, function(p) { return p.settings && p.settings.baseURL })
}

// crush asks the server for its models itself.
function writeCrush(text, s) {
  return writeJsonProvider(text, s, "crush.json", {
    name: (s.label || "Local server") + " :" + s.port,
    base_url: s.baseUrl, type: "completions", api_key: "local", discover_models: true
  }, function(p) { return p.base_url })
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

function escapeRe(t) { return String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") }

// The providers under a top-level YAML `providers:` block: each one's address
// (the value of `urlKey`, "" when it has none), and the name of the one that
// points at this server.
function yamlProviders(lines, s, urlKey) {
  var urls = {}, at = "", inside = false, cur = ""
  var url = new RegExp("^\\s+" + urlKey + ":\\s*[\"']?([^\"'\\s]+)")
  for (var i = 0; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) { inside = /^providers:\s*$/.test(lines[i]); cur = ""; continue }
    if (!inside) continue
    var head = /^  ([^\s:#][^:]*):\s*$/.exec(lines[i])
    if (head) { cur = head[1]; urls[cur] = ""; continue }
    var m = url.exec(lines[i])
    if (!m || cur === "") continue
    urls[cur] = m[1]
    if (at === "" && sameUrl(m[1], s.baseUrl)) at = cur
  }
  return { urls: urls, at: at }
}

// omp: models.yml, the provider named after the engine under `providers:`.
function writeOmp(text, s) {
  var lines = String(text || "").replace(/\n+$/, "").split("\n")
  if (lines.length === 1 && lines[0] === "") lines = []
  var have = yamlProviders(lines, s, "baseUrl")
  var key = providerKey(s, function(k) { return k !== have.at && have.urls[k] !== undefined })
  var ends = function(l) { return /^ {0,2}\S/.test(l) }
  if (have.at !== "") dropBlock(lines, new RegExp("^  " + escapeRe(have.at) + ":\\s*$"), ends)
  var top = -1
  for (var i = 0; i < lines.length; i++) if (/^providers:\s*$/.test(lines[i])) { top = i; break }
  if (top === -1) { lines.push("providers:"); top = lines.length - 1 }
  var name = JSON.stringify(s.model)
  var block = []
  block.push(
    "  " + key + ":",
    "    baseUrl: " + s.baseUrl,
    "    api: openai-completions",
    "    auth: none",
    "    compat:",
    "      supportsDeveloperRole: false")
  // omp's thinking level then turns the reasoning on and off: this format is
  // the one that sends `enable_thinking` where these servers read it. Without
  // it every level sends the same request.
  if (s.thinks) block.push(
    "      thinkingFormat: qwen-chat-template",
    "      supportsReasoningEffort: false")
  block.push(
    "    models:",
    "      - id: " + name,
    "        name: " + name,
    "        reasoning: " + (s.thinks ? "true" : "false"),
    "        input: " + (s.vision ? "[text, image]" : "[text]"),
    "        contextWindow: " + contextOf(s),
    "        maxTokens: " + outputOf(s),
    "        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}")
  Array.prototype.splice.apply(lines, [top + 1, 0].concat(block))
  return { text: lines.join("\n") + "\n", note: renamedNote(key, have.at) }
}

function get(id) {
  for (var i = 0; i < LIST.length; i++) if (LIST[i].id === id) return LIST[i]
  return null
}

// pi: models.json, one provider a server. The provider already pointing at
// this address is carried over whole (its compat block, its API key) under the
// engine's name; otherwise one is added.
var PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

function writePi(text, s) {
  var data
  try { data = String(text || "").trim() === "" ? {} : JSON.parse(text) } catch (e) { return { error: "models.json is not valid JSON" } }
  if (!data.providers || typeof data.providers !== "object") data.providers = {}
  var ctx = Number(s.ctx) || 0
  var was = keyAt(data.providers, s, function(p) { return p.baseUrl })
  var key = providerKey(s, function(k) { return k !== was && data.providers[k] !== undefined })
  var p = was !== "" ? data.providers[was]
    : { name: s.label || "Local server", baseUrl: s.baseUrl, api: "openai-completions", apiKey: "local", models: [] }
  data.providers = placed(data.providers, was, key, p)
  if (s.label) p.name = s.label
  var m = (p.models && p.models[0]) || { reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
  m.id = s.model
  m.name = s.model
  // Image input is the server's property, not the entry's: it follows the
  // projector the server was launched with, a carried-over entry included.
  m.input = s.vision ? ["text", "image"] : ["text"]
  if (ctx > 0) m.contextWindow = ctx
  if (!m.contextWindow) m.contextWindow = 8192
  m.maxTokens = Math.min(Number(m.maxTokens) || 8192, m.contextWindow)
  // A server that lists its effort levels (RustingStrata) gets them as pi's
  // thinking levels, sent as reasoning_effort; pi cannot guess that from a local URL.
  // Otherwise the model's reasoning settings are left as they are.
  var efforts = s.efforts || []
  if (efforts.length > 0) {
    m.reasoning = true
    m.thinkingLevelMap = {}
    PI_LEVELS.forEach(function(l) { m.thinkingLevelMap[l] = efforts.indexOf(l) !== -1 ? l : null })
    m.compat = Object.assign({}, m.compat, { thinkingFormat: "openai", supportsReasoningEffort: true })
  }
  // One server, one model: a list left from a router would offer names this server does not answer to.
  p.models = [m]
  return { text: JSON.stringify(data, null, 2) + "\n", note: renamedNote(key, was),
           was: was !== key ? was : "", key: key }
}

// pi's settings.json names providers too: the default one, and a thinking
// level a `provider/model`. They follow the provider to its new name, or a
// level someone turned off comes back on. "" when nothing in it changes.
function followPi(text, was, key) {
  var data
  try { data = JSON.parse(text) } catch (e) { return "" }
  if (!was || !key || !data || typeof data !== "object" || Array.isArray(data)) return ""
  var changed = false
  if (data.defaultProvider === was) { data.defaultProvider = key; changed = true }
  var levels = data.modelThinkingLevels
  if (levels && typeof levels === "object") {
    var out = {}
    for (var k in levels) {
      var to = k.indexOf(was + "/") === 0 ? key + "/" + k.slice(was.length + 1) : k
      if (to !== k) changed = true
      // a level already set under the new name wins over the one moving in
      if (to === k || levels[to] === undefined) out[to] = levels[k]
    }
    data.modelThinkingLevels = out
  }
  return changed ? JSON.stringify(data, null, 2) + "\n" : ""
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

// Hermes: the server goes in as an entry of the top-level `providers:` block,
// called after the engine and carrying the address, so that it can be picked
// with /model. Which model Hermes starts on is the user's choice and is left
// alone -- unless the `model:` block already points at this server, and then
// it is kept true: the model's name, its context, the provider's name. Other
// entries of `providers:` stay, another tool's entry at this address included.
function writeHermes(text, s) {
  var lines = String(text || "").split("\n")
  var have = yamlProviders(lines, s, "base_url")
  var key = providerKey(s, function(k) { return have.urls[k] !== undefined && !sameUrl(have.urls[k], s.baseUrl) })
  var from = -1, mine = false
  for (var i = 0; i < lines.length; i++) if (/^model:\s*$/.test(lines[i])) { from = i; break }
  var to = lines.length
  for (var j = from + 1; from !== -1 && j < lines.length; j++) {
    if (/^\S/.test(lines[j])) { to = j; break }
    var u = /^  base_url:\s*["']?([^"'\s]+)/.exec(lines[j])
    if (u && sameUrl(u[1], s.baseUrl)) mine = true
  }
  if (mine) {
    var set = [["default", s.model], ["provider", key]]
    if (Number(s.ctx) > 0) set.push(["context_length", String(s.ctx)])
    for (var k = 0; k < set.length; k++) to += setYamlKey(lines, from, to, "  ", set[k][0], set[k][1])
  }

  var top = -1
  for (var t = 0; t < lines.length; t++) if (/^providers:\s*$/.test(lines[t])) { top = t; break }
  if (top === -1) {
    // before the empty string a final newline leaves at the end
    var end = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length
    lines.splice(end, 0, "providers:")
    top = end
  }
  var head = -1, stop = lines.length
  for (var b = top + 1; b < lines.length; b++) {
    if (/^\S/.test(lines[b])) { stop = b; break }
    if (head === -1 && lines[b] === "  " + key + ":") head = b
    else if (head !== -1 && /^  \S/.test(lines[b])) { stop = b; break }
  }
  if (head === -1) { lines.splice(top + 1, 0, "  " + key + ":"); head = top + 1; stop = head + 1 }
  stop += setYamlKey(lines, head, stop, "    ", "base_url", s.baseUrl)
  setYamlKey(lines, head, stop, "    ", "name", s.label || "Local server")
  return { text: lines.join("\n"), note: "provider " + key + (mine ? ", and the model it starts on" : "") }
}

// dsh: the `- id: llamacpp` entry of the profile's patch layer. That id is the
// plugin dsh loads to talk to such a server, not a name this module chooses.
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
 * @param {object} server  { baseUrl, port, model, ctx, label, engine, vision }
 *          `vision`: the server was launched with a vision projector, so it
 *          takes image input.
 * @returns {{text: string, note: string, was?: string, key?: string}|{error: string}}
 *          `was` is the name the provider had when it has just been renamed.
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

/**
 * The harness's second file (`follows`) after its provider went from `was` to
 * `key`, or "" when it has nothing to change.
 */
function follow(id, text, was, key) {
  return id === "pi" ? followPi(text, was, key) : ""
}

// Reading what a write needs: the server's model list, the harness's file and
// the second file it keeps. They come back on one stream, so they are told
// apart by a mark drawn from the kernel for this one read: the server answers
// without ever seeing it, and cannot put it in its reply to pass some of that
// reply off as the user's file.
// $1 host, $2 port, $3 the file, $4 the second file or "".
var READ_SCRIPT =
  'd=$(od -An -N16 -tx1 /dev/urandom | tr -d " \\n"); [ "${#d}" -eq 32 ] || exit 1; r=ok; ' +
  'printf "%s\\n" "$d"; curl -s --max-filesize 4194304 -m 3 "http://$1:$2/v1/models" || r=failed; ' +
  // What the server says of itself, for whether its model thinks. Not every
  // engine has it, so its absence fails nothing.
  'printf "\\n%s\\n" "$d"; curl -s --max-filesize 4194304 -m 3 "http://$1:$2/props" || true; ' +
  // The command line of whatever listens on the port: a server launched with
  // a vision projector takes image input. Best effort -- no listener found,
  // or no process info for it, reads as text-only.
  'printf "\\n%s\\n" "$d"; pid=$(ss -tlnp 2>/dev/null | grep -m1 ":$2 " | grep -om1 "pid=[0-9]*" | cut -d= -f2); ' +
  'if [ -n "$pid" ]; then tr "\\0" "\\n" < /proc/$pid/cmdline; fi; ' +
  // A file that is not there reads as empty; one that is there and will not
  // read is a failure, or its providers would be written over as if it had none.
  // Each file is read through a private copy, so the checksum printed at the
  // end (`-` for no file) is of the very text printed; a write refuses a file
  // that no longer matches it.
  'printf "\\n%s\\n" "$d"; k3=-; if [ -e "$3" ]; then x=$(mktemp) && cat -- "$3" > "$x" && cat -- "$x" && ' +
  'k3=$(cksum < "$x") || r=failed; rm -f -- "$x"; fi; ' +
  'printf "\\n%s\\n" "$d"; k4=-; if [ -n "$4" ] && [ -e "$4" ]; then x=$(mktemp) && cat -- "$4" > "$x" && cat -- "$x" && ' +
  'k4=$(cksum < "$x") || r=failed; rm -f -- "$x"; fi; ' +
  'printf "\\n%s\\n%s\\n%s\\n%s" "$d" "$r" "$k3" "$k4"'

// A harness write is staged first, every file of it, then published at once.
//
// STAGE_SCRIPT: stdin, the new text for $1, goes into a file of its own beside
// the target, and the file that is there is copied beside it too, so nothing
// is published unless the copy was made. Prints three lines: the file that
// will be replaced (a target that is a link stays one: the file it names is
// replaced), the staged text, and the staged copy ("" when there was no file).
// An existing file's mode goes to the new text; a new file is 0600. $2 is the
// checksum READ_SCRIPT gave for the file the new text was made from (`-`:
// none); a file that no longer matches it was saved meanwhile: exit 3.
var STAGE_SCRIPT =
  'umask 077; t=; bt=; ok=; trap \'[ -n "$ok" ] || rm -f -- "$t" "$bt"\' EXIT; ' +
  'mkdir -p -- "$(dirname -- "$1")" || exit 1; f=$(readlink -f -- "$1") && [ -n "$f" ] || exit 1; ' +
  't=$(mktemp -- "$f.XXXXXX") && cat > "$t" || exit 1; ' +
  'if [ -e "$f" ]; then bt=$(mktemp -- "$1.bak-local-ai.XXXXXX") && cp -p -- "$f" "$bt" && ' +
  'chmod --reference="$f" -- "$t" || exit 1; [ "$(cksum < "$bt")" = "$2" ] || exit 3; ' +
  'else [ "$2" = - ] || exit 3; fi; ' +
  'ok=1; printf "%s\\n%s\\n%s\\n" "$f" "$t" "$bt"'

// PUBLISH_SCRIPT: arguments in fours, one per staged file: the target as
// given, then STAGE_SCRIPT's three lines. A file someone else saves is never
// lost, and nothing is deleted that is not known to be this write's own text:
// - Every target must still match its copy (or still be absent) before any is
//   replaced; otherwise nothing is published.
// - A file is replaced by an atomic exchange (`mv --exchange`), not a move
//   over it, after its copy went to <target>.bak-local-ai (a link there is
//   replaced, not written through). What the exchange took out is then
//   checked: if it is not the text that was read, someone saved in between,
//   and a second exchange puts their save back. A new file goes in with
//   `mv -n`, which never replaces one that appeared meanwhile.
// - When one fails, those already published are put back the same way: the
//   copy is exchanged in, and exchanged out again if what came out was not
//   this write's text. A new file is moved aside, and back if it was not ours.
// - A file that cannot be told to be ours is left beside its target.
// On failure it exits 1, printing `failed <target>`, `restored <target>`,
// `changed <target>` (could not be put back), `conflict <target>` (saved by
// someone else meanwhile, their save in place) and `kept <path>` (a file
// left beside it that may hold someone's save).
var PUBLISH_SCRIPT =
  'umask 077; n=0; bad=0; ' +
  // still as staged: the same text as its copy, or still not there
  'same() { if [ -n "$4" ]; then cmp -s -- "$2" "$4"; else [ ! -e "$2" ]; fi; }; ' +
  'clean() { while [ $# -ge 4 ]; do rm -f -- "$3" ${4:+"$4"}; shift 4; done; }; ' +
  'check() { c=0; while [ $# -ge 4 ]; do same "$@" || { echo "conflict $1"; c=1; }; shift 4; done; return $c; }; ' +
  'check "$@" || { clean "$@"; exit 1; }; ' +
  'sum() { cksum < "$1" 2>/dev/null; }; ' +
  // removes $1 only when it holds the text whose checksum is $2
  'drop() { if [ "$(sum "$1")" = "$2" ]; then rm -f -- "$1"; else echo "kept $1"; fi; }; ' +
  'pub() { while [ $# -ge 4 ]; do n=$((n+1)); ' +
  'if [ $bad -ne 0 ]; then rm -f -- "$3" ${4:+"$4"}; shift 4; continue; fi; ' +
  'h=$(sum "$3"); eval "s$n=\\$h"; ' +
  'if [ -z "$4" ]; then mv -nT -- "$3" "$2"; if [ -e "$3" ]; then echo "conflict $1"; rm -f -- "$3"; bad=$n; fi; ' +
  'elif ! mv -fT -- "$4" "$1.bak-local-ai"; then rm -f -- "$3" "$4"; bad=$n; ' +
  'elif ! mv --exchange -- "$3" "$2"; then rm -f -- "$3"; bad=$n; ' +
  'elif cmp -s -- "$3" "$1.bak-local-ai"; then rm -f -- "$3"; ' +
  'else echo "conflict $1"; bad=$n; if mv --exchange -- "$3" "$2"; then drop "$3" "$h"; else echo "kept $3"; fi; fi; ' +
  'shift 4; done; }; ' +
  'back() { i=0; while [ $# -ge 4 ] && [ $((i+=1)) -lt $bad ]; do eval "h=\\$s$i"; ' +
  'if [ -n "$4" ]; then ' +
  'if r=$(mktemp -- "$2.XXXXXX") && cp -p -- "$1.bak-local-ai" "$r" && mv --exchange -- "$r" "$2"; then ' +
  'if [ "$(sum "$r")" = "$h" ]; then rm -f -- "$r"; echo "restored $1"; ' +
  'else echo "conflict $1"; if mv --exchange -- "$r" "$2" && cmp -s -- "$r" "$1.bak-local-ai"; then rm -f -- "$r"; else echo "kept $r"; fi; fi; ' +
  'else rm -f -- "$r"; echo "changed $1"; fi; ' +
  'elif [ ! -e "$2" ]; then echo "restored $1"; ' +
  'elif x=$(mktemp -u -- "$2.XXXXXX") && mv -nT -- "$2" "$x" && [ -e "$x" ]; then ' +
  'if [ "$(sum "$x")" = "$h" ]; then rm -f -- "$x"; echo "restored $1"; ' +
  'else echo "conflict $1"; mv -nT -- "$x" "$2"; [ -e "$x" ] && echo "kept $x"; fi; ' +
  'else echo "changed $1"; fi; ' +
  'shift 4; done; }; ' +
  'pub "$@"; [ $bad -eq 0 ] && exit 0; ' +
  'i=0; for a in "$@"; do i=$((i+1)); [ $i -eq $(( (bad-1)*4+1 )) ] && echo "failed $a"; done; ' +
  'back "$@"; exit 1'

/**
 * The parts of what READ_SCRIPT printed, or null when they are not exactly
 * the ones expected behind a well-formed mark, a read failed, or the server
 * listed no model. `thinks`: the server says its model reasons and that the
 * reasoning can be turned off -- RustingStrata lists its effort levels with
 * the model, llama.cpp shows a template that reads `enable_thinking`.
 * @returns {{model: string, thinks: boolean, efforts: string[], ctx: number, file: string, follow: string, fileSum: string, followSum: string}|null}
 */
function splitRead(text) {
  var s = String(text || "")
  var nl = s.indexOf("\n")
  var mark = nl === 32 ? s.slice(0, 32) : ""
  if (!/^[0-9a-f]{32}$/.test(mark)) return null
  var parts = s.slice(33).split("\n" + mark + "\n")
  var status = parts.length === 6 ? parts[5].split("\n") : []
  if (status.length !== 3 || status[0] !== "ok" || !status[1] || !status[2]) return null
  var model = "", thinks = false, efforts = [], ctx = 0, vision = false
  try {
    var first = JSON.parse(parts[0]).data[0]
    model = first.id
    if (first.meta && Array.isArray(first.meta.reasoning_effort)) efforts = first.meta.reasoning_effort.map(String)
    thinks = efforts.length > 0
    ctx = (first.meta && Number(first.meta.n_ctx)) || 0
  } catch (e) {}
  if (typeof model !== "string" || model === "") return null
  try { thinks = thinks || String(JSON.parse(parts[1]).chat_template || "").indexOf("enable_thinking") !== -1 } catch (e2) {}
  // The command line part: a projector that was loaded, not one turned off
  // with "none", is what lets the server take images.
  // shortcut: argv only -- an adopted server that loads a projector without
  // --mmproj still reads as text-only.
  var argv = parts[2].split("\n")
  var at = argv.indexOf("--mmproj")
  if (at !== -1) {
    var proj = String(argv[at + 1] || "").trim().toLowerCase()
    vision = proj !== "" && proj !== "none"
  }
  return { model: model, thinks: thinks, efforts: efforts, ctx: ctx, vision: vision,
           file: parts[3], follow: parts[4], fileSum: status[1], followSum: status[2] }
}

if (typeof module !== "undefined") {
  module.exports = { LIST: LIST, get: get, write: write, follow: follow, probeScript: probeScript,
                     READ_SCRIPT: READ_SCRIPT, STAGE_SCRIPT: STAGE_SCRIPT, PUBLISH_SCRIPT: PUBLISH_SCRIPT, splitRead: splitRead }
}
