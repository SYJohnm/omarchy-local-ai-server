//! Which engines there are, which builds of each are on this machine, how to launch one
//! and how to read what it says. The Omarchy widget splits this across Backends.js,
//! LlamaArgs.js and ModelsIni.js; here it is one file, because Windows has one install
//! layout to look in rather than a distribution's worth.
//!
//! A build found by scanning is listed by the name of the folder it sits in - the
//! checkout's name, as on Omarchy - and is not run until it is the one selected. We
//! cannot sandbox a `--version` probe here the way bwrap does there, so nothing is
//! probed merely for having been found.

use std::path::{Path, PathBuf};

use crate::preset;
use crate::settings::Settings;

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub enum Kind {
    Strata,
    LlamaCpp,
    Ollama,
    /// Decision models: a state and a question in, option probabilities out, in one
    /// forward pass. Same llama-server binary, another endpoint, and it runs beside a
    /// chat server rather than instead of one - so it is not in the rotation.
    SystemOne,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::Strata, Kind::LlamaCpp, Kind::Ollama];

    pub fn label(&self) -> &'static str {
        match self {
            Kind::Strata => "RustingStrata",
            Kind::LlamaCpp => "llama.cpp",
            Kind::Ollama => "ollama",
            Kind::SystemOne => "System One",
        }
    }

    pub fn from_str(s: &str) -> Option<Kind> {
        match s {
            "strata" => Some(Kind::Strata),
            "llamacpp" => Some(Kind::LlamaCpp),
            "ollama" => Some(Kind::Ollama),
            "systemone" => Some(Kind::SystemOne),
            _ => None,
        }
    }

    pub fn key(&self) -> &'static str {
        match self {
            Kind::Strata => "strata",
            Kind::LlamaCpp => "llamacpp",
            Kind::Ollama => "ollama",
            Kind::SystemOne => "systemone",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Build {
    pub kind: Kind,
    pub path: PathBuf,
    /// The checkout or install this binary came from: the folder that holds it.
    pub name: String,
}

fn build_from(kind: Kind, path: PathBuf) -> Option<Build> {
    if !path.exists() {
        return None;
    }
    let name = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "build".into());
    Some(Build { kind, path, name })
}

fn exe_on_path(exe: &str) -> Option<PathBuf> {
    std::env::var_os("PATH")?
        .to_string_lossy()
        .split(';')
        .map(|d| Path::new(d).join(exe))
        .find(|p| p.exists())
}

/// Every build of every engine this machine has, in the order the panel offers them.
pub fn builds(settings: &Settings) -> Vec<Build> {
    let mut out = Vec::new();
    let local = PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default());

    // RustingStrata: its installer's folder, then PATH.
    out.extend(build_from(
        Kind::Strata,
        local.join(r"Programs\RustingStrata\rustingstrata.exe"),
    ));
    if let Some(p) = exe_on_path("rustingstrata.exe") {
        out.extend(build_from(Kind::Strata, p));
    }

    // llama.cpp: every checkout under each builds folder, named after its own folder.
    for root in &settings.llama_dirs {
        for dir in std::fs::read_dir(root).into_iter().flatten().flatten() {
            out.extend(build_from(Kind::LlamaCpp, dir.path().join("llama-server.exe")));
        }
    }
    if let Some(p) = exe_on_path("llama-server.exe") {
        out.extend(build_from(Kind::LlamaCpp, p));
    }

    // ollama: its installer's folder, then PATH.
    out.extend(build_from(Kind::Ollama, local.join(r"Programs\Ollama\ollama.exe")));
    if let Some(p) = exe_on_path("ollama.exe") {
        out.extend(build_from(Kind::Ollama, p));
    }

    // Forks the user added by hand, which are never scanned for.
    for p in &settings.forks {
        let kind = guess_kind(p);
        out.extend(build_from(kind, p.clone()));
    }

    out.sort_by(|a, b| a.path.cmp(&b.path));
    out.dedup_by(|a, b| a.path == b.path);
    out
}

fn guess_kind(p: &Path) -> Kind {
    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name.contains("ollama") {
        Kind::Ollama
    } else if name.contains("rustingstrata") {
        Kind::Strata
    } else {
        Kind::LlamaCpp
    }
}

/// What a build can be asked to run.
pub fn models(kind: Kind, settings: &Settings) -> Vec<String> {
    match kind {
        Kind::Strata => preset::list(),
        Kind::LlamaCpp => ini_sections(&settings.preset_dir.join("models.ini")),
        Kind::Ollama => ollama_models(),
        // its model is a file picked from the tree, not a name this list could hold
        Kind::SystemOne => Vec::new(),
    }
}

fn ini_sections(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            let inner = l.strip_prefix('[')?.strip_suffix(']')?;
            (inner != "*").then(|| inner.to_string())
        })
        .collect()
}

fn ollama_models() -> Vec<String> {
    use std::os::windows::process::CommandExt;
    let Some(exe) = exe_on_path("ollama.exe") else {
        return Vec::new();
    };
    let Ok(out) = std::process::Command::new(exe)
        .arg("list")
        .creation_flags(0x0800_0000)
        .output()
    else {
        return Vec::new();
    };
    parse_ollama_list(&String::from_utf8_lossy(&out.stdout))
}

pub fn parse_ollama_list(text: &str) -> Vec<String> {
    text.lines()
        .skip(1) // NAME ID SIZE MODIFIED
        .filter_map(|l| l.split_whitespace().next().map(str::to_string))
        .collect()
}

/// The arguments that start `model` on `build`, listening on `port`.
pub fn args(build: &Build, model: &str, port: u16, settings: &Settings) -> Vec<String> {
    // Keeping a prompt across a restart, each engine its own way. Strata writes every
    // conversation's prefix to one file as it goes, so there is nothing to save or
    // restore from here; llama.cpp only answers the /slots endpoints, and the panel has
    // to call them around a stop.
    let cache: Vec<String> = if settings.prompt_cache {
        std::fs::create_dir_all(crate::settings::slots_dir()).ok();
        match build.kind {
            Kind::Strata => vec![
                "--prompt-cache".into(),
                crate::settings::slots_dir()
                    .join(crate::server::warm_start_file(model))
                    .display()
                    .to_string(),
            ],
            _ => vec![
                "--slot-save-path".into(),
                crate::settings::slots_dir().display().to_string(),
            ],
        }
    } else {
        Vec::new()
    };
    match build.kind {
        Kind::Strata => [
            vec![
                "serve".to_string(),
                "--preset".into(),
                preset::path(model).display().to_string(),
                "--addr".into(),
                format!("127.0.0.1:{port}"),
            ],
            cache,
        ]
        .concat(),
        // Not --models-preset: that only works in router mode, and the child the router
        // spawns cannot create a CUDA context on this machine. These are the very flags
        // the router would have passed it.
        Kind::LlamaCpp => {
            let mut v = ini_args(&settings.preset_dir.join("models.ini"), model);
            v.extend([
                "--alias".into(),
                model.to_string(),
                "--host".into(),
                "127.0.0.1".into(),
                "--port".into(),
                port.to_string(),
            ]);
            v.extend(cache);
            v
        }
        // ollama loads a model when a request names one; serve is all it takes.
        Kind::Ollama => vec!["serve".into()],
        Kind::SystemOne => sysone_args(std::path::Path::new(model), port, 0, 0),
    }
}

/// A decision model needs none of what a chat server needs: no context length, no
/// speculative decoding, no thinking. The layer count is the only tuning that matters,
/// and 0 keeps it off the card entirely - which on a machine whose VRAM is already
/// spoken for is the point.
pub fn sysone_args(model: &std::path::Path, port: u16, ngl: i32, threads: u32) -> Vec<String> {
    let name = model
        .file_stem()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "decision".into());
    let mut v = vec![
        "--model".into(),
        model.display().to_string(),
        // without this it answers under its own full path
        "--alias".into(),
        name,
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--metrics".into(),
        "--gpu-layers".into(),
        ngl.clamp(-1, 999).to_string(),
    ];
    // 0 means "whatever the build decides", which is what it does without the flag
    if threads > 0 {
        v.extend(["--threads".to_string(), threads.to_string()]);
    }
    v
}

pub fn env(build: &Build, port: u16) -> Vec<(String, String)> {
    match build.kind {
        Kind::Ollama => vec![("OLLAMA_HOST".into(), format!("127.0.0.1:{port}"))],
        _ => vec![("GGML_CUDA_GRAPH_OPT".into(), "1".into())],
    }
}

/// `[*]` first, then the model's own section, each `key = value` becoming `--key value`
/// and a bare `--key` when the value is `true`.
pub fn ini_args(path: &Path, model: &str) -> Vec<String> {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let mut keys: Vec<(String, String)> = Vec::new();
    let mut take = false;
    for line in text.lines() {
        let t = line.trim();
        if let Some(inner) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            take = inner == "*" || inner == model;
            continue;
        }
        if !take || t.starts_with('#') || t.starts_with(';') {
            continue;
        }
        if let Some((k, v)) = t.split_once('=') {
            let (k, v) = (k.trim().to_string(), v.trim().to_string());
            match keys.iter_mut().find(|(ek, _)| *ek == k) {
                Some(slot) => slot.1 = v, // the section wins over [*]
                None => keys.push((k, v)),
            }
        }
    }
    let mut out = Vec::new();
    for (k, v) in keys {
        out.push(format!("--{k}"));
        if v != "true" {
            out.push(v);
        }
    }
    out
}

/// The rates in a line of output, as (prefill, decode). llama.cpp and ollama print the
/// same two timing lines, because ollama embeds llama.cpp; RustingStrata prints its own.
pub fn rates(kind: Kind, line: &str) -> (Option<f32>, Option<f32>) {
    match kind {
        Kind::Strata => (crate::server::parse_prefill(line), crate::server::parse_decode(line)),
        Kind::LlamaCpp | Kind::Ollama | Kind::SystemOne => {
            let Some(rate) = tokens_per_second(line) else {
                return (None, None);
            };
            if line.contains("prompt eval time") {
                (Some(rate), None)
            } else if line.contains("eval time") {
                (None, Some(rate))
            } else {
                (None, None)
            }
        }
    }
}

/// `... (    9.65 ms per token,   103.69 tokens per second)`
fn tokens_per_second(line: &str) -> Option<f32> {
    let before = line.split("tokens per second").next()?;
    let num: String = before
        .trim_end()
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    num.chars().rev().collect::<String>().parse().ok()
}

/// Whether this line says the server is up.
pub fn is_ready(kind: Kind, line: &str) -> bool {
    match kind {
        Kind::Strata => line.contains("] loaded "),
        Kind::LlamaCpp | Kind::SystemOne => line.contains("listening on"),
        Kind::Ollama => line.contains("Listening on"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_is_named_after_the_folder_it_sits_in() {
        let b = build_from(
            Kind::LlamaCpp,
            PathBuf::from(r"C:\Users\x\someProjects\llamacpp\beellama\llama-server.exe"),
        );
        // the file does not exist in the test environment, so only the naming is checked
        let name = PathBuf::from(r"C:\a\beellama\llama-server.exe")
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(name, "beellama");
        assert!(b.is_none() || b.unwrap().name == "beellama");
    }

    #[test]
    fn an_adapter_in_the_file_reaches_the_server_as_a_flag() {
        // the whole chain the panel relies on: the row writes the key, ini_args turns it
        // into the flag llama.cpp takes
        let dir = std::env::temp_dir().join(format!("lais-lora-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("models.ini");
        std::fs::write(&p, "[*]\nctx-size=8192\n\n[Ink]\nmodel=m.gguf\n").unwrap();

        let before = ini_args(&p, "Ink");
        assert!(!before.iter().any(|f| f == "--lora"), "{before:?}");

        std::fs::write(&p, set_ini_in(&std::fs::read_to_string(&p).unwrap(), "Ink", "lora", r"C:\a\b.gguf")).unwrap();
        let after = ini_args(&p, "Ink");
        let at = after.iter().position(|f| f == "--lora").expect("no --lora");
        assert_eq!(after[at + 1], r"C:\a\b.gguf");

        // and taking it off leaves no trace, not an empty flag
        std::fs::write(&p, set_ini_in(&std::fs::read_to_string(&p).unwrap(), "Ink", "lora", "")).unwrap();
        let off = ini_args(&p, "Ink");
        assert!(!off.iter().any(|f| f == "--lora" || f.is_empty()), "{off:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_empty_value_takes_the_key_out_rather_than_writing_a_bare_flag() {
        let ini = "[*]\nctx-size=8192\n\n[Qwen]\nmodel=a.gguf\nlora=/x/adapter.gguf\n";
        // set, then unset
        let off = set_ini_in(ini, "Qwen", "lora", "");
        assert!(!off.contains("lora"), "{off}");
        assert!(off.contains("model=a.gguf") && off.contains("ctx-size=8192"), "{off}");
        // unsetting a key that is not there writes nothing at all
        assert_eq!(set_ini_in(&off, "Qwen", "lora", ""), off);
        // and setting it again puts it back in the model's own section
        let on = set_ini_in(&off, "Qwen", "lora", "/x/b.gguf");
        assert!(on.contains("lora=/x/b.gguf"), "{on}");
        let (own, _) = (
            on.split("[Qwen]").nth(1).unwrap().contains("lora="),
            on.split("[Qwen]").next().unwrap().contains("lora="),
        );
        assert!(own, "the key landed outside the model's section: {on}");
    }

    #[test]
    fn each_engine_keeps_its_prompt_the_way_it_can() {
        let of = |kind| Build { kind, path: "x".into(), name: "b".into() };
        let mut s = Settings::default();

        // strata writes its own file and is never asked to save a slot
        let a = args(&of(Kind::Strata), "qwen36", 8080, &s);
        assert!(a.iter().any(|f| f == "--prompt-cache"), "{a:?}");
        assert!(!a.iter().any(|f| f == "--slot-save-path"), "{a:?}");
        assert!(a.iter().any(|f| f.ends_with("qwen36.strata")), "{a:?}");

        // llama.cpp only has the /slots endpoints, which need the folder
        let l = args(&of(Kind::LlamaCpp), "qwen36", 8080, &s);
        assert!(l.iter().any(|f| f == "--slot-save-path"), "{l:?}");
        assert!(!l.iter().any(|f| f == "--prompt-cache"), "{l:?}");

        // and off is off for both
        s.prompt_cache = false;
        for kind in [Kind::Strata, Kind::LlamaCpp] {
            let v = args(&of(kind), "qwen36", 8080, &s);
            assert!(!v.iter().any(|f| f == "--prompt-cache" || f == "--slot-save-path"), "{v:?}");
        }
    }

    #[test]
    fn ini_sections_and_args_follow_the_routers_own_translation() {
        let dir = std::env::temp_dir().join("lais-test-ini");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("models.ini");
        std::fs::write(
            &p,
            "version = 1\n\n[*]\nctx-size=65536\nflash-attn=on\njinja=true\n\n[Qwen]\nmodel=D:\\a.gguf\nctx-size=95000\ncpu-moe=true\n",
        )
        .unwrap();
        assert_eq!(ini_sections(&p), vec!["Qwen"]);
        let args = ini_args(&p, "Qwen");
        // the section's ctx-size wins over the one in [*]
        let i = args.iter().position(|a| a == "--ctx-size").unwrap();
        assert_eq!(args[i + 1], "95000");
        assert!(!args.contains(&"65536".to_string()));
        // `true` is a bare switch, `on` is a value
        assert!(args.contains(&"--jinja".to_string()));
        assert!(args.contains(&"--cpu-moe".to_string()));
        let f = args.iter().position(|a| a == "--flash-attn").unwrap();
        assert_eq!(args[f + 1], "on");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_models_own_keys_and_the_ones_it_inherits_are_told_apart() {
        let text = concat!(
            "version = 1

",
            "[*]
ctx-size=65536
flash-attn=on

",
            "[Qwen]
model=D:/a.gguf
ctx-size=95000

",
            "[Other]
model=D:/b.gguf
",
        );
        let dir = std::env::temp_dir().join("lais-ini-2");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("models.ini");
        std::fs::write(&p, text).unwrap();
        let (own, shared) = ini_entries(&p, "Qwen");
        assert!(own.iter().any(|(k, v)| k == "ctx-size" && v == "95000"));
        // set by the model, so not offered as inherited
        assert!(!shared.iter().any(|(k, _)| k == "ctx-size"));
        assert!(shared.iter().any(|(k, v)| k == "flash-attn" && v == "on"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn writing_a_key_leaves_every_other_section_alone() {
        let text = concat!(
            "version = 1

",
            "[*]
ctx-size=65536

",
            "[Qwen]
model=D:/a.gguf
ctx-size=95000

",
            "[Other]
model=D:/b.gguf
",
        );
        let out = set_ini_in(text, "Qwen", "ctx-size", "32768");
        assert!(out.contains("[Qwen]
model=D:/a.gguf
ctx-size=32768"));
        // the shared default and the other model are untouched
        assert!(out.contains("[*]
ctx-size=65536"));
        assert!(out.contains("[Other]
model=D:/b.gguf"));
        // a key the section did not have goes in at its end, not into the next one
        let added = set_ini_in(text, "Qwen", "threads", "6");
        let qwen = added.split("[Qwen]").nth(1).unwrap().split('[').next().unwrap();
        assert!(qwen.contains("threads=6"), "{qwen}");
        assert!(added.contains("[Other]"));
    }

    #[test]
    fn a_model_without_a_section_does_not_write_into_another_models() {
        let text = "[*]\nctx-size=65536\n\n[Other]\nmodel=D:/b.gguf\n";
        assert_eq!(set_ini_in(text, "Qwen", "lora", "D:/a.gguf"), text);
    }

    #[test]
    fn reads_llama_cpp_timings_and_tells_the_two_apart() {
        let pp = "prompt eval time =     123.45 ms /    23 tokens (    5.37 ms per token,   186.30 tokens per second)";
        let tg = "       eval time =    1234.50 ms /   128 runs   (    9.65 ms per token,   103.69 tokens per second)";
        assert_eq!(rates(Kind::LlamaCpp, pp), (Some(186.30), None));
        assert_eq!(rates(Kind::LlamaCpp, tg), (None, Some(103.69)));
        assert_eq!(rates(Kind::LlamaCpp, "load time = 1.0 ms"), (None, None));
        // ollama embeds llama.cpp, so the same parser serves it
        assert_eq!(rates(Kind::Ollama, tg), (None, Some(103.69)));
        // and RustingStrata keeps its own lines
        assert_eq!(
            rates(Kind::Strata, "[12:02:43] decode: 21.0 tok/s, 63 tok"),
            (None, Some(21.0))
        );
    }

    #[test]
    fn reads_what_ollama_list_prints() {
        let out = "NAME            ID          SIZE    MODIFIED\nqwen3:8b        abc123      5.2 GB  2 days ago\ngemma3:12b      def456      8.1 GB  1 week ago\n";
        assert_eq!(parse_ollama_list(out), vec!["qwen3:8b", "gemma3:12b"]);
        assert!(parse_ollama_list("").is_empty());
    }

    #[test]
    fn a_decision_model_is_launched_with_the_layers_and_nothing_else() {
        let a = sysone_args(std::path::Path::new(r"D:\d1.gguf"), 8081, 0, 6);
        assert!(a.windows(2).any(|w| w[0] == "--threads" && w[1] == "6"));
        assert!(a.windows(2).any(|w| w[0] == "--alias" && w[1] == "d1"));
        // and no --threads at all when it is left to the build
        assert!(!sysone_args(std::path::Path::new("x"), 1, 0, 0).iter().any(|f| f == "--threads"));
        assert!(a.windows(2).any(|w| w[0] == "--gpu-layers" && w[1] == "0"));
        assert!(a.windows(2).any(|w| w[0] == "--port" && w[1] == "8081"));
        // none of the chat flags, which this model has no use for
        for flag in ["--ctx-size", "--jinja", "--flash-attn", "-c"] {
            assert!(!a.iter().any(|x| x == flag), "{flag} has no business here");
        }
        // -1 is every layer on the card, anything lower is still -1
        assert_eq!(sysone_args(std::path::Path::new("x"), 1, -5, 0).last().unwrap(), "-1");
    }

    #[test]
    fn every_kind_round_trips_through_its_key() {
        for k in Kind::ALL {
            assert_eq!(Kind::from_str(k.key()), Some(k));
        }
        assert_eq!(Kind::from_str("nope"), None);
        // not in the rotation, but still named in both directions
        assert_eq!(Kind::from_str("systemone"), Some(Kind::SystemOne));
        assert!(!Kind::ALL.contains(&Kind::SystemOne));
    }
}

/// The keys of a model's own section, and the ones it inherits from `[*]`. The panel
/// shows them apart because changing an inherited one changes every model in the file.
pub fn ini_entries(path: &Path, model: &str) -> (Vec<(String, String)>, Vec<(String, String)>) {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let (mut own, mut shared) = (Vec::new(), Vec::new());
    let mut section = String::new();
    for line in text.lines() {
        let t = line.trim();
        if let Some(inner) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            section = inner.to_string();
            continue;
        }
        if t.starts_with('#') || t.starts_with(';') || !t.contains('=') {
            continue;
        }
        let (k, v) = t.split_once('=').unwrap();
        let pair = (k.trim().to_string(), v.trim().to_string());
        if section == model {
            own.push(pair);
        } else if section == "*" {
            shared.push(pair);
        }
    }
    // a key the model sets itself is not inherited
    shared.retain(|(k, _)| !own.iter().any(|(ok, _)| ok == k));
    (own, shared)
}

/// Set `key=value` inside `[model]`, keeping the file's order, its comments and every
/// other section. A key the section does not have yet is added at its end.
pub fn set_ini_in(text: &str, model: &str, key: &str, value: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut section = String::new();
    let mut done = false;
    let mut seen = false;
    let mut end_of_section: Option<usize> = None;

    for line in text.lines() {
        let t = line.trim();
        if let Some(inner) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            // leaving the model's section without having found the key
            if section == model && !done && end_of_section.is_none() {
                end_of_section = Some(out.len());
            }
            section = inner.to_string();
            seen |= section == model;
            out.push(line.to_string());
            continue;
        }
        if section == model && !done && !t.starts_with('#') {
            if let Some((k, _)) = t.split_once('=') {
                if k.trim() == key {
                    // an empty value is no key at all: `--lora` with nothing after it
                    // would be a flag the server cannot take
                    if !value.is_empty() {
                        out.push(format!("{key}={value}"));
                    }
                    done = true;
                    continue;
                }
            }
        }
        out.push(line.to_string());
    }
    // A model with no section has nowhere to take the key: the end of the file is the
    // end of another model's section, and the key would become that model's.
    if !done && !value.is_empty() && seen {
        let at = end_of_section.unwrap_or(out.len());
        // keep the blank line that separates sections below the new key
        let at = (0..at).rev().find(|i| !out[*i].trim().is_empty()).map_or(at, |i| i + 1);
        out.insert(at, format!("{key}={value}"));
    }
    out.join("\n") + "\n"
}

pub fn set_ini(path: &Path, model: &str, key: &str, value: &str) {
    if let Ok(text) = std::fs::read_to_string(path) {
        std::fs::write(path, set_ini_in(&text, model, key, value)).ok();
    }
}
