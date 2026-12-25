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
    fn a_projector_or_a_shard_is_not_a_model() {
        assert!(is_model_file(Path::new(r"D:\m\Qwen-Q4_K_M.gguf")));
        assert!(!is_model_file(Path::new(r"D:\m\mmproj-Qwen-f16.gguf")));
        assert!(is_model_file(Path::new(
            r"D:\m\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf"
        )));
        assert!(!is_model_file(Path::new(r"D:\m\Big-00002-of-00003.gguf")));
        assert!(!is_model_file(Path::new(
            r"D:\models\ISTA-DASLab\Qwen4-35B-A3B-GSQ-RCO-GGUF\ngram\Qwen4-35B-A3B-ngram-Q8_0.gguf"
        )));
        assert!(!is_model_file(Path::new(r"D:\m\SHA256SUMS")));
    }

    #[test]
    fn a_long_name_keeps_both_ends() {
        assert_eq!(middle("short.gguf", 30), "short.gguf");
        let long = "Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-IQ3_M.gguf";
        let cut = middle(long, 30);
        assert_eq!(cut.chars().count(), 30);
        assert!(cut.starts_with("Qwen3.6-35B"), "the start says which model");
        assert!(cut.ends_with("IQ3_M.gguf"), "the end says which quantisation");
        // two files of the same model at different quants stay apart
        let a = middle("Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf", 30);
        let b = middle("Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf", 30);
        assert_ne!(a, b);
    }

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

/// Folders worth scanning when the settings name none: wherever the presets already
/// point, three levels up, which for `<root>/<publisher>/<model>/file.gguf` is the
/// whole collection.
pub fn guessed_dirs() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = list()
        .iter()
        .filter_map(|m| get(m, "model"))
        .filter_map(|p| {
            PathBuf::from(p)
                .parent()
                .and_then(|d| d.parent())
                .and_then(|d| d.parent())
                .map(PathBuf::from)
        })
        .collect();
    v.sort();
    v.dedup();
    v
}

/// A found model reads best as its folder plus its quantisation: the folder is the
/// model's name, while the tail of the file is only ever the same publisher again.
pub fn found_label(path: &Path) -> String {
    let folder = path
        .parent()
        .and_then(|d| d.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let quant = stem.rsplit('-').next().unwrap_or("").to_string();
    let name = if folder.chars().count() > 21 {
        format!("{}…", folder.chars().take(21).collect::<String>())
    } else {
        folder
    };
    if quant.is_empty() || name.contains(&quant) {
        name
    } else {
        format!("{name} {quant}")
    }
}

/// A GGUF on disk that no preset points at yet.
pub struct Found {
    pub path: PathBuf,
    /// The folder it was found under, one level below the scanned root: the publisher.
    pub group: String,
    pub size: u64,
}

/// Every .gguf under these folders, minus the projectors, minus what a preset already
/// names. Four levels deep covers `<root>/<publisher>/<model>/<file>` with room to spare.
pub fn scan(dirs: &[PathBuf]) -> Vec<Found> {
    let taken: Vec<String> = list()
        .iter()
        .filter_map(|m| get(m, "model"))
        .map(|p| p.replace('\\', "/").to_lowercase())
        .collect();
    let mut out = Vec::new();
    for root in dirs {
        walk(root, root, 0, &mut out);
    }
    out.retain(|f| {
        let p = f.path.display().to_string().replace('\\', "/").to_lowercase();
        !taken.contains(&p)
    });
    out.sort_by(|a, b| (&a.group, &a.path).cmp(&(&b.group, &b.path)));
    out
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<Found>) {
    if depth > 3 {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(root, &path, depth + 1, out);
        } else if is_model_file(&path) {
            let group = path
                .strip_prefix(root)
                .ok()
                .and_then(|r| r.components().next())
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .unwrap_or_else(|| "models".into());
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            out.push(Found { path, group, size });
        }
    }
}

/// A projector or an n-gram table (PLE) is not a model, and neither is a shard past the
/// first: a split GGUF is launched by its `-00001-of-0000N.gguf` file, which pulls the
/// rest in itself.
fn is_model_file(p: &Path) -> bool {
    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !name.ends_with(".gguf")
        || name.starts_with("mmproj")
        || name.contains("-ngram-")
        || name.contains("-ple-")
    {
        return false;
    }
    let shard = name.rsplit_once("-of-").and_then(|(before, after)| {
        let total: u32 = after.split('.').next()?.parse().ok()?;
        let first: u32 = before.rsplit('-').next()?.parse().ok()?;
        (total > 1).then_some(first)
    });
    !matches!(shard, Some(n) if n != 1)
}

/// Write a preset for a GGUF that has none, keeping the settings of `like` where there
/// is one, so a new model starts from the tuning that already works on this machine.
pub fn create(gguf: &Path, like: Option<&str>) -> String {
    let stem = gguf.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let slug: String = stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' })
        .collect();
    let base = like.map(read).unwrap_or_default();
    let mut text = if base.trim().is_empty() {
        format!("# {stem}\nctx = 32768\nkv = \"q8\"\ngpu = true\n")
    } else {
        base
    };
    // calibration belongs to the file it was measured on, not to the next one
    for key in ["chunk", "mtp", "short"] {
        text = text
            .lines()
            .filter(|l| !l.split_once('=').is_some_and(|(k, _)| k.trim() == key))
            .map(|l| format!("{l}\n"))
            .collect();
    }
    text = set_in(&text, "model", &format!("\"{}\"", gguf.display().to_string().replace('\\', "/")));
    text = set_in(&text, "alias", &format!("\"{stem}\""));
    std::fs::write(dir().join(format!("strata-{slug}.toml")), text).ok();
    slug
}


/// A name too long for its row keeps both ends and loses the middle, which is what
/// Windows itself does with a path: the start says which model, the end which quant.
pub fn middle(name: &str, budget: usize) -> String {
    let chars: Vec<char> = name.chars().collect();
    if chars.len() <= budget || budget < 5 {
        return name.to_string();
    }
    let keep = budget - 1;
    let head = keep.div_ceil(2);
    let tail = keep - head;
    let a: String = chars[..head].iter().collect();
    let b: String = chars[chars.len() - tail..].iter().collect();
    format!("{a}…{b}")
}
