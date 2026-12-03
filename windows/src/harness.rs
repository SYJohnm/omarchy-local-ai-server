//! Writing a running server into an agent harness's own configuration, as Harness.js
//! does on Omarchy. Without a router a server is one port and one model, so pointing a
//! harness at it is three facts: the address, the model's name as the server answers to
//! it, and the context it was started with.
//!
//! Only what describes the server is changed. Keys, other providers, comments and
//! everything else in the file stay as they were, which is why the YAML is patched line
//! by line rather than parsed and printed again.

use std::path::PathBuf;

/// What a harness needs to know about the server it is being pointed at.
pub struct Target {
    pub base_url: String,
    pub model: String,
    pub ctx: u32,
    pub port: u16,
    /// The engine's name for a human: what the harness should call this provider.
    pub label: String,
    /// The engine's key: what the provider should be named in the file.
    pub engine: String,
    /// Effort levels the running server lists with its model. pi turns them into
    /// thinking levels sent as `reasoning_effort`.
    pub efforts: Vec<String>,
}

/// pi's thinking levels, in the order its picker shows them. Levels from the server's
/// own list keep their name; the rest are hidden.
const PI_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Copy, PartialEq)]
pub struct Harness {
    pub id: &'static str,
    pub label: &'static str,
    /// Under the home directory.
    pub path: &'static str,
}

pub const ALL: [Harness; 3] = [
    Harness { id: "pi", label: "pi", path: r".pi\agent\models.json" },
    Harness { id: "hermes", label: "Hermes", path: r".hermes\config.yaml" },
    Harness { id: "dsh", label: "dsh", path: r".dsh\profiles\tui\cordis.patch.yml" },
];

pub fn path_of(h: &Harness) -> PathBuf {
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_default()).join(h.path)
}

/// pi can be written from nothing; the other two are only patched where they exist,
/// because a missing file is a harness that is not installed.
pub fn installed(h: &Harness) -> bool {
    h.id == "pi" || path_of(h).exists()
}

/// Read the harness's file, write the server into it, put it back. Returns what changed.
pub fn apply(h: &Harness, t: &Target) -> Result<String, String> {
    let p = path_of(h);
    let text = std::fs::read_to_string(&p).unwrap_or_default();
    if text.is_empty() && h.id != "pi" {
        return Err(format!("{} is not installed", h.label));
    }
    let (out, mut note) = write(h.id, &text, t)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    write_keeping(&p, &out)?;
    // pi keeps a second file whose keys name the provider we may just have renamed.
    if h.id == "pi" {
        let s = p.with_file_name("settings.json");
        let was = std::fs::read_to_string(&s).unwrap_or_default();
        if let Some(fixed) = pi_follow_rename(&text, &out, &was, t) {
            if write_keeping(&s, &fixed).is_ok() {
                note.push_str(", thinking level kept");
            }
        }
    }
    Ok(note)
}

/// Write a harness's file, keeping the one that was there beside it as
/// `<name>.bak-local-ai`, the way the Omarchy widget does: the file is someone else's,
/// and a patch that went wrong must be one copy away from undone.
pub fn write_keeping(p: &std::path::Path, text: &str) -> Result<(), String> {
    if p.exists() {
        let mut bak = p.as_os_str().to_owned();
        bak.push(".bak-local-ai");
        std::fs::copy(p, bak).map_err(|e| format!("could not keep the old file: {e}"))?;
    }
    std::fs::write(p, text).map_err(|e| e.to_string())
}

/// pi keys per-provider settings by `provider/model`, so renaming a provider orphans
/// them: a thinking level someone turned off comes back on under the new name. The
/// setting belongs to the model and not to the engine serving it, so every level and
/// the default provider follow the provider that now holds this server. `None` when
/// nothing moved.
pub fn pi_follow_rename(
    before_json: &str,
    after_json: &str,
    settings_json: &str,
    t: &Target,
) -> Option<String> {
    let before: serde_json::Value = serde_json::from_str(before_json).ok()?;
    let after: serde_json::Value = serde_json::from_str(after_json).ok()?;
    let old = provider_key(&before, &t.base_url)?;
    let key = provider_key(&after, &t.base_url)?;
    if old == key {
        return None;
    }
    let mut settings: serde_json::Value = serde_json::from_str(settings_json).ok()?;
    let mut changed = false;
    if settings["defaultProvider"].as_str() == Some(old.as_str()) {
        settings["defaultProvider"] = serde_json::json!(key);
        changed = true;
    }
    if let Some(levels) = settings.get("modelThinkingLevels").and_then(|v| v.as_object()) {
        let prefix = format!("{old}/");
        let mut kept = serde_json::Map::new();
        for (k, v) in levels {
            let to = match k.strip_prefix(&prefix) {
                Some(rest) => {
                    changed = true;
                    format!("{key}/{rest}")
                }
                None => k.clone(),
            };
            // A level already set under the new name wins over the one moving in.
            if to == *k || !levels.contains_key(&to) {
                kept.insert(to, v.clone());
            }
        }
        settings["modelThinkingLevels"] = serde_json::Value::Object(kept);
    }
    changed.then(|| serde_json::to_string_pretty(&settings).ok().map(|s| s + "\n")).flatten()
}

fn provider_key(data: &serde_json::Value, base_url: &str) -> Option<String> {
    data["providers"]
        .as_object()?
        .iter()
        .find(|(_, v)| same_url(v["baseUrl"].as_str().unwrap_or(""), base_url))
        .map(|(k, _)| k.clone())
}

pub fn write(id: &str, text: &str, t: &Target) -> Result<(String, String), String> {
    match id {
        "pi" => write_pi(text, t),
        "hermes" => write_hermes(text, t),
        "dsh" => write_dsh(text, t),
        _ => Err("unknown harness".into()),
    }
}

fn same_url(a: &str, b: &str) -> bool {
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

/// pi: models.json, one provider a server. The provider already pointing at this address
/// is updated in place - it keeps its key and anything else it carries - and otherwise
/// one is added under `local-<port>`.
fn write_pi(text: &str, t: &Target) -> Result<(String, String), String> {
    let mut data: serde_json::Value = if text.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(text).map_err(|_| "models.json is not valid JSON".to_string())?
    };
    if !data["providers"].is_object() {
        data["providers"] = serde_json::json!({});
    }
    let providers = data["providers"].as_object_mut().unwrap();
    let found = providers
        .iter()
        .find(|(_, v)| same_url(v["baseUrl"].as_str().unwrap_or(""), &t.base_url))
        .map(|(k, _)| k.clone());

    // The provider is named after the engine that answers on the port. Keeping the name
    // a previous engine left behind would have pi offering "llamacpp" for a server that
    // is RustingStrata: the entry is carried over, the wrong name is not.
    let key = match found {
        Some(old) if old == t.engine => old,
        Some(old) => {
            let entry = providers.remove(&old).unwrap_or_default();
            let want = if providers.contains_key(&t.engine) {
                format!("{}-{}", t.engine, t.port)
            } else {
                t.engine.clone()
            };
            providers.insert(want.clone(), entry);
            want
        }
        None if !providers.contains_key(&t.engine) => t.engine.clone(),
        None => format!("{}-{}", t.engine, t.port),
    };

    let entry = providers.entry(key.clone()).or_insert_with(|| {
        serde_json::json!({
            "baseUrl": t.base_url,
            "api": "openai-completions",
            "apiKey": "local",
            "models": [],
        })
    });
    entry["baseUrl"] = serde_json::json!(t.base_url);
    entry["name"] = serde_json::json!(t.label);

    // Keep whatever the model entry already carried (reasoning, costs, input kinds).
    let mut m = entry["models"][0].clone();
    if !m.is_object() {
        m = serde_json::json!({
            "reasoning": false,
            "input": ["text"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
        });
    }
    m["id"] = serde_json::json!(t.model);
    m["name"] = serde_json::json!(t.model);
    let ctx = if t.ctx > 0 {
        t.ctx as u64
    } else {
        m["contextWindow"].as_u64().unwrap_or(8192)
    };
    m["contextWindow"] = serde_json::json!(ctx);
    let max = m["maxTokens"].as_u64().unwrap_or(8192).min(ctx);
    m["maxTokens"] = serde_json::json!(max);
    // A server that lists its effort levels (RustingStrata) gets them as pi's
    // thinking levels, sent as reasoning_effort; pi cannot guess that from a local URL.
    // Otherwise the model's reasoning settings are left as they are.
    if !t.efforts.is_empty() {
        m["reasoning"] = serde_json::json!(true);
        let mut levels = serde_json::Map::new();
        for l in PI_LEVELS {
            levels.insert(
                l.to_string(),
                if t.efforts.iter().any(|e| e == l) {
                    serde_json::json!(l)
                } else {
                    serde_json::Value::Null
                },
            );
        }
        m["thinkingLevelMap"] = serde_json::Value::Object(levels);
        if !m["compat"].is_object() {
            m["compat"] = serde_json::json!({});
        }
        m["compat"]["thinkingFormat"] = serde_json::json!("openai");
        m["compat"]["supportsReasoningEffort"] = serde_json::json!(true);
    }
    // One server, one model: a list left from a router would offer names it cannot serve.
    entry["models"] = serde_json::json!([m]);

    let out = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())? + "\n";
    Ok((out, format!("provider {key}")))
}

/// Set `key: value` among the lines of a block sharing `indent`, between `from` and `to`;
/// add it right after `from` when the block has no such key. Returns the lines added.
fn set_yaml_key(
    lines: &mut Vec<String>,
    from: usize,
    to: usize,
    indent: &str,
    key: &str,
    value: &str,
) -> usize {
    let head = format!("{indent}{key}:");
    for line in lines.iter_mut().take(to).skip(from + 1) {
        if line.starts_with(&head) {
            *line = format!("{indent}{key}: {value}");
            return 0;
        }
    }
    lines.insert(from + 1, format!("{indent}{key}: {value}"));
    1
}

/// Hermes: config.yaml has one model, under the top-level `model:` key.
fn write_hermes(text: &str, t: &Target) -> Result<(String, String), String> {
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    let from = lines
        .iter()
        .position(|l| l.trim_end() == "model:")
        .ok_or("no model: block in config.yaml")?;
    let mut to = lines
        .iter()
        .enumerate()
        .skip(from + 1)
        .find(|(_, l)| !l.is_empty() && !l.starts_with(char::is_whitespace))
        .map(|(i, _)| i)
        .unwrap_or(lines.len());

    let mut set = vec![
        ("default", t.model.clone()),
        ("provider", "custom".to_string()),
        ("base_url", t.base_url.clone()),
    ];
    if t.ctx > 0 {
        set.push(("context_length", t.ctx.to_string()));
    }
    for (k, v) in set {
        to += set_yaml_key(&mut lines, from, to, "  ", k, &v);
    }
    Ok((lines.join("\n"), "model.default".into()))
}

/// dsh: the `- id: llamacpp` entry of the profile's patch layer.
fn write_dsh(text: &str, t: &Target) -> Result<(String, String), String> {
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    let from = lines
        .iter()
        .position(|l| l.trim_end() == "- id: llamacpp")
        .ok_or("no \"- id: llamacpp\" entry in cordis.patch.yml")?;
    let mut to = lines
        .iter()
        .enumerate()
        .skip(from + 1)
        .find(|(_, l)| l.starts_with("- "))
        .map(|(i, _)| i)
        .unwrap_or(lines.len());

    let config = match lines
        .iter()
        .enumerate()
        .take(to)
        .skip(from + 1)
        .find(|(_, l)| l.trim_end() == "  config:")
        .map(|(i, _)| i)
    {
        Some(i) => i,
        None => {
            lines.insert(from + 1, "  config:".into());
            to += 1;
            from + 1
        }
    };
    to += set_yaml_key(&mut lines, config, to, "    ", "baseURL", &t.base_url);
    set_yaml_key(&mut lines, config, to, "    ", "model", &t.model);
    Ok((lines.join("\n"), "entry llamacpp".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            base_url: "http://127.0.0.1:8080/v1".into(),
            model: "Qwen3.6-35B-A3B-Uncensored".into(),
            ctx: 100000,
            port: 8080,
            label: "RustingStrata (local)".into(),
            engine: "rustingstrata".into(),
            efforts: Vec::new(),
        }
    }

    #[test]
    fn the_file_that_was_there_is_kept_beside_the_new_one() {
        let dir = std::env::temp_dir().join(format!("lais-bak-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("models.json");
        // nothing there yet: nothing to keep, and no empty backup either
        write_keeping(&p, "one").unwrap();
        assert!(!dir.join("models.json.bak-local-ai").exists());
        write_keeping(&p, "two").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        assert_eq!(std::fs::read_to_string(dir.join("models.json.bak-local-ai")).unwrap(), "one");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_thinking_level_follows_the_model_when_the_provider_is_renamed() {
        let before = r#"{"providers":{"llamacpp":{"baseUrl":"http://127.0.0.1:8080/v1"}}}"#;
        let after = r#"{"providers":{"rustingstrata":{"baseUrl":"http://127.0.0.1:8080/v1"}}}"#;
        let settings = r#"{"steeringMode":"all","defaultProvider":"llamacpp","modelThinkingLevels":{
            "llamacpp/Qwen3.6-35B-A3B-Uncensored":"off","rustingstrata/n":"high","openai/gpt-x":"high"}}"#;

        let out = pi_follow_rename(before, after, settings, &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let levels = &v["modelThinkingLevels"];
        assert_eq!(levels["rustingstrata/Qwen3.6-35B-A3B-Uncensored"], "off");
        // the orphan is gone, a new-name level wins, another model's is untouched
        assert!(levels.get("llamacpp/Qwen3.6-35B-A3B-Uncensored").is_none());
        assert_eq!(levels["rustingstrata/n"], "high");
        assert_eq!(levels["openai/gpt-x"], "high");
        assert_eq!(v["defaultProvider"], "rustingstrata");
        assert_eq!(v["steeringMode"], "all");

        // nothing to do when the provider still has its name, and no setting at all
        assert!(pi_follow_rename(after, after, &out, &target()).is_none());
        assert!(pi_follow_rename(before, after, r#"{"modelThinkingLevels":{}}"#, &target()).is_none());
        assert!(pi_follow_rename(before, after, "{}", &target()).is_none());
        assert!(pi_follow_rename(before, after, "", &target()).is_none());
    }

    #[test]
    fn pi_reuses_the_provider_on_that_address_under_the_running_engines_name() {
        let before = r#"{
  "providers": {
    "llamacpp": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [{ "id": "old", "name": "old", "reasoning": true, "contextWindow": 65536, "maxTokens": 8192 }]
    },
    "openai": { "baseUrl": "https://api.openai.com/v1", "models": [] }
  }
}"#;
        let (out, note) = write("pi", before, &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        // the entry is carried over, but it is no longer called llamacpp: the engine
        // answering on that port is RustingStrata
        assert_eq!(note, "provider rustingstrata");
        assert!(v["providers"]["llamacpp"].is_null());
        assert_eq!(v["providers"].as_object().unwrap().len(), 2);
        let m = &v["providers"]["rustingstrata"]["models"][0];
        assert_eq!(m["id"], "Qwen3.6-35B-A3B-Uncensored");
        assert_eq!(m["contextWindow"], 100000);
        // what the entry already carried survives
        assert_eq!(m["reasoning"], true);
        // and nobody else is touched
        assert_eq!(v["providers"]["openai"]["baseUrl"], "https://api.openai.com/v1");
    }

    /// RustingStrata lists its effort levels with the model; pi sends the chosen one as
    /// `reasoning_effort`, and cannot guess that format from a 127.0.0.1 URL. Levels the
    /// server does not list are hidden. Without a list the entry is left as it carries.
    #[test]
    fn pi_takes_its_thinking_levels_from_the_servers_efforts() {
        let mut t = target();
        t.efforts = ["off", "low", "high", "xhigh"].iter().map(|s| s.to_string()).collect();
        let (out, _) = write("pi", "", &t).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let m = &v["providers"]["rustingstrata"]["models"][0];
        assert_eq!(m["reasoning"], true);
        assert_eq!(
            m["thinkingLevelMap"],
            serde_json::json!({
                "off": "off", "minimal": null, "low": "low", "medium": null,
                "high": "high", "xhigh": "xhigh", "max": null
            })
        );
        assert_eq!(m["compat"]["thinkingFormat"], "openai");
        assert_eq!(m["compat"]["supportsReasoningEffort"], true);

        // a compat block already chosen by hand keeps its other keys
        let mine = r#"{ "providers": { "rustingstrata": {
            "baseUrl": "http://127.0.0.1:8080/v1",
            "models": [{ "id": "old", "compat": { "foo": 1 } }] } } }"#;
        let (out, _) = write("pi", mine, &t).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let c = &v["providers"]["rustingstrata"]["models"][0]["compat"];
        assert_eq!(c["foo"], 1);
        assert_eq!(c["thinkingFormat"], "openai");

        // no effort list: nothing is forced, and what the entry carried stays
        let (out, _) = write("pi", "", &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let m = &v["providers"]["rustingstrata"]["models"][0];
        assert_eq!(m["reasoning"], false);
        assert!(m["compat"].is_null());
        let kept = r#"{ "providers": { "rustingstrata": {
            "baseUrl": "http://127.0.0.1:8080/v1",
            "models": [{ "id": "old", "reasoning": true, "compat": { "thinkingFormat": "qwen" } }] } } }"#;
        let (out, _) = write("pi", kept, &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let m = &v["providers"]["rustingstrata"]["models"][0];
        assert_eq!(m["reasoning"], true);
        assert_eq!(m["compat"]["thinkingFormat"], "qwen");
    }

    #[test]
    fn pi_adds_a_provider_when_no_file_exists_yet() {
        let (out, note) = write("pi", "", &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(note, "provider rustingstrata");
        assert_eq!(v["providers"]["rustingstrata"]["api"], "openai-completions");
        assert_eq!(v["providers"]["rustingstrata"]["name"], "RustingStrata (local)");
        assert_eq!(v["providers"]["rustingstrata"]["models"][0]["maxTokens"], 8192);
        assert!(write("pi", "{ not json", &target()).is_err());
    }

    #[test]
    fn pi_keeps_another_engines_provider_out_of_the_way() {
        // a provider already called rustingstrata, but pointing somewhere else
        let before = r#"{"providers":{"rustingstrata":{"baseUrl":"http://127.0.0.1:9000/v1","models":[]}}}"#;
        let (out, note) = write("pi", before, &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(note, "provider rustingstrata-8080");
        assert_eq!(v["providers"]["rustingstrata"]["baseUrl"], "http://127.0.0.1:9000/v1");
        assert_eq!(v["providers"]["rustingstrata-8080"]["baseUrl"], "http://127.0.0.1:8080/v1");
    }

    #[test]
    fn hermes_sets_the_keys_of_its_model_block_and_leaves_the_rest() {
        let before = "ui:\n  theme: dark\nmodel:\n  default: old\n  provider: openai\nlogging:\n  level: info\n";
        let (out, _) = write("hermes", before, &target()).unwrap();
        assert!(out.contains("  default: Qwen3.6-35B-A3B-Uncensored"));
        assert!(out.contains("  provider: custom"));
        assert!(out.contains("  base_url: http://127.0.0.1:8080/v1"));
        assert!(out.contains("  context_length: 100000"));
        // the neighbouring blocks are untouched
        assert!(out.contains("  theme: dark") && out.contains("  level: info"));
        assert!(write("hermes", "ui:\n  theme: dark\n", &target()).is_err());
    }

    #[test]
    fn dsh_patches_the_llamacpp_entry_and_makes_its_config_block_if_missing() {
        let before = "- id: other\n  config:\n    model: x\n- id: llamacpp\n  enabled: true\n";
        let (out, _) = write("dsh", before, &target()).unwrap();
        assert!(out.contains("  config:\n    model: Qwen3.6-35B-A3B-Uncensored")
            || out.contains("    model: Qwen3.6-35B-A3B-Uncensored"));
        assert!(out.contains("    baseURL: http://127.0.0.1:8080/v1"));
        // the other entry keeps its own model
        assert!(out.contains("- id: other\n  config:\n    model: x"));
        assert!(write("dsh", "- id: other\n", &target()).is_err());
    }
}
