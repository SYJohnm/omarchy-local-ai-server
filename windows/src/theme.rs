//! The panel has no colours of its own: on Omarchy it draws in the shell's theme, so on
//! Windows it draws in the system accent and light/dark mode. `accent = "#rrggbb"` in
//! settings.ini overrides the accent, `theme = light|dark|system` the mode.
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

#[derive(Clone, Copy)]
pub struct Theme {
    pub dark: bool,
    pub accent: u32,
    pub accent_dim: u32,
    pub bg: u32,
    pub panel: u32,
    pub border: u32,
    pub text: u32,
    pub muted: u32,
    pub ok: u32,
    pub warn: u32,
}

/// Windows keeps a light-to-dark ramp of the accent in AccentPalette: 8 entries of
/// 4 bytes, red first. Index 3 is the accent itself, 2 its lighter hover shade.
fn accent_ramp() -> Option<[u32; 8]> {
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Explorer\Accent")
        .ok()?;
    let bytes: Vec<u8> = key.get_raw_value("AccentPalette").ok()?.bytes.into_owned();
    if bytes.len() < 32 {
        return None;
    }
    let mut out = [0u32; 8];
    for (i, slot) in out.iter_mut().enumerate() {
        let (r, g, b) = (bytes[i * 4] as u32, bytes[i * 4 + 1] as u32, bytes[i * 4 + 2] as u32);
        *slot = (r << 16) | (g << 8) | b;
    }
    Some(out)
}

fn apps_use_light_theme() -> bool {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|k| k.get_value::<u32, _>("AppsUseLightTheme"))
        .map(|v| v == 1)
        .unwrap_or(false)
}

impl Theme {
    pub fn system(accent_override: Option<u32>, force_dark: Option<bool>) -> Self {
        let ramp = accent_ramp().unwrap_or([
            0x99ebff, 0x4cc2ff, 0x0091f8, 0x0078d4, 0x0067c0, 0x003e92, 0x001a68, 0xf7630c,
        ]);
        let dark = force_dark.unwrap_or(!apps_use_light_theme());
        let accent = accent_override.unwrap_or(if dark { ramp[2] } else { ramp[4] });
        Theme {
            dark,
            accent,
            accent_dim: if dark { ramp[4] } else { ramp[2] },
            bg: if dark { 0x11_1316 } else { 0xf7_f7f8 },
            panel: if dark { 0x1a_1d21 } else { 0xff_ffff },
            border: if dark { 0x2a_2f36 } else { 0xd8_dade },
            text: if dark { 0xe6_e8ea } else { 0x1a_1d21 },
            muted: if dark { 0x8a_9199 } else { 0x6b_7280 },
            ok: if dark { 0x4a_d07a } else { 0x1a_7f3c },
            warn: 0xe0_9d53,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_an_accent_that_is_a_real_colour() {
        let t = Theme::system(None, None);
        assert!(t.accent <= 0xff_ffff);
        // the override wins, whatever the registry says
        assert_eq!(Theme::system(Some(0x123456), None).accent, 0x123456);
        // forcing a mode flips the text colour
        assert_ne!(Theme::system(None, Some(true)).text, Theme::system(None, Some(false)).text);
    }
}
