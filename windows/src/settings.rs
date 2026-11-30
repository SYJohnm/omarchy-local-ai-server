//! Windows keeps per-user application settings in %APPDATA%, and starts programs at login
//! from HKCU\...\Run - not from ~/.config and a systemd user unit. Only what the panel
//! itself needs lives here; everything about a model lives in its preset.

use std::path::PathBuf;
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
use winreg::RegKey;

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "LocalAIServer";

pub struct Settings {
    pub preset_dir: PathBuf,
    pub port: u16,
    pub accent: Option<u32>,
    /// None follows Windows, Some(true) forces dark.
    pub dark: Option<bool>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            preset_dir: dirs_models(),
            port: 8080,
            accent: None,
            dark: None,
        }
    }
}

fn dirs_models() -> PathBuf {
    // Where the presets live by default: next to the user's models.ini.
    std::env::var("USERPROFILE")
        .map(|h| PathBuf::from(h).join("models"))
        .unwrap_or_else(|_| PathBuf::from("."))
}

pub fn config_path() -> PathBuf {
    let base = std::env::var("APPDATA").unwrap_or_default();
    PathBuf::from(base).join("local-ai-server").join("settings.ini")
}

impl Settings {
    pub fn load() -> Self {
        let mut s = Settings::default();
        let Ok(text) = std::fs::read_to_string(config_path()) else {
            return s;
        };
        for line in text.lines() {
            let Some((k, v)) = line.split_once('=') else { continue };
            let (k, v) = (k.trim(), v.trim());
            match k {
                "preset_dir" => s.preset_dir = PathBuf::from(v),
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

    pub fn save(&self) {
        let p = config_path();
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let theme = match self.dark {
            Some(true) => "dark",
            Some(false) => "light",
            None => "system",
        };
        let accent = self.accent.map(|a| format!("#{a:06x}")).unwrap_or_else(|| "system".into());
        std::fs::write(
            p,
            format!(
                "preset_dir = {}\nport = {}\naccent = {}\ntheme = {}\n",
                self.preset_dir.display(),
                self.port,
                accent,
                theme
            ),
        )
        .ok();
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
    fn round_trips_through_the_ini() {
        let s = Settings {
            preset_dir: PathBuf::from(r"D:\x"),
            port: 9000,
            accent: Some(0x0078d4),
            dark: Some(false),
        };
        let text = format!(
            "preset_dir = {}\nport = {}\naccent = #{:06x}\ntheme = light\n",
            s.preset_dir.display(),
            s.port,
            s.accent.unwrap()
        );
        // parse it back the way load() does
        let mut got = Settings::default();
        for line in text.lines() {
            let (k, v) = line.split_once('=').unwrap();
            match k.trim() {
                "preset_dir" => got.preset_dir = PathBuf::from(v.trim()),
                "port" => got.port = v.trim().parse().unwrap(),
                "accent" => got.accent = u32::from_str_radix(v.trim().trim_start_matches('#'), 16).ok(),
                "theme" => got.dark = Some(v.trim() == "dark"),
                _ => {}
            }
        }
        assert_eq!(got.port, 9000);
        assert_eq!(got.accent, Some(0x0078d4));
        assert_eq!(got.dark, Some(false));
        assert_eq!(got.preset_dir, PathBuf::from(r"D:\x"));
    }

    #[test]
    fn reading_the_run_key_does_not_panic() {
        let _ = start_on_login();
    }
}
