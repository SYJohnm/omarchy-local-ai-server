//! The tray icon is the tool. It carries the state in its colour, the model and rate in
//! its tooltip, and the few actions worth having without opening anything; the flyout is
//! for the rest, and the preset file for everything else.

use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

use crate::server::State;

pub enum Action {
    Open,
    Start,
    Stop,
    Quit,
}

pub fn color_for(state: &State) -> (u8, u8, u8) {
    match state {
        State::Ready => (60, 180, 90),
        State::Loading => (70, 130, 220),
        State::Calibrating | State::Adopted => (224, 157, 83),
        State::Failed(_) => (210, 70, 70),
        State::Stopped => (130, 136, 143),
    }
}

pub struct Tray {
    _icon: Option<TrayIcon>,
    start: MenuItem,
    stop: MenuItem,
    open: MenuItem,
    login: CheckMenuItem,
    quit: MenuItem,
    last_tooltip: String,
    last_color: (u8, u8, u8),
}

impl Tray {
    pub fn new() -> Self {
        let open = MenuItem::new("Open panel", true, None);
        let start = MenuItem::new("Start", true, None);
        let stop = MenuItem::new("Stop", false, None);
        let login = CheckMenuItem::new("Start on login", true, crate::settings::start_on_login(), None);
        let quit = MenuItem::new("Quit", true, None);
        let menu = Menu::new();
        for item in [
            &open as &dyn tray_icon::menu::IsMenuItem,
            &PredefinedMenuItem::separator(),
            &start,
            &stop,
            &PredefinedMenuItem::separator(),
            &login,
            &quit,
        ] {
            menu.append(item).ok();
        }
        let icon = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip("Local AI Server")
            .with_icon(dot((130, 136, 143)))
            .build()
            .ok();
        Tray {
            _icon: icon,
            start,
            stop,
            open,
            login,
            quit,
            last_tooltip: String::new(),
            last_color: (0, 0, 0),
        }
    }

    pub fn update(&mut self, tooltip: &str, color: (u8, u8, u8), running: bool) {
        if tooltip != self.last_tooltip {
            self.last_tooltip = tooltip.to_string();
            if let Some(i) = self._icon.as_ref() {
                i.set_tooltip(Some(tooltip)).ok();
            }
        }
        if color != self.last_color {
            self.last_color = color;
            if let Some(i) = self._icon.as_ref() {
                i.set_icon(Some(dot(color))).ok();
            }
        }
        self.start.set_enabled(!running);
        self.stop.set_enabled(running);
    }

    pub fn poll(&self) -> Option<Action> {
        // A left click on the icon opens the flyout; the menu is the right button.
        while let Ok(ev) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = ev
            {
                return Some(Action::Open);
            }
        }
        while let Ok(ev) = MenuEvent::receiver().try_recv() {
            let id = ev.id();
            if id == self.open.id() {
                return Some(Action::Open);
            } else if id == self.start.id() {
                return Some(Action::Start);
            } else if id == self.stop.id() {
                return Some(Action::Stop);
            } else if id == self.login.id() {
                // the checkbox has already flipped itself; make the registry agree
                crate::settings::set_start_on_login(self.login.is_checked()).ok();
                self.login.set_checked(crate::settings::start_on_login());
                return None;
            } else if id == self.quit.id() {
                return Some(Action::Quit);
            }
        }
        None
    }
}

/// A filled dot, drawn rather than shipped: the state is the colour.
fn dot((r, g, b): (u8, u8, u8)) -> Icon {
    const N: i32 = 16;
    let mut rgba = Vec::with_capacity((N * N * 4) as usize);
    for y in 0..N {
        for x in 0..N {
            let (dx, dy) = ((x * 2 - N + 1) as f32 / 2.0, (y * 2 - N + 1) as f32 / 2.0);
            let d = dx * dx + dy * dy;
            // a soft edge, so the dot does not look sawn off at this size
            let a = if d <= 36.0 {
                255
            } else if d <= 49.0 {
                (255.0 * (49.0 - d) / 13.0) as u8
            } else {
                0
            };
            rgba.extend_from_slice(&[r, g, b, a]);
        }
    }
    Icon::from_rgba(rgba, N as u32, N as u32).expect("16x16 rgba is a valid icon")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_has_its_own_colour() {
        let states = [
            State::Ready,
            State::Loading,
            State::Calibrating,
            State::Failed(String::new()),
            State::Stopped,
        ];
        let colors: Vec<_> = states.iter().map(color_for).collect();
        for (i, c) in colors.iter().enumerate() {
            assert!(
                !colors[i + 1..].contains(c),
                "two states share a colour, so the icon cannot tell them apart"
            );
        }
    }
}
