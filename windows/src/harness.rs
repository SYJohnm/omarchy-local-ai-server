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
}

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
    std::fs::write(&p, &out).map_err(|e| e.to_string())?;
    // pi keeps a second file whose keys name the provider we may just have renamed.
    if h.id == "pi" {
        let s = p.with_file_name("settings.json");
        let was = std::fs::read_to_string(&s).unwrap_or_default();
        if let Some(fixed) = pi_follow_rename(&out, &was, t) {
            if std::fs::write(&s, fixed).is_ok() {
                note.push_str(", thinking level kept");
            }
        }
    }
    Ok(note)
}

/// pi keys its per-model settings by `provider/model`, so renaming a provider orphans
/// them: a thinking level someone turned off comes back on under the new name. The
/// setting belongs to the model and not to the engine serving it, so it follows the
/// provider that now holds this server. `None` when there is nothing to move.
pub fn pi_follow_rename(models_json: &str, settings_json: &str, t: &Target) -> Option<String> {
    let models: serde_json::Value = serde_json::from_str(models_json).ok()?;
    let provider = models["providers"]
        .as_object()?
        .iter()
        .find(|(_, v)| same_url(v["baseUrl"].as_str().unwrap_or(""), &t.base_url))
        .map(|(k, _)| k.clone())?;

    let mut settings: serde_json::Value = serde_json::from_str(settings_json).ok()?;
    let levels = settings.get("modelThinkingLevels")?.as_object()?.clone();
    let want = format!("{provider}/{}", t.model);
    let mine: Vec<&String> = levels.keys().filter(|k| k.ends_with(&format!("/{}", t.model))).collect();
    if mine.is_empty() || (mine.len() == 1 && *mine[0] == want) {
        return None;
    }
    // The one already under the right name wins; otherwise whatever another engine left.
    let level = levels.get(&want).or_else(|| levels.get(mine[0]))?.clone();
    let kept: serde_json::Map<String, serde_json::Value> = levels
        .into_iter()
        .filter(|(k, _)| !k.ends_with(&format!("/{}", t.model)))
        .chain([(want, level)])
        .collect();
    settings["modelThinkingLevels"] = serde_json::Value::Object(kept);
    Some(serde_json::to_string_pretty(&settings).ok()? + "\n")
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
        }
    }

    #[test]
    fn a_thinking_level_follows_the_model_when_the_provider_is_renamed() {
        let models = r#"{"providers":{"rustingstrata":{"baseUrl":"http://127.0.0.1:8080/v1"}}}"#;
        let settings = r#"{"steeringMode":"all","modelThinkingLevels":{
            "llamacpp/Qwen3.6-35B-A3B-Uncensored":"off","openai/gpt-x":"high"}}"#;

        let out = pi_follow_rename(models, settings, &target()).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        let levels = &v["modelThinkingLevels"];
        assert_eq!(levels["rustingstrata/Qwen3.6-35B-A3B-Uncensored"], "off");
        // the orphan is gone, another model's setting is untouched, the rest of the file too
        assert!(levels.get("llamacpp/Qwen3.6-35B-A3B-Uncensored").is_none());
        assert_eq!(levels["openai/gpt-x"], "high");
        assert_eq!(v["steeringMode"], "all");

        // nothing to do once it is right, and nothing to do with no setting at all
        assert!(pi_follow_rename(models, &out, &target()).is_none());
        assert!(pi_follow_rename(models, r#"{"modelThinkingLevels":{}}"#, &target()).is_none());
        assert!(pi_follow_rename(models, "{}", &target()).is_none());
        assert!(pi_follow_rename(models, "", &target()).is_none());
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
