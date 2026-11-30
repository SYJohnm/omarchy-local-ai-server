//! The settings of a model are its strata-<name>.toml, nothing else. `rustingstrata
//! --preset` reads it and `calibrate --preset` writes chunk/mtp/short back into it, so the
//! panel edits the same file in the same shape rather than keeping its own copy.

use std::path::{Path, PathBuf};

pub fn dir() -> PathBuf {
    crate::settings::Settings::load().preset_dir
}

pub fn path(model: &str) -> PathBuf {
    dir().join(format!("strata-{model}.toml"))
}

pub fn list() -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.strip_prefix("strata-")
                .and_then(|n| n.strip_suffix(".toml"))
                .map(str::to_string)
        })
        .collect();
    v.sort();
    v
}

/// Every `key = value` in file order, comments skipped, quotes stripped.
pub fn entries(model: &str) -> Vec<(String, String)> {
    read(model)
        .lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .filter_map(|l| {
            let (k, v) = l.split_once('=')?;
            Some((k.trim().to_string(), v.trim().trim_matches('"').to_string()))
        })
        .collect()
}

pub fn read(model: &str) -> String {
    std::fs::read_to_string(path(model)).unwrap_or_default()
}

pub fn get(model: &str, key: &str) -> Option<String> {
    entries(model).into_iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

/// Replace `key = ...` in place, keeping comments, order and the rest of the file.
pub fn set_in(text: &str, key: &str, value: &str) -> String {
    let mut out = String::with_capacity(text.len() + 32);
    let mut done = false;
    for line in text.lines() {
        let is_key = !line.trim_start().starts_with('#')
            && line.split_once('=').is_some_and(|(k, _)| k.trim() == key);
        if is_key && !done {
            out.push_str(&format!("{key} = {value}\n"));
            done = true;
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    if !done {
        out.push_str(&format!("{key} = {value}\n"));
    }
    out
}

pub fn set(model: &str, key: &str, value: &str) {
    let p = path(model);
    if let Ok(text) = std::fs::read_to_string(&p) {
        std::fs::write(p, set_in(&text, key, value)).ok();
    }
}

/// The GGUF a preset points at, and its size on disk.
pub fn model_file(model: &str) -> Option<(PathBuf, u64)> {
    let p = PathBuf::from(get(model, "model")?);
    let size = std::fs::metadata(&p).ok()?.len();
    Some((p, size))
}

pub fn human_size(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

pub fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// A name too long for the row keeps its end, where the quantisation is, rather than its
/// start, which every file in the folder shares.
pub fn tail(name: &str, budget: usize) -> String {
    let chars: Vec<char> = name.chars().collect();
    if chars.len() <= budget {
        return name.to_string();
    }
    let keep: String = chars[chars.len() - (budget - 1)..].iter().collect();
    format!("…{keep}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_name_keeps_its_end() {
        assert_eq!(tail("short.gguf", 30), "short.gguf");
        let long = "Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-IQ3_M.gguf";
        let cut = tail(long, 30);
        assert_eq!(cut.chars().count(), 30);
        assert!(cut.ends_with("IQ3_M.gguf"), "the quantisation must survive the cut");
        assert!(cut.starts_with('…'));
    }

    #[test]
    fn edits_one_key_and_leaves_the_file_alone() {
        let src = "# keep me\nmodel = \"x.gguf\"\nctx = 4096\nkv = \"f16\"\n";
        let out = set_in(src, "ctx", "100000");
        assert_eq!(out, "# keep me\nmodel = \"x.gguf\"\nctx = 100000\nkv = \"f16\"\n");
        // absent keys are appended, not dropped
        assert!(set_in(src, "mtp", "1").ends_with("mtp = 1\n"));
        // a commented-out key is not the real one
        assert_eq!(set_in("# ctx = 9\nctx = 5\n", "ctx", "7"), "# ctx = 9\nctx = 7\n");
    }
}
