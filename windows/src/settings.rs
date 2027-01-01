//! Windows keeps per-user application settings in %APPDATA%, and starts programs at login
//! from HKCU\...\Run - not from ~/.config and a systemd user unit. Only what the panel
//! itself needs lives here; everything about a model lives in its preset.
//!
//! The file is JSON because half of these are lists: folders to scan, checkouts to look
//! in, binaries added by hand. An INI would have had to join them with a separator that
//! is also its comment character, and a list of paths joined into one string is a list
//! pretending to be a string. The panel writes this file itself; nothing here has to be
//! edited by hand, so the format answers to the data rather than to a text editor.

use std::path::PathBuf;
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::RegKey;

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "LocalAIServer";

pub struct Settings {
    /// Where strata-<name>.toml presets are read and written.
    pub preset_dir: PathBuf,
    /// Folders holding llama.cpp checkouts, one folder a build.
    pub llama_dirs: Vec<PathBuf>,
    /// Folders scanned for .gguf files that no preset names yet.
    pub model_dirs: Vec<PathBuf>,
    /// Binaries named by hand; nothing is scanned for outside the folders above.
    pub forks: Vec<PathBuf>,
    pub engine: String,
    pub build: Option<PathBuf>,
    pub port: u16,
    /// The decision model that runs beside the chat server: its own binary, its own
    /// port, its own layer count - 0 keeps it off a card that is already full.
    pub sysone_model: Option<PathBuf>,
    pub sysone_build: Option<PathBuf>,
    pub sysone_port: u16,
    pub sysone_ngl: i32,
    pub sysone_threads: u32,
    /// Keep a slot's prompt across restarts: the next request that starts with the
    /// same tokens prefills only the rest, which on a long prompt is most of the wait.
    pub prompt_cache: bool,
    pub accent: Option<u32>,
    /// None follows Windows, Some(true) forces dark.
    pub dark: Option<bool>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            preset_dir: home().join("models"),
            llama_dirs: vec![home().join("someProjects").join("llamacpp")],
            model_dirs: Vec::new(),
            forks: Vec::new(),
            engine: "strata".into(),
            build: None,
            port: 8080,
            sysone_model: None,
            sysone_build: None,
            sysone_port: 8081,
            sysone_ngl: 0,
            sysone_threads: 0,
            prompt_cache: true,
            accent: None,
            dark: None,
        }
    }
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into()))
}

fn base() -> PathBuf {
    PathBuf::from(std::env::var("APPDATA").unwrap_or_default()).join("local-ai-server")
}

pub fn config_path() -> PathBuf {
    base().join("settings.json")
}

/// Where a slot's saved prompt goes. One folder for every engine: the file names
/// carry the model and the cache type, and a server only reads back its own.
pub fn slots_dir() -> PathBuf {
    base().join("slots")
}

/// The INI this used to be written as, read once so an existing setup is not lost.
fn legacy_path() -> PathBuf {
    base().join("settings.ini")
}

fn paths(v: &serde_json::Value) -> Vec<PathBuf> {
    v.as_array()
        .map(|a| a.iter().filter_map(|p| p.as_str()).map(PathBuf::from).collect())
        .unwrap_or_default()
}

fn strings(v: &[PathBuf]) -> Vec<String> {
    v.iter().map(|p| p.display().to_string()).collect()
}

impl Settings {
    pub fn load() -> Self {
        match std::fs::read_to_string(config_path()) {
            Ok(text) => Settings::from_json(&text),
            Err(_) => {
                let old = std::fs::read_to_string(legacy_path()).unwrap_or_default();
                let s = Settings::from_ini(&old);
                if !old.is_empty() {
                    s.save(); // carry the old file over once, then forget it
                }
                s
            }
        }
    }

    pub fn from_json(text: &str) -> Self {
        let mut s = Settings::default();
        let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
            return s;
        };
        if let Some(p) = v["preset_dir"].as_str() {
            s.preset_dir = PathBuf::from(p);
        }
        if v["llama_dirs"].is_array() {
            s.llama_dirs = paths(&v["llama_dirs"]);
        }
        if v["model_dirs"].is_array() {
            s.model_dirs = paths(&v["model_dirs"]);
        }
        if v["forks"].is_array() {
            s.forks = paths(&v["forks"]);
        }
        if let Some(e) = v["engine"].as_str() {
            s.engine = e.to_string();
        }
        s.build = v["build"].as_str().filter(|b| *b != "auto").map(PathBuf::from);
        if let Some(p) = v["port"].as_u64().and_then(|p| u16::try_from(p).ok()) {
            s.port = p;
        }
        s.sysone_model = v["sysone_model"].as_str().map(PathBuf::from);
        s.sysone_build = v["sysone_build"].as_str().map(PathBuf::from);
        if let Some(p) = v["sysone_port"].as_u64().and_then(|p| u16::try_from(p).ok()) {
            s.sysone_port = p;
        }
        if let Some(n) = v["sysone_ngl"].as_i64() {
            s.sysone_ngl = n as i32;
        }
        if let Some(n) = v["sysone_threads"].as_u64() {
            s.sysone_threads = n as u32;
        }
        if let Some(b) = v["prompt_cache"].as_bool() {
            s.prompt_cache = b;
        }
        s.accent = v["accent"]
            .as_str()
            .and_then(|a| u32::from_str_radix(a.trim_start_matches('#'), 16).ok());
        s.dark = match v["theme"].as_str() {
            Some("dark") => Some(true),
            Some("light") => Some(false),
            _ => None,
        };
        s
    }

    /// The semicolon-joined INI the first versions wrote.
    pub fn from_ini(text: &str) -> Self {
        let mut s = Settings::default();
        let split = |v: &str| -> Vec<PathBuf> {
            v.split(';').map(str::trim).filter(|p| !p.is_empty()).map(PathBuf::from).collect()
        };
        for line in text.lines() {
            let Some((k, v)) = line.split_once('=') else { continue };
            let (k, v) = (k.trim(), v.trim());
            match k {
                "preset_dir" => s.preset_dir = PathBuf::from(v),
                "llama_dir" => s.llama_dirs = vec![PathBuf::from(v)],
                "model_dirs" => s.model_dirs = split(v),
                "forks" => s.forks = split(v),
                "engine" => s.engine = v.to_string(),
                "build" => s.build = (!v.is_empty() && v != "auto").then(|| PathBuf::from(v)),
                "port" => s.port = v.parse().unwrap_or(s.port),
                "accent" => s.accent = u32::from_str_radix(v.trim_start_matches('#'), 16).ok(),
                "theme" => {
                    s.dark = match v {
                        "dark" => Some(true),
                        "light" => Some(false),
                        _ => None,
                    }
                }
                _ => {}
            }
        }
        s
    }

    pub fn to_json(&self) -> String {
        let v = serde_json::json!({
            "preset_dir": self.preset_dir.display().to_string(),
            "llama_dirs": strings(&self.llama_dirs),
            "model_dirs": strings(&self.model_dirs),
            "forks": strings(&self.forks),
            "engine": self.engine,
            "build": self.build.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "auto".into()),
            "port": self.port,
            "sysone_model": self.sysone_model.as_ref().map(|p| p.display().to_string()),
            "sysone_build": self.sysone_build.as_ref().map(|p| p.display().to_string()),
            "sysone_port": self.sysone_port,
            "sysone_ngl": self.sysone_ngl,
            "sysone_threads": self.sysone_threads,
            "prompt_cache": self.prompt_cache,
            "accent": self.accent.map(|a| format!("#{a:06x}")).unwrap_or_else(|| "system".into()),
            "theme": match self.dark {
                Some(true) => "dark",
                Some(false) => "light",
                None => "system",
            },
        });
        serde_json::to_string_pretty(&v).unwrap_or_default() + "\n"
    }

    pub fn save(&self) {
        let p = config_path();
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        std::fs::write(p, self.to_json()).ok();
    }
}

/// Start at login, the Windows way: a value under HKCU Run, no admin rights, no service.
pub fn start_on_login() -> bool {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(RUN_KEY, KEY_READ)
        .and_then(|k| k.get_value::<String, _>(RUN_VALUE))
        .is_ok()
}

pub fn set_start_on_login(on: bool) -> std::io::Result<()> {
    let key = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(RUN_KEY, KEY_WRITE)?;
    if on {
        let exe = std::env::current_exe()?;
        key.set_value(RUN_VALUE, &format!("\"{}\" --background", exe.display()))
    } else {
        match key.delete_value(RUN_VALUE) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            r => r,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lists_stay_lists_through_a_save_and_a_load() {
        let s = Settings {
            preset_dir: PathBuf::from(r"D:\x"),
            llama_dirs: vec![PathBuf::from(r"C:\a"), PathBuf::from(r"D:\b")],
            model_dirs: vec![PathBuf::from(r"D:\models")],
            forks: vec![PathBuf::from(r"E:\fork\llama-server.exe")],
            port: 9000,
            accent: Some(0x0078d4),
            dark: Some(false),
            engine: "llamacpp".into(),
            build: Some(PathBuf::from(r"C:\b\llama-server.exe")),
            sysone_model: Some(PathBuf::from(r"D:\d1-2B.gguf")),
            sysone_build: None,
            sysone_port: 8081,
            sysone_ngl: 0,
            sysone_threads: 6,
            prompt_cache: false,
        };
        let back = Settings::from_json(&s.to_json());
        assert_eq!(back.llama_dirs, s.llama_dirs);
        assert_eq!(back.model_dirs, s.model_dirs);
        assert_eq!(back.forks, s.forks);
        assert_eq!(back.port, 9000);
        assert_eq!(back.accent, Some(0x0078d4));
        assert_eq!(back.dark, Some(false));
        assert_eq!(back.engine, "llamacpp");
        assert_eq!(back.build, s.build);
        assert_eq!(back.sysone_model, s.sysone_model);
        assert_eq!(back.sysone_build, None);
        assert_eq!(back.sysone_ngl, 0);
        assert_eq!(back.sysone_threads, 6);
        assert!(!back.prompt_cache);
        // a path with a semicolon in it would have broken the old format
        let odd = Settings {
            model_dirs: vec![PathBuf::from(r"D:\odd;name")],
            ..Settings::default()
        };
        assert_eq!(Settings::from_json(&odd.to_json()).model_dirs, odd.model_dirs);
    }

    #[test]
    fn the_old_ini_is_read_once_and_its_single_folder_becomes_a_list() {
        let ini = "preset_dir = C:\\Users\\you\\models\nllama_dir = C:\\checkouts\nmodel_dirs = D:\\models;E:\\more\nforks = \nengine = strata\nbuild = auto\nport = 8080\naccent = system\ntheme = system\n";
        let s = Settings::from_ini(ini);
        assert_eq!(s.llama_dirs, vec![PathBuf::from(r"C:\checkouts")]);
        assert_eq!(s.model_dirs, vec![PathBuf::from(r"D:\models"), PathBuf::from(r"E:\more")]);
        assert!(s.forks.is_empty());
        assert_eq!(s.build, None);
        assert_eq!(s.accent, None);
        assert_eq!(s.dark, None);
    }

    #[test]
    fn a_broken_file_gives_the_defaults_rather_than_nothing() {
        let s = Settings::from_json("{ not json");
        assert_eq!(s.port, 8080);
        assert_eq!(s.engine, "strata");
    }

    #[test]
    fn reading_the_run_key_does_not_panic() {
        let _ = start_on_login();
    }
}
